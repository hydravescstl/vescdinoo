-- version: v1 | file: db/vescdino_schema_v1.sql
-- Схема базы данных SQLite для телеметрии и виртуального диностенда

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
    telegram_id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Профили электротранспорта (гараж пользователя)
CREATE TABLE IF NOT EXISTS vehicles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    series_cells INTEGER NOT NULL DEFAULT 20,       -- Количество S в батарее (например, 20S)
    pole_pairs INTEGER NOT NULL DEFAULT 15,         -- Количество пар полюсов мотора
    wheel_diameter_mm INTEGER NOT NULL DEFAULT 280, -- Диаметр колеса с покрышкой в мм
    rider_weight_kg REAL DEFAULT 50.0,              -- Вес райдера (кг)
    vehicle_weight_kg REAL DEFAULT 35.0,            -- Вес транспорта (кг)
    max_battery_current_a REAL,                     -- Батарейный лимит контроллера (А)
    max_phase_current_a REAL,                       -- Фазный лимит контроллера (А)
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
);

-- Сводные результаты и метаданные заездов
CREATE TABLE IF NOT EXISTS rides (
    id TEXT PRIMARY KEY,                            -- UUID4 заезда
    user_id INTEGER NOT NULL,
    vehicle_id INTEGER,
    title TEXT,                                     -- Название заезда или имя исходного файла
    source_type TEXT NOT NULL,                      -- 'vesc_csv', 'fardriver_csv', 'live_gps'
    raw_file_path TEXT NOT NULL,                    -- Путь к исходному файлу
    packed_data_path TEXT NOT NULL,                 -- Путь к сжатому пакету массивов для Canvas

    -- Дистанция, время и скорость
    duration_sec REAL NOT NULL,
    distance_km REAL DEFAULT 0.0,
    max_speed_kmh REAL DEFAULT 0.0,
    avg_speed_kmh REAL DEFAULT 0.0,

    -- Напряжение и внутреннее сопротивление АКБ
    start_voltage_v REAL,
    min_voltage_v REAL,
    max_voltage_sag_v REAL,                         -- Максимальная просадка под нагрузкой (В)
    calculated_dcir_mohm REAL,                      -- Динамический DCIR батареи (мОм)
    dcir_samples_count INTEGER DEFAULT 0,           -- Число резких разгонов в выборке DCIR

    -- Токи, мощность и расход
    peak_battery_current_a REAL,
    peak_phase_current_a REAL,
    peak_power_w REAL,
    energy_consumed_wh REAL,
    energy_regen_wh REAL,
    efficiency_wh_km REAL,                          -- Удельный расход (Вт·ч/км)

    -- Температурные пики
    max_mosfet_temp_c REAL,
    max_motor_temp_c REAL,

    -- Диагностика узких мест (JSON-список событий)
    bottlenecks_json TEXT DEFAULT '[]',

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
    FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_vehicles_user ON vehicles(user_id);
CREATE INDEX IF NOT EXISTS idx_rides_user_created ON rides(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS drag_runs (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
    ride_id TEXT REFERENCES rides(id) ON DELETE SET NULL,
    start_mode TEXT NOT NULL CHECK (start_mode IN ('gps', 'test')),
    target_kmh INTEGER NOT NULL,
    splits_json TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_drag_runs_user_created ON drag_runs(user_id, created_at DESC);
