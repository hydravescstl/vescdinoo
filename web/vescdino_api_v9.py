# version: v9 | file: web/vescdino_api_v9.py
"""\nFastAPI бэкенд для Telegram Mini App (виртуальный диностенд).\nОбеспечивает:\n- Криптографическую проверку подписи Telegram WebApp initData (HMAC-SHA256)\n- Управление гаражом (профили транспорта)\n- Загрузку CSV-логов VESC Tool и выгрузку Live GPS треков с телефона\n- Отдачу сжатых бинарных пакетов телеметрии для 60 FPS Canvas\n- Отдачу интерфейса Mini App (vescdino_ui_v6.html)\n"""

import hashlib
import hmac
import json
import os
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional, Literal
from urllib.parse import parse_qsl

import numpy as np
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from core.vescdino_analyzer_v2 import AnalysisResult, TelemetryAnalyzer, VehicleParams
from core.vescdino_packer_v3 import pack_analysis_result
from db.vescdino_database_v4 import DatabaseManager


BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
DEV_MODE = os.getenv("DEV_MODE", "0").strip() == "1"  # Позволяет локальный тест без Telegram
RAW_LOGS_DIR = "storage/raw_logs"
PACKED_DIR = "storage/packed"
STATIC_DIR = "web/static"
UI_ENTRY_FILE = "vescdino_ui_v6.html"

db = DatabaseManager(db_path="storage/vescdino.db", schema_path="db/vescdino_schema_v1.sql")
analyzer = TelemetryAnalyzer(target_dt=0.05)


@asynccontextmanager
async def lifespan(app: FastAPI):
    os.makedirs(RAW_LOGS_DIR, exist_ok=True)
    os.makedirs(PACKED_DIR, exist_ok=True)
    os.makedirs(STATIC_DIR, exist_ok=True)
    await db.init_db()
    yield


app = FastAPI(title="VescDino Telemetry API", version="v9", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://vescdino.pages.dev", "https://vescdinoo.onrender.com"],
    allow_origin_regex=r"https://[a-z0-9-]+\.vescdino\.pages\.dev",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Pydantic модели запросов ---

class VehicleCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    series_cells: int = Field(default=20, ge=1, le=60)
    pole_pairs: int = Field(default=15, ge=1, le=60)
    wheel_diameter_mm: int = Field(default=280, ge=50, le=1000)
    rider_weight_kg: float = Field(default=50.0, ge=20.0, le=200.0)
    vehicle_weight_kg: float = Field(default=35.0, ge=1.0, le=500.0)
    max_battery_current_a: Optional[float] = Field(default=None, ge=1.0, le=2000.0)
    max_phase_current_a: Optional[float] = Field(default=None, ge=1.0, le=3000.0)


class LivePoint(BaseModel):
    t_ms: float
    lat: float
    lon: float
    speed_kmh: float = 0.0
    accel_x: float = 0.0
    accel_y: float = 0.0
    accel_z: float = 0.0
    voltage_v: Optional[float] = Field(default=None, ge=0, le=500)
    current_bat_a: Optional[float] = Field(default=None, ge=-3000, le=3000)
    current_phase_a: Optional[float] = Field(default=None, ge=-5000, le=5000)
    temp_mosfet_c: Optional[float] = Field(default=None, ge=-50, le=250)
    temp_motor_c: Optional[float] = Field(default=None, ge=-50, le=250)


class LiveRideUploadRequest(BaseModel):
    title: Optional[str] = "Live GPS Заезд"
    vehicle_id: Optional[int] = None
    points: List[LivePoint] = Field(..., max_length=10000)
    start_mode: Literal["gps", "test"] = "gps"


class DragRunRequest(BaseModel):
    start_mode: Literal["gps", "test"]
    target_kmh: Literal[25, 50, 100, 120]
    splits: Dict[str, float]
    ride_id: Optional[str] = None


# --- Авторизация Telegram Mini App ---

def verify_telegram_init_data(init_data: str, bot_token: str) -> Dict[str, Any]:
    """Проверяет подпись initData от Telegram WebApp по алгоритму HMAC-SHA256."""
    parsed = dict(parse_qsl(init_data, keep_blank_values=True))
    received_hash = parsed.pop("hash", None)
    if not received_hash:
        raise ValueError("Отсутствует hash в initData")

    auth_date = int(parsed.get("auth_date", "0"))
    if auth_date > 0 and (time.time() - auth_date) > 86400:
        raise ValueError("Срок действия initData истёк")

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(parsed.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    calculated_hash = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()

    if not hmac.compare_digest(calculated_hash, received_hash):
        raise ValueError("Неверная криптографическая подпись initData")

    user_raw = parsed.get("user")
    if not user_raw:
        raise ValueError("Отсутствуют данные пользователя в initData")

    return json.loads(user_raw)


async def get_current_user(
    x_telegram_init_data: Optional[str] = Header(default=None, alias="X-Telegram-Init-Data"),
    x_dev_user_id: Optional[int] = Header(default=None, alias="X-Dev-User-Id"),
) -> Dict[str, Any]:
    """Зависимость FastAPI для извлечения и регистрации текущего пользователя."""
    if x_telegram_init_data and BOT_TOKEN:
        try:
            user_data = verify_telegram_init_data(x_telegram_init_data, BOT_TOKEN)
        except Exception as exc:
            raise HTTPException(status_code=401, detail=f"Ошибка авторизации Telegram: {exc}")

        tg_id = int(user_data["id"])
        await db.upsert_user(
            telegram_id=tg_id,
            username=user_data.get("username"),
            first_name=user_data.get("first_name"),
        )
        return {"id": tg_id, "username": user_data.get("username"), "first_name": user_data.get("first_name")}

    if DEV_MODE:
        dev_id = x_dev_user_id or 1000001
        await db.upsert_user(telegram_id=dev_id, username="local_rider", first_name="Test Rider")
        return {"id": dev_id, "username": "local_rider", "first_name": "Test Rider"}

    raise HTTPException(status_code=401, detail="Требуется запуск внутри Telegram Mini App")


# --- Эндпоинты профиля и гаража ---

@app.get("/api/me")
async def api_get_me(user: Dict[str, Any] = Depends(get_current_user)):
    vehicles = await db.get_user_vehicles(user["id"])
    return {"user": user, "vehicles": vehicles}


@app.post("/api/vehicles")
async def api_create_vehicle(
    payload: VehicleCreateRequest,
    user: Dict[str, Any] = Depends(get_current_user),
):
    vehicle_id = await db.create_vehicle(
        user_id=user["id"],
        name=payload.name,
        series_cells=payload.series_cells,
        pole_pairs=payload.pole_pairs,
        wheel_diameter_mm=payload.wheel_diameter_mm,
        rider_weight_kg=payload.rider_weight_kg,
        vehicle_weight_kg=payload.vehicle_weight_kg,
        max_battery_current_a=payload.max_battery_current_a,
        max_phase_current_a=payload.max_phase_current_a,
    )
    vehicle = await db.get_vehicle(vehicle_id, user["id"])
    return {"status": "ok", "vehicle": vehicle}


@app.delete("/api/vehicles/{vehicle_id}")
async def api_delete_vehicle(vehicle_id: int, user: Dict[str, Any] = Depends(get_current_user)):
    deleted = await db.delete_vehicle(vehicle_id, user["id"])
    if not deleted:
        raise HTTPException(status_code=404, detail="Конфиг транспорта не найден")
    return {"status": "ok"}


# --- Эндпоинты заездов и телеметрии ---

@app.get("/api/rides")
async def api_list_rides(user: Dict[str, Any] = Depends(get_current_user)):
    rides = await db.get_user_rides(user["id"], limit=50)
    for r in rides:
        r["bottlenecks"] = json.loads(r.get("bottlenecks_json") or "[]")
    return {"rides": rides}


@app.get("/api/rides/{ride_id}")
async def api_get_ride_detail(ride_id: str, user: Dict[str, Any] = Depends(get_current_user)):
    ride = await db.get_ride(ride_id, user["id"])
    if not ride:
        raise HTTPException(status_code=404, detail="Заезд не найден")
    ride["bottlenecks"] = json.loads(ride.get("bottlenecks_json") or "[]")
    return {"ride": ride}


@app.get("/api/rides/{ride_id}/binary")
async def api_get_ride_binary(ride_id: str, user: Dict[str, Any] = Depends(get_current_user)):
    """Отдаёт сжатый бинарный буфер VDN1 для мгновенной отрисовки на Canvas."""
    ride = await db.get_ride(ride_id, user["id"])
    if not ride:
        raise HTTPException(status_code=404, detail="Заезд не найден")

    packed_path = ride["packed_data_path"]
    if not os.path.exists(packed_path):
        raise HTTPException(status_code=404, detail="Файл телеметрии отсутствует на диске")

    return FileResponse(
        path=packed_path,
        media_type="application/octet-stream",
        filename=f"{ride_id}.vdn1",
    )


@app.post("/api/rides/upload")
async def api_upload_csv_log(
    file: UploadFile = File(...),
    vehicle_id: Optional[int] = Form(default=None),
    title: Optional[str] = Form(default=None),
    user: Dict[str, Any] = Depends(get_current_user),
):
    """Принимает CSV-лог контроллера, прогоняет через физический анализатор и упаковывает."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="Файл не выбран")

    ride_id = str(uuid.uuid4())
    safe_ext = os.path.splitext(file.filename)[1].lower() or ".csv"
    raw_path = os.path.join(RAW_LOGS_DIR, f"{ride_id}{safe_ext}")
    packed_path = os.path.join(PACKED_DIR, f"{ride_id}.vdn1")

    content = await file.read()
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="Загруженный файл пуст")
    if len(content) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Размер лога превышает 25 МБ")

    with open(raw_path, "wb") as f:
        f.write(content)

    params = VehicleParams()
    if vehicle_id is not None:
        v = await db.get_vehicle(vehicle_id, user["id"])
        if v:
            params = VehicleParams(
                series_cells=v["series_cells"],
                pole_pairs=v["pole_pairs"],
                wheel_diameter_mm=v["wheel_diameter_mm"],
                rider_weight_kg=v["rider_weight_kg"],
                vehicle_weight_kg=v["vehicle_weight_kg"],
                battery_current_limit_a=v["max_battery_current_a"],
                phase_current_limit_a=v["max_phase_current_a"],
            )

    try:
        result = analyzer.analyze_vesc_csv(raw_path, params=params)
        packed_bytes = pack_analysis_result(result, packed_path)
    except Exception as exc:
        if os.path.exists(raw_path):
            os.remove(raw_path)
        raise HTTPException(status_code=422, detail=f"Ошибка разбора лога: {exc}")

    summary = result.to_summary_dict()
    ride_title = (title or "").strip() or os.path.splitext(file.filename)[0]

    await db.save_ride(
        ride_id=ride_id,
        user_id=user["id"],
        vehicle_id=vehicle_id,
        title=ride_title,
        source_type="vesc_csv",
        raw_file_path=raw_path,
        packed_data_path=packed_path,
        summary=summary,
    )

    ride = await db.get_ride(ride_id, user["id"])
    ride["bottlenecks"] = json.loads(ride.get("bottlenecks_json") or "[]")
    return {"status": "ok", "packed_bytes": packed_bytes, "ride": ride}


@app.post("/api/drag-runs")
async def api_save_drag_run(payload: DragRunRequest, user: Dict[str, Any] = Depends(get_current_user)):
    if not payload.splits or any(k not in {"25", "50", "100", "120"} or not 0 < v <= 3600 for k, v in payload.splits.items()):
        raise HTTPException(status_code=422, detail="Некорректные отсечки")
    if payload.ride_id and not await db.get_ride(payload.ride_id, user["id"]):
        raise HTTPException(status_code=404, detail="Заезд не найден")
    return await db.save_drag_run(user["id"], payload.start_mode, payload.target_kmh, payload.splits, payload.ride_id)


@app.get("/api/drag-runs")
async def api_list_drag_runs(user: Dict[str, Any] = Depends(get_current_user)):
    return {"runs": await db.get_drag_runs(user["id"])}


@app.post("/api/rides/live")
async def api_upload_live_ride(
    payload: LiveRideUploadRequest,
    user: Dict[str, Any] = Depends(get_current_user),
):
    """Принимает массив точек с Live GPS-трекера телефона и формирует пакет для Canvas."""
    if len(payload.points) < 5:
        raise HTTPException(status_code=422, detail="Слишком мало точек GPS для сохранения заезда")

    ride_id = str(uuid.uuid4())
    raw_path = os.path.join(RAW_LOGS_DIR, f"{ride_id}.json")
    packed_path = os.path.join(PACKED_DIR, f"{ride_id}.vdn1")

    with open(raw_path, "w", encoding="utf-8") as f:
        json.dump(payload.model_dump(), f, ensure_ascii=False)

    pts = sorted(payload.points, key=lambda p: p.t_ms)
    t0 = pts[0].t_ms
    orig_t = np.array([(p.t_ms - t0) / 1000.0 for p in pts], dtype=np.float64)
    orig_speed = np.array([max(0.0, p.speed_kmh) for p in pts], dtype=np.float64)
    orig_lat = np.array([p.lat for p in pts], dtype=np.float64)
    orig_lon = np.array([p.lon for p in pts], dtype=np.float64)

    unique_mask = np.concatenate(([True], np.diff(orig_t) > 1e-4))
    orig_t = orig_t[unique_mask]
    orig_speed = orig_speed[unique_mask]
    orig_lat = orig_lat[unique_mask]
    orig_lon = orig_lon[unique_mask]

    if len(orig_t) < 3:
        raise HTTPException(status_code=422, detail="Недостаточно уникальных временных меток")

    if orig_t[-1] < 0.4 or orig_t[-1] > 3600:
        raise HTTPException(status_code=422, detail="Некорректная длительность заезда")
    dt = 0.2
    time_s = np.arange(0.0, orig_t[-1], dt, dtype=np.float64)
    speed_kmh = np.interp(time_s, orig_t, orig_speed)
    lat = np.interp(time_s, orig_t, orig_lat)
    lon = np.interp(time_s, orig_t, orig_lon)

    trapz_fn = getattr(np, "trapezoid", getattr(np, "trapz", None))
    distance_km = float(trapz_fn(speed_kmh / 3.6, time_s) / 1000.0)
    moving = speed_kmh[speed_kmh > 2.0]
    avg_speed = float(np.mean(moving)) if len(moving) > 0 else 0.0

    zeros = np.zeros(len(time_s), dtype=np.float32)
    def channel(name: str):
        if payload.start_mode != "test":
            return zeros
        values = np.array([getattr(p, name) or 0.0 for p in pts], dtype=np.float64)
        values = values[unique_mask]
        return np.interp(time_s, orig_t, values).astype(np.float32)

    voltage = channel("voltage_v")
    bat = channel("current_bat_a")
    phase = channel("current_phase_a")
    power = voltage * bat
    mosfet = channel("temp_mosfet_c")
    motor = channel("temp_motor_c")
    energy = float(trapz_fn(power, time_s) / 3600.0)
    result = AnalysisResult(
        duration_sec=float(time_s[-1]),
        distance_km=distance_km,
        max_speed_kmh=float(np.max(speed_kmh)),
        avg_speed_kmh=avg_speed,
        start_voltage_v=float(voltage[0]),
        min_voltage_v=float(np.min(voltage)),
        max_voltage_sag_v=float(max(0, voltage[0] - np.min(voltage))),
        calculated_dcir_mohm=None,
        dcir_samples_count=0,
        peak_battery_current_a=float(np.max(bat)),
        peak_phase_current_a=float(np.max(phase)),
        peak_power_w=float(np.max(power)),
        energy_consumed_wh=max(0.0, energy),
        energy_regen_wh=0.0,
        efficiency_wh_km=max(0.0, energy) / distance_km if distance_km > 0 else 0.0,
        max_mosfet_temp_c=float(np.max(mosfet)),
        max_motor_temp_c=float(np.max(motor)),
        bottlenecks=[],
        time_s=time_s.astype(np.float32),
        speed_kmh=speed_kmh.astype(np.float32),
        voltage_v=voltage,
        current_bat_a=bat,
        current_phase_a=phase,
        power_w=power,
        duty_cycle=zeros,
        temp_mosfet_c=mosfet,
        temp_motor_c=motor,
        lat=lat.astype(np.float32),
        lon=lon.astype(np.float32),
    )

    pack_analysis_result(result, packed_path)
    summary = result.to_summary_dict()

    await db.save_ride(
        ride_id=ride_id,
        user_id=user["id"],
        vehicle_id=payload.vehicle_id,
        title=(("TEST · " if payload.start_mode == "test" else "") + (payload.title or "Live GPS Заезд").strip())[:100],
        source_type="test_simulation" if payload.start_mode == "test" else "live_gps",
        raw_file_path=raw_path,
        packed_data_path=packed_path,
        summary=summary,
    )

    ride = await db.get_ride(ride_id, user["id"])
    ride["bottlenecks"] = []
    return {"status": "ok", "ride": ride}


@app.delete("/api/rides/{ride_id}")
async def api_delete_ride(ride_id: str, user: Dict[str, Any] = Depends(get_current_user)):
    deleted_ride = await db.delete_ride(ride_id, user["id"])
    if not deleted_ride:
        raise HTTPException(status_code=404, detail="Заезд не найден")

    for path_key in ("raw_file_path", "packed_data_path"):
        p = deleted_ride.get(path_key)
        if p and os.path.exists(p):
            os.remove(p)

    return {"status": "ok"}


# Главная страница Mini App отдаёт vescdino_ui_v6.html
@app.get("/")
async def serve_mini_app_ui():
    return FileResponse(os.path.join(STATIC_DIR, UI_ENTRY_FILE))


# Раздача CSS/JS ресурсов Mini App
app.mount("/", StaticFiles(directory=STATIC_DIR), name="static")
