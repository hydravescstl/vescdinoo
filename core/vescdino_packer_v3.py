# version: v3 | file: core/vescdino_packer_v3.py
"""\nБинарный упаковщик массивов телеметрии для сверхбыстрой передачи в Telegram Mini App.\nФормат: zlib-сжатый бинарный буфер (RFC 1950 deflate) с заголовком VDN1 и массивами Float32.\nНа клиенте (JS) распаковывается нативным DecompressionStream('deflate') прямо в Float32Array\nбез затрат на парсинг JSON (30 000+ точек распаковываются за ~2-3 мс).\n"""

import os
import struct
import zlib
from typing import Dict, Optional
import numpy as np

from core.vescdino_analyzer_v2 import AnalysisResult


MAGIC_HEADER = b"VDN1"
FLAG_HAS_GPS = 1 << 0

# Порядок базовых каналов в бинарном пакете (все float32 little-endian)
BASE_CHANNELS = (
    "time_s",
    "speed_kmh",
    "voltage_v",
    "current_bat_a",
    "current_phase_a",
    "power_w",
    "duty_cycle",
    "temp_mosfet_c",
    "temp_motor_c",
)

GPS_CHANNELS = ("lat", "lon")


def pack_analysis_result(result: AnalysisResult, output_path: str, compression_level: int = 6) -> int:
    """\n    Упаковывает массивы AnalysisResult в сжатый бинарный файл.\n    Возвращает размер итогового файла в байтах.\n    """
    n_points = len(result.time_s)
    if n_points == 0:
        raise ValueError("Невозможно упаковать пустой результат анализа (0 точек).")

    has_gps = (
        result.lat is not None
        and result.lon is not None
        and len(result.lat) == n_points
        and len(result.lon) == n_points
        and not np.all(np.isnan(result.lat))
    )

    flags = FLAG_HAS_GPS if has_gps else 0
    header = struct.pack("<4sII", MAGIC_HEADER, n_points, flags)

    chunks = [header]
    for channel_name in BASE_CHANNELS:
        arr = getattr(result, channel_name)
        arr_f32 = np.ascontiguousarray(arr, dtype="<f4")
        if len(arr_f32) != n_points:
            raise ValueError(f"Несовпадение длины канала {channel_name}: {len(arr_f32)} != {n_points}")
        chunks.append(arr_f32.tobytes())

    if has_gps:
        lat_f32 = np.ascontiguousarray(np.nan_to_num(result.lat, nan=0.0), dtype="<f4")
        lon_f32 = np.ascontiguousarray(np.nan_to_num(result.lon, nan=0.0), dtype="<f4")
        chunks.append(lat_f32.tobytes())
        chunks.append(lon_f32.tobytes())

    raw_payload = b"".join(chunks)
    compressed_payload = zlib.compress(raw_payload, level=compression_level)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with open(output_path, "wb") as f:
        f.write(compressed_payload)

    return len(compressed_payload)


def unpack_binary_file(file_path: str) -> Dict[str, np.ndarray]:
    """\n    Распаковывает бинарный файл обратно в словарь NumPy-массивов (для тестов и отладки).\n    """
    with open(file_path, "rb") as f:
        compressed_payload = f.read()

    raw_payload = zlib.decompress(compressed_payload)
    if len(raw_payload) < 12:
        raise ValueError("Повреждённый бинарный пакет: длина меньше заголовка.")

    magic, n_points, flags = struct.unpack("<4sII", raw_payload[:12])
    if magic != MAGIC_HEADER:
        raise ValueError(f"Неверная сигнатура файла: {magic!r}")

    has_gps = bool(flags & FLAG_HAS_GPS)
    channels = list(BASE_CHANNELS) + (list(GPS_CHANNELS) if has_gps else [])

    expected_size = 12 + len(channels) * n_points * 4
    if len(raw_payload) != expected_size:
        raise ValueError(f"Неверный размер распакованных данных: {len(raw_payload)} != {expected_size}")

    result: Dict[str, np.ndarray] = {}
    offset = 12
    byte_len = n_points * 4

    for ch in channels:
        arr = np.frombuffer(raw_payload, dtype="<f4", count=n_points, offset=offset)
        result[ch] = arr.copy()
        offset += byte_len

    return result
