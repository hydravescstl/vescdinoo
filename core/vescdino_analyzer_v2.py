# version: v2 | file: core/vescdino_analyzer_v2.py
"""\nЯдро физического анализа логов электротранспорта (виртуальный диностенд).\nПоддерживает CSV-логи VESC Tool (Desktop, Android, iOS).\n"""

from dataclasses import dataclass, field, asdict
from typing import Dict, List, Optional, Tuple
import json
import numpy as np
import pandas as pd


# Совместимость интегрирования методом трапеций для NumPy 1.x и NumPy 2.x
_trapz = getattr(np, "trapezoid", getattr(np, "trapz", None))


@dataclass
class VehicleParams:
    """Физические параметры конфига транспорта."""
    series_cells: int = 20
    pole_pairs: int = 15
    wheel_diameter_mm: int = 280
    rider_weight_kg: float = 50.0
    vehicle_weight_kg: float = 35.0
    battery_current_limit_a: Optional[float] = None
    phase_current_limit_a: Optional[float] = None


@dataclass
class BottleneckEvent:
    """Зафиксированное узкое место или ограничение системы во время заезда."""
    code: str               # THERMAL_MOSFET, THERMAL_MOTOR, VOLTAGE_SAG, BACK_EMF_LIMIT, BATTERY_CURRENT_LIMIT, PHASE_CURRENT_LIMIT
    severity: str           # 'info', 'warning', 'critical'
    time_sec: float         # Момент фиксации пика (сек от старта)
    value: float            # Зафиксированное значение
    description: str        # Понятное описание для UI


@dataclass
class AnalysisResult:
    """Итоговый контейнер с нормализованными массивами и вычисленной физикой."""
    duration_sec: float
    distance_km: float
    max_speed_kmh: float
    avg_speed_kmh: float

    start_voltage_v: float
    min_voltage_v: float
    max_voltage_sag_v: float
    calculated_dcir_mohm: Optional[float]
    dcir_samples_count: int

    peak_battery_current_a: float
    peak_phase_current_a: float
    peak_power_w: float
    energy_consumed_wh: float
    energy_regen_wh: float
    efficiency_wh_km: float

    max_mosfet_temp_c: float
    max_motor_temp_c: float

    bottlenecks: List[BottleneckEvent] = field(default_factory=list)

    # Нормализованные массивы для упаковки и отрисовки в Canvas (равномерная сетка времени)
    time_s: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    speed_kmh: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    voltage_v: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    current_bat_a: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    current_phase_a: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    power_w: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    duty_cycle: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    temp_mosfet_c: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    temp_motor_c: np.ndarray = field(default_factory=lambda: np.array([], dtype=np.float32))
    lat: Optional[np.ndarray] = None
    lon: Optional[np.ndarray] = None

    def to_summary_dict(self) -> Dict:
        """Возвращает словарь сводных метрик для сохранения в SQLite."""
        return {
            "duration_sec": round(self.duration_sec, 2),
            "distance_km": round(self.distance_km, 3),
            "max_speed_kmh": round(self.max_speed_kmh, 1),
            "avg_speed_kmh": round(self.avg_speed_kmh, 1),
            "start_voltage_v": round(self.start_voltage_v, 2),
            "min_voltage_v": round(self.min_voltage_v, 2),
            "max_voltage_sag_v": round(self.max_voltage_sag_v, 2),
            "calculated_dcir_mohm": round(self.calculated_dcir_mohm, 2) if self.calculated_dcir_mohm is not None else None,
            "dcir_samples_count": self.dcir_samples_count,
            "peak_battery_current_a": round(self.peak_battery_current_a, 1),
            "peak_phase_current_a": round(self.peak_phase_current_a, 1),
            "peak_power_w": round(self.peak_power_w, 0),
            "energy_consumed_wh": round(self.energy_consumed_wh, 2),
            "energy_regen_wh": round(self.energy_regen_wh, 2),
            "efficiency_wh_km": round(self.efficiency_wh_km, 1),
            "max_mosfet_temp_c": round(self.max_mosfet_temp_c, 1),
            "max_motor_temp_c": round(self.max_motor_temp_c, 1),
            "bottlenecks_json": json.dumps([asdict(b) for b in self.bottlenecks], ensure_ascii=False),
        }


class TelemetryAnalyzer:
    """Парсер и физический анализатор телеметрии контроллеров."""

    # Карта синонимов колонок разных версий VESC Tool
    VESC_COLUMN_MAP = {
        "time_ms": ["t_ms", "time_ms", "ms_today", "timestamp_ms"],
        "voltage": ["input_voltage", "v_in", "voltage", "battery_voltage"],
        "current_bat": ["current_in", "battery_current", "i_in", "current_battery"],
        "current_phase": ["current_motor", "motor_current", "i_motor", "phase_current"],
        "erpm": ["erpm", "rpm"],
        "duty": ["duty_cycle", "duty", "duty_now"],
        "temp_mosfet": ["temp_mosfet", "temp_fet", "mosfet_temp", "temp_mos1"],
        "temp_motor": ["temp_motor", "motor_temp"],
        "speed_ms": ["speed", "gps_speed", "speed_ms"],
        "lat": ["gnss_lat", "lat", "latitude"],
        "lon": ["gnss_lon", "lon", "longitude"],
    }

    def __init__(self, target_dt: float = 0.05):
        """\n        :param target_dt: Шаг единой временной сетки в секундах (0.05 с = 20 Гц).\n        """
        self.target_dt = target_dt

    def analyze_vesc_csv(self, file_path: str, params: Optional[VehicleParams] = None) -> AnalysisResult:
        """Выполняет полный цикл разбора и физического расчёта CSV-лога VESC."""
        if params is None:
            params = VehicleParams()

        df = self._load_and_normalize_vesc(file_path)
        df = self._resample_timeline(df)
        df = self._filter_noise(df)

        time_s = df["time_s"].to_numpy(dtype=np.float64)
        voltage_v = df["voltage"].to_numpy(dtype=np.float64)
        current_bat_a = df["current_bat"].to_numpy(dtype=np.float64)
        current_phase_a = df["current_phase"].to_numpy(dtype=np.float64)
        duty_cycle = df["duty"].to_numpy(dtype=np.float64)
        temp_mosfet_c = df["temp_mosfet"].to_numpy(dtype=np.float64)
        temp_motor_c = df["temp_motor"].to_numpy(dtype=np.float64)

        # Скорость (км/ч)
        speed_kmh = self._calculate_speed_kmh(df, params)

        # Мгновенная электрическая мощность от батареи (Вт)
        power_w = voltage_v * current_bat_a

        # Пройденная дистанция (км) и энергия (Вт·ч) методом трапеций
        distance_km = float(_trapz(speed_kmh / 3.6, time_s) / 1000.0)

        pos_power = np.clip(power_w, 0.0, None)
        neg_power = np.clip(power_w, None, 0.0)
        energy_consumed_wh = float(_trapz(pos_power, time_s) / 3600.0)
        energy_regen_wh = float(abs(_trapz(neg_power, time_s)) / 3600.0)

        efficiency_wh_km = (energy_consumed_wh / distance_km) if distance_km > 0.05 else 0.0

        # Стартовое напряжение холостого хода (OCV) и максимальная просадка
        idle_mask = np.abs(current_bat_a) < 3.0
        if np.any(idle_mask[:40]):
            start_voltage_v = float(np.median(voltage_v[:40][idle_mask[:40]]))
        else:
            start_voltage_v = float(np.percentile(voltage_v, 98))

        min_voltage_v = float(np.min(voltage_v))
        max_voltage_sag_v = max(0.0, start_voltage_v - min_voltage_v)

        # Динамическое внутреннее сопротивление батареи (DCIR в мОм)
        dcir_mohm, dcir_count = self._calculate_dynamic_dcir(time_s, voltage_v, current_bat_a)

        # Поиск узких мест и ограничений
        bottlenecks = self._detect_bottlenecks(
            time_s=time_s,
            voltage_v=voltage_v,
            current_bat_a=current_bat_a,
            current_phase_a=current_phase_a,
            duty_cycle=duty_cycle,
            temp_mosfet_c=temp_mosfet_c,
            temp_motor_c=temp_motor_c,
            params=params,
        )

        # Средняя скорость в движении (> 2 км/ч)
        moving_speeds = speed_kmh[speed_kmh > 2.0]
        avg_speed_kmh = float(np.mean(moving_speeds)) if len(moving_speeds) > 0 else 0.0

        lat = df["lat"].to_numpy(dtype=np.float32) if "lat" in df.columns else None
        lon = df["lon"].to_numpy(dtype=np.float32) if "lon" in df.columns else None

        return AnalysisResult(
            duration_sec=float(time_s[-1] - time_s[0]),
            distance_km=distance_km,
            max_speed_kmh=float(np.max(speed_kmh)),
            avg_speed_kmh=avg_speed_kmh,
            start_voltage_v=start_voltage_v,
            min_voltage_v=min_voltage_v,
            max_voltage_sag_v=max_voltage_sag_v,
            calculated_dcir_mohm=dcir_mohm,
            dcir_samples_count=dcir_count,
            peak_battery_current_a=float(np.max(current_bat_a)),
            peak_phase_current_a=float(np.max(np.abs(current_phase_a))),
            peak_power_w=float(np.max(power_w)),
            energy_consumed_wh=energy_consumed_wh,
            energy_regen_wh=energy_regen_wh,
            efficiency_wh_km=efficiency_wh_km,
            max_mosfet_temp_c=float(np.max(temp_mosfet_c)),
            max_motor_temp_c=float(np.max(temp_motor_c)),
            bottlenecks=bottlenecks,
            time_s=time_s.astype(np.float32),
            speed_kmh=speed_kmh.astype(np.float32),
            voltage_v=voltage_v.astype(np.float32),
            current_bat_a=current_bat_a.astype(np.float32),
            current_phase_a=current_phase_a.astype(np.float32),
            power_w=power_w.astype(np.float32),
            duty_cycle=duty_cycle.astype(np.float32),
            temp_mosfet_c=temp_mosfet_c.astype(np.float32),
            temp_motor_c=temp_motor_c.astype(np.float32),
            lat=lat,
            lon=lon,
        )

    def _load_and_normalize_vesc(self, file_path: str) -> pd.DataFrame:
        """Читает CSV с автоопределением разделителя и нормализует названия колонок."""
        with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
            first_line = f.readline()
        sep = ";" if first_line.count(";") > first_line.count(",") else ","

        df = pd.read_csv(file_path, sep=sep)
        df.columns = [c.strip().lower() for c in df.columns]

        rename_dict = {}
        for canonical_name, aliases in self.VESC_COLUMN_MAP.items():
            for alias in aliases:
                if alias in df.columns:
                    rename_dict[alias] = canonical_name
                    break

        df = df.rename(columns=rename_dict)

        required = ["time_ms", "voltage", "current_bat"]
        missing = [col for col in required if col not in df.columns]
        if missing:
            raise ValueError(f"В CSV-файле отсутствуют обязательные колонки: {missing}")

        optional_defaults = {
            "current_phase": 0.0,
            "erpm": 0.0,
            "duty": 0.0,
            "temp_mosfet": 25.0,
            "temp_motor": 25.0,
        }
        for col, default_val in optional_defaults.items():
            if col not in df.columns:
                df[col] = default_val

        # Приведение скважности к диапазону 0.0 .. 1.0
        if df["duty"].abs().max() > 1.5:
            df["duty"] = df["duty"] / 100.0

        # Приведение времени к секундам от старта лога
        df = df.dropna(subset=["time_ms", "voltage", "current_bat"]).copy()
        df["time_s"] = (df["time_ms"] - df["time_ms"].iloc[0]) / 1000.0

        # Сортировка и удаление дубликатов по метке времени
        df = df.sort_values("time_s").drop_duplicates(subset=["time_s"]).reset_index(drop=True)

        if len(df) < 10:
            raise ValueError("Лог слишком короткий для анализа (менее 10 точек).")

        return df

    def _resample_timeline(self, df: pd.DataFrame) -> pd.DataFrame:
        """Приводит неравномерный лог к фиксированной частоте дискретизации (target_dt)."""
        t_start = df["time_s"].iloc[0]
        t_end = df["time_s"].iloc[-1]
        uniform_time = np.arange(t_start, t_end, self.target_dt)

        resampled_data = {"time_s": uniform_time}
        numeric_cols = [
            c for c in df.columns
            if c not in ("time_s", "time_ms") and pd.api.types.is_numeric_dtype(df[c])
        ]

        orig_time = df["time_s"].to_numpy()
        for col in numeric_cols:
            orig_vals = df[col].ffill().bfill().to_numpy()
            resampled_data[col] = np.interp(uniform_time, orig_time, orig_vals)

        return pd.DataFrame(resampled_data)

    def _filter_noise(self, df: pd.DataFrame) -> pd.DataFrame:
        """Убирает одиночные импульсные выбросы АЦП медианным фильтром с окном 3."""
        cols_to_filter = ["voltage", "current_bat", "current_phase", "erpm", "temp_mosfet", "temp_motor"]
        for col in cols_to_filter:
            if col in df.columns:
                df[col] = df[col].rolling(window=3, center=True, min_periods=1).median()
        return df

    def _calculate_speed_kmh(self, df: pd.DataFrame, params: VehicleParams) -> np.ndarray:
        """Вычисляет линейную скорость (км/ч) по ERPM мотора или GPS."""
        if df["erpm"].abs().max() > 50 and params.pole_pairs > 0:
            mechanical_rpm = np.abs(df["erpm"].to_numpy()) / params.pole_pairs
            wheel_circumference_m = np.pi * (params.wheel_diameter_mm / 1000.0)
            speed_ms = (mechanical_rpm / 60.0) * wheel_circumference_m
            return speed_ms * 3.6
        elif "speed_ms" in df.columns:
            return np.abs(df["speed_ms"].to_numpy()) * 3.6
        return np.zeros(len(df))

    def _calculate_dynamic_dcir(
        self,
        time_s: np.ndarray,
        voltage_v: np.ndarray,
        current_bat_a: np.ndarray,
    ) -> Tuple[Optional[float], int]:
        """\n        Вычисляет динамическое внутреннее сопротивление АКБ (мОм) на резких стартах:\n        DCIR = |dU| / dI.\n        Исключает участки рекуперации и плавного накатывания.\n        """
        dt = self.target_dt
        window_steps = max(3, int(round(0.5 / dt)))
        if len(time_s) <= window_steps * 2:
            return None, 0

        dcir_candidates = []
        i = 0
        n = len(time_s)

        while i < n - window_steps:
            i_start = current_bat_a[i]
            i_end = current_bat_a[i + window_steps]
            delta_i = i_end - i_start

            # Резкий старт без рекуперации: ток >= 0 А, прирост >= 25 А за 0.5 сек
            if i_start >= 0.0 and delta_i >= 25.0:
                segment_i = current_bat_a[i : i + window_steps + 1]
                segment_u = voltage_v[i : i + window_steps + 1]

                # Исключаем провалы от сброса газа внутри окна
                if np.min(np.diff(segment_i)) >= -3.0:
                    delta_u = segment_u[0] - segment_u[-1]
                    if delta_u > 0.05:
                        r_mohm = (delta_u / delta_i) * 1000.0
                        if 1.0 <= r_mohm <= 500.0:
                            dcir_candidates.append(r_mohm)
                            i += window_steps
                            continue
            i += 1

        if not dcir_candidates:
            return None, 0

        return float(np.median(dcir_candidates)), len(dcir_candidates)

    def _detect_bottlenecks(
        self,
        time_s: np.ndarray,
        voltage_v: np.ndarray,
        current_bat_a: np.ndarray,
        current_phase_a: np.ndarray,
        duty_cycle: np.ndarray,
        temp_mosfet_c: np.ndarray,
        temp_motor_c: np.ndarray,
        params: VehicleParams,
    ) -> List[BottleneckEvent]:
        """Анализирует лог на наличие ограничений и критических режимов."""
        events: List[BottleneckEvent] = []

        # 1. Перегрев ключей контроллера (MOSFET)
        max_mos_idx = int(np.argmax(temp_mosfet_c))
        max_mos = float(temp_mosfet_c[max_mos_idx])
        if max_mos >= 80.0:
            events.append(BottleneckEvent(
                code="THERMAL_MOSFET",
                severity="critical" if max_mos >= 95.0 else "warning",
                time_sec=round(float(time_s[max_mos_idx]), 1),
                value=round(max_mos, 1),
                description=f"Высокая температура MOSFET ({max_mos:.1f}°C) — возможен термотроттлинг контроллера.",
            ))

        # 2. Перегрев обмоток мотора
        max_mot_idx = int(np.argmax(temp_motor_c))
        max_mot = float(temp_motor_c[max_mot_idx])
        if max_mot >= 100.0:
            events.append(BottleneckEvent(
                code="THERMAL_MOTOR",
                severity="critical" if max_mot >= 125.0 else "warning",
                time_sec=round(float(time_s[max_mot_idx]), 1),
                value=round(max_mot, 1),
                description=f"Перегрев мотора ({max_mot:.1f}°C) — риск деградации магнитов и лака обмоток.",
            ))

        # 3. Критическая просадка напряжения на ячейку (< 3.1 В под нагрузкой)
        min_u_idx = int(np.argmin(voltage_v))
        min_u = float(voltage_v[min_u_idx])
        min_cell_v = min_u / max(1, params.series_cells)
        if min_cell_v < 3.1:
            events.append(BottleneckEvent(
                code="VOLTAGE_SAG",
                severity="critical" if min_cell_v < 2.8 else "warning",
                time_sec=round(float(time_s[min_u_idx]), 1),
                value=round(min_u, 2),
                description=f"Глубокая просадка АКБ до {min_u:.1f} В ({min_cell_v:.2f} В/ячейку) — риск отсечки BMS.",
            ))

        # 4. Упор в Back-EMF (скважность >= 95%)
        abs_duty = np.abs(duty_cycle)
        max_duty_idx = int(np.argmax(abs_duty))
        max_duty = float(abs_duty[max_duty_idx])
        if max_duty >= 0.95:
            events.append(BottleneckEvent(
                code="BACK_EMF_LIMIT",
                severity="info",
                time_sec=round(float(time_s[max_duty_idx]), 1),
                value=round(max_duty * 100.0, 1),
                description=f"Достигнут предел заполнения ШИМ ({max_duty * 100:.0f}%) — упор в противо-ЭДС (Back-EMF) мотора.",
            ))

        # 5. Упор в программный лимит батарейного или фазного тока
        if params.battery_current_limit_a and np.max(current_bat_a) >= params.battery_current_limit_a * 0.97:
            idx = int(np.argmax(current_bat_a))
            events.append(BottleneckEvent(
                code="BATTERY_CURRENT_LIMIT",
                severity="info",
                time_sec=round(float(time_s[idx]), 1),
                value=round(float(current_bat_a[idx]), 1),
                description=f"Разгон ограничен лимитом батарейного тока ({current_bat_a[idx]:.0f} А).",
            ))

        if params.phase_current_limit_a and np.max(np.abs(current_phase_a)) >= params.phase_current_limit_a * 0.97:
            idx = int(np.argmax(np.abs(current_phase_a)))
            events.append(BottleneckEvent(
                code="PHASE_CURRENT_LIMIT",
                severity="info",
                time_sec=round(float(time_s[idx]), 1),
                value=round(float(np.abs(current_phase_a[idx])), 1),
                description=f"Старт ограничен лимитом фазного тока ({np.abs(current_phase_a[idx]):.0f} А).",
            ))

        return events
