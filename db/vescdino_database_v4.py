# version: v4 | file: db/vescdino_database_v4.py
"""\nАсинхронный слой работы с базой данных SQLite (aiosqlite).\nУправляет пользователями, профилями транспорта (гаражом) и метаданными заездов.\n"""

import os
import json
import uuid
from typing import Any, Dict, List, Optional
import aiosqlite


class DatabaseManager:
    """Менеджер асинхронных подключений и запросов к SQLite."""

    def __init__(self, db_path: str = "storage/vescdino.db", schema_path: str = "db/vescdino_schema_v1.sql"):
        self.db_path = db_path
        self.schema_path = schema_path

    async def init_db(self) -> None:
        """Создаёт файл базы данных и применяет DDL-схему при первом запуске."""
        os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
        with open(self.schema_path, "r", encoding="utf-8") as f:
            schema_sql = f.read()

        async with aiosqlite.connect(self.db_path) as db:
            await db.executescript(schema_sql)
            await db.commit()

    def _connect(self) -> aiosqlite.Connection:
        return aiosqlite.connect(self.db_path)

    # --- Пользователи ---

    async def upsert_user(
        self,
        telegram_id: int,
        username: Optional[str] = None,
        first_name: Optional[str] = None,
    ) -> None:
        """Создаёт пользователя или обновляет его имя/никнейм при входе в Mini App."""
        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON;")
            await db.execute(
                """\n                INSERT INTO users (telegram_id, username, first_name)\n                VALUES (?, ?, ?)\n                ON CONFLICT(telegram_id) DO UPDATE SET\n                    username = COALESCE(excluded.username, users.username),\n                    first_name = COALESCE(excluded.first_name, users.first_name)\n                """,
                (telegram_id, username, first_name),
            )
            await db.commit()

    # --- Гараж (профили электротранспорта) ---

    async def create_vehicle(
        self,
        user_id: int,
        name: str,
        series_cells: int = 20,
        pole_pairs: int = 15,
        wheel_diameter_mm: int = 280,
        rider_weight_kg: float = 50.0,
        vehicle_weight_kg: float = 35.0,
        max_battery_current_a: Optional[float] = None,
        max_phase_current_a: Optional[float] = None,
    ) -> int:
        """Добавляет новый конфиг транспорта в гараж пользователя и возвращает его ID."""
        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON;")
            cursor = await db.execute(
                """\n                INSERT INTO vehicles (\n                    user_id, name, series_cells, pole_pairs, wheel_diameter_mm,\n                    rider_weight_kg, vehicle_weight_kg, max_battery_current_a, max_phase_current_a\n                )\n                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)\n                """,
                (
                    user_id,
                    name,
                    series_cells,
                    pole_pairs,
                    wheel_diameter_mm,
                    rider_weight_kg,
                    vehicle_weight_kg,
                    max_battery_current_a,
                    max_phase_current_a,
                ),
            )
            await db.commit()
            return cursor.lastrowid

    async def get_user_vehicles(self, user_id: int) -> List[Dict[str, Any]]:
        """Возвращает список всех транспортных средств пользователя."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute(
                "SELECT * FROM vehicles WHERE user_id = ? ORDER BY created_at DESC",
                (user_id,),
            )
            rows = await cursor.fetchall()
            return [dict(row) for row in rows]

    async def get_vehicle(self, vehicle_id: int, user_id: int) -> Optional[Dict[str, Any]]:
        """Возвращает конкретный конфиг транспорта с проверкой владельца."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute(
                "SELECT * FROM vehicles WHERE id = ? AND user_id = ?",
                (vehicle_id, user_id),
            )
            row = await cursor.fetchone()
            return dict(row) if row else None

    async def delete_vehicle(self, vehicle_id: int, user_id: int) -> bool:
        """Удаляет конфиг транспорта пользователя."""
        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON;")
            cursor = await db.execute(
                "DELETE FROM vehicles WHERE id = ? AND user_id = ?",
                (vehicle_id, user_id),
            )
            await db.commit()
            return cursor.rowcount > 0

    # --- Заезды и телеметрия ---

    async def save_ride(
        self,
        ride_id: str,
        user_id: int,
        vehicle_id: Optional[int],
        title: str,
        source_type: str,
        raw_file_path: str,
        packed_data_path: str,
        summary: Dict[str, Any],
    ) -> None:
        """Сохраняет рассчитанную сводку заезда в базу данных."""
        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON;")
            await db.execute(
                """\n                INSERT INTO rides (\n                    id, user_id, vehicle_id, title, source_type, raw_file_path, packed_data_path,\n                    duration_sec, distance_km, max_speed_kmh, avg_speed_kmh,\n                    start_voltage_v, min_voltage_v, max_voltage_sag_v,\n                    calculated_dcir_mohm, dcir_samples_count,\n                    peak_battery_current_a, peak_phase_current_a, peak_power_w,\n                    energy_consumed_wh, energy_regen_wh, efficiency_wh_km,\n                    max_mosfet_temp_c, max_motor_temp_c, bottlenecks_json\n                )\n                VALUES (\n                    ?, ?, ?, ?, ?, ?, ?,\n                    ?, ?, ?, ?,\n                    ?, ?, ?,\n                    ?, ?,\n                    ?, ?, ?,\n                    ?, ?, ?,\n                    ?, ?, ?\n                )\n                """,
                (
                    ride_id,
                    user_id,
                    vehicle_id,
                    title,
                    source_type,
                    raw_file_path,
                    packed_data_path,
                    summary["duration_sec"],
                    summary["distance_km"],
                    summary["max_speed_kmh"],
                    summary["avg_speed_kmh"],
                    summary["start_voltage_v"],
                    summary["min_voltage_v"],
                    summary["max_voltage_sag_v"],
                    summary["calculated_dcir_mohm"],
                    summary["dcir_samples_count"],
                    summary["peak_battery_current_a"],
                    summary["peak_phase_current_a"],
                    summary["peak_power_w"],
                    summary["energy_consumed_wh"],
                    summary["energy_regen_wh"],
                    summary["efficiency_wh_km"],
                    summary["max_mosfet_temp_c"],
                    summary["max_motor_temp_c"],
                    summary["bottlenecks_json"],
                ),
            )
            await db.commit()

    async def get_user_rides(self, user_id: int, limit: int = 50) -> List[Dict[str, Any]]:
        """Возвращает историю заездов пользователя (от свежих к старым)."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute(
                """\n                SELECT r.*, v.name AS vehicle_name\n                FROM rides r\n                LEFT JOIN vehicles v ON r.vehicle_id = v.id\n                WHERE r.user_id = ?\n                ORDER BY r.created_at DESC\n                LIMIT ?\n                """,
                (user_id, limit),
            )
            rows = await cursor.fetchall()
            return [dict(row) for row in rows]

    async def get_ride(self, ride_id: str, user_id: Optional[int] = None) -> Optional[Dict[str, Any]]:
        """Возвращает детальную сводку заезда по UUID."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            if user_id is not None:
                cursor = await db.execute(
                    """\n                    SELECT r.*, v.name AS vehicle_name\n                    FROM rides r\n                    LEFT JOIN vehicles v ON r.vehicle_id = v.id\n                    WHERE r.id = ? AND r.user_id = ?\n                    """,
                    (ride_id, user_id),
                )
            else:
                cursor = await db.execute(
                    """\n                    SELECT r.*, v.name AS vehicle_name\n                    FROM rides r\n                    LEFT JOIN vehicles v ON r.vehicle_id = v.id\n                    WHERE r.id = ?\n                    """,
                    (ride_id,),
                )
            row = await cursor.fetchone()
            return dict(row) if row else None

    async def delete_ride(self, ride_id: str, user_id: int) -> Optional[Dict[str, Any]]:
        """Удаляет запись о заезде из БД и возвращает удалённую строку (чтобы очистить файлы с диска)."""
        ride = await self.get_ride(ride_id, user_id)
        if not ride:
            return None

        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON;")
            await db.execute(
                "DELETE FROM rides WHERE id = ? AND user_id = ?",
                (ride_id, user_id),
            )
            await db.commit()
        return ride

    async def save_drag_run(self, user_id: int, start_mode: str, target_kmh: int,
                            splits: Dict[str, float], ride_id: Optional[str]) -> Dict[str, Any]:
        run_id = str(uuid.uuid4())
        async with self._connect() as db:
            await db.execute("PRAGMA foreign_keys = ON")
            await db.execute(
                "INSERT INTO drag_runs (id, user_id, ride_id, start_mode, target_kmh, splits_json) VALUES (?, ?, ?, ?, ?, ?)",
                (run_id, user_id, ride_id, start_mode, target_kmh, json.dumps(splits)),
            )
            await db.commit()
        return {"id": run_id, "start_mode": start_mode, "target_kmh": target_kmh, "splits": splits, "ride_id": ride_id}

    async def get_drag_runs(self, user_id: int) -> List[Dict[str, Any]]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute(
                "SELECT * FROM drag_runs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50", (user_id,)
            )
            rows = await cursor.fetchall()
        result = []
        for row in rows:
            run = dict(row)
            run["splits"] = json.loads(run.pop("splits_json"))
            result.append(run)
        return result
