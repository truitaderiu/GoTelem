"""
Zero-RAM MP4 GPMF track extractor and full GoPro Metadata Format (GPMF) KLV decoder.

GoPro does NOT encrypt its telemetry. Inside every GoPro MP4 (Hero 5 through Hero 13),
telemetry is stored in a standard ISO BMFF track with sample entry FourCC `gpmd`
(handler name `GoPro MET`). Each sample (~1 second) is a nested Big-Endian KLV
(Key-Length-Value) binary structure starting with `DEVC`.

This module reads ONLY the MP4 box headers (`moov` -> `trak` -> `stbl`) and seeks
directly to the `gpmd` sample byte ranges (supporting both 32-bit `stco` and 64-bit
`co64` offsets for >4 GB files), so parsing a 4 GB video takes milliseconds and uses
only a few megabytes of RAM. If `moov` is missing/corrupted, it falls back to ffmpeg
and raw `DEVC` signature recovery.
"""

from __future__ import annotations

import datetime
import json
import math
import os
import struct
import subprocess
from dataclasses import dataclass
from typing import Any, BinaryIO


def _iter_boxes(f: BinaryIO, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        f.seek(pos)
        hdr = f.read(8)
        if len(hdr) < 8:
            break
        size, btype = struct.unpack(">I4s", hdr)
        header_len = 8
        if size == 1:
            ext = f.read(8)
            if len(ext) < 8:
                break
            size = struct.unpack(">Q", ext)[0]
            header_len = 16
        elif size == 0:
            size = end - pos
        if size < header_len or pos + size > end:
            if pos + header_len <= end and size > end - pos:
                size = end - pos
            else:
                break
        yield btype, pos + header_len, pos + size
        pos += size


def _parse_mdhd(data: bytes) -> tuple[int, int]:
    if len(data) < 20:
        return 1000, 0
    version = data[0]
    if version == 1 and len(data) >= 32:
        timescale = struct.unpack(">I", data[20:24])[0]
        duration = struct.unpack(">Q", data[24:32])[0]
    else:
        timescale = struct.unpack(">I", data[12:16])[0]
        duration = struct.unpack(">I", data[16:20])[0]
    return timescale or 1000, duration


def _parse_stsd_fourcc(data: bytes) -> bytes:
    return data[12:16] if len(data) >= 16 else b""


def _parse_stts(data: bytes) -> list[tuple[int, int]]:
    if len(data) < 8:
        return []
    count = struct.unpack(">I", data[4:8])[0]
    out = []
    off = 8
    for _ in range(count):
        if off + 8 > len(data):
            break
        out.append(struct.unpack(">II", data[off:off + 8]))
        off += 8
    return out


def _parse_stsz(data: bytes) -> list[int]:
    if len(data) < 12:
        return []
    sample_size, sample_count = struct.unpack(">II", data[4:12])
    if sample_size != 0:
        return [sample_size] * sample_count
    max_avail = (len(data) - 12) // 4
    n = min(sample_count, max_avail)
    return list(struct.unpack(f">{n}I", data[12:12 + n * 4]))


def _parse_stsc(data: bytes) -> list[tuple[int, int, int]]:
    if len(data) < 8:
        return []
    count = struct.unpack(">I", data[4:8])[0]
    out = []
    off = 8
    for _ in range(count):
        if off + 12 > len(data):
            break
        out.append(struct.unpack(">III", data[off:off + 12]))
        off += 12
    return out


def _parse_stco(data: bytes, is_64: bool = False) -> list[int]:
    if len(data) < 8:
        return []
    count = struct.unpack(">I", data[4:8])[0]
    fmt = "Q" if is_64 else "I"
    sz = 8 if is_64 else 4
    max_avail = (len(data) - 8) // sz
    n = min(count, max_avail)
    return list(struct.unpack(f">{n}{fmt}", data[8:8 + n * sz]))


@dataclass
class GpmdSample:
    index: int
    start_s: float
    duration_s: float
    payload: bytes


def _inspect_trak(f: BinaryIO, start: int, end: int) -> dict[str, Any] | None:
    info: dict[str, Any] = {
        "timescale": 1000,
        "duration": 0,
        "fourcc": b"",
        "handler": "",
        "stts": [],
        "stsz": [],
        "stsc": [],
        "offsets": [],
    }
    for btype, dstart, bend in _iter_boxes(f, start, end):
        if btype == b"mdia":
            for mb, md_s, md_e in _iter_boxes(f, dstart, bend):
                if mb == b"mdhd":
                    f.seek(md_s)
                    info["timescale"], info["duration"] = _parse_mdhd(f.read(md_e - md_s))
                elif mb == b"hdlr":
                    f.seek(md_s)
                    raw = f.read(min(128, md_e - md_s))
                    if len(raw) >= 12:
                        info["handler"] = raw[12:].decode("latin1", errors="ignore").strip("\x00 ")
                elif mb == b"minf":
                    for mib, mi_s, mi_e in _iter_boxes(f, md_s, md_e):
                        if mib == b"stbl":
                            for sb, st_s, st_e in _iter_boxes(f, mi_s, mi_e):
                                if sb == b"stsd":
                                    f.seek(st_s)
                                    info["fourcc"] = _parse_stsd_fourcc(f.read(min(64, st_e - st_s)))
                                    if info["fourcc"] != b"gpmd":
                                        return None
                                elif sb == b"stts":
                                    f.seek(st_s)
                                    info["stts"] = _parse_stts(f.read(st_e - st_s))
                                elif sb == b"stsz":
                                    f.seek(st_s)
                                    info["stsz"] = _parse_stsz(f.read(st_e - st_s))
                                elif sb == b"stsc":
                                    f.seek(st_s)
                                    info["stsc"] = _parse_stsc(f.read(st_e - st_s))
                                elif sb == b"stco":
                                    f.seek(st_s)
                                    info["offsets"] = _parse_stco(f.read(st_e - st_s), is_64=False)
                                elif sb == b"co64":
                                    f.seek(st_s)
                                    info["offsets"] = _parse_stco(f.read(st_e - st_s), is_64=True)
    return info if info["fourcc"] == b"gpmd" else None


def extract_gpmd_samples_native(filepath: str) -> tuple[list[GpmdSample], dict[str, Any]]:
    file_size = os.path.getsize(filepath)
    meta: dict[str, Any] = {"file_size": file_size, "extractor": "native_mp4"}

    with open(filepath, "rb") as f:
        moov_range = None
        for btype, dstart, bend in _iter_boxes(f, 0, file_size):
            if btype == b"moov":
                moov_range = (dstart, bend)
                break

        if moov_range is None:
            raise ValueError("No 'moov' box found in MP4 file")

        gpmd_track = None
        for btype, dstart, bend in _iter_boxes(f, moov_range[0], moov_range[1]):
            if btype == b"mvhd":
                f.seek(dstart)
                mvhd = f.read(min(112, bend - dstart))
                if len(mvhd) >= 20:
                    ver = mvhd[0]
                    if ver == 1 and len(mvhd) >= 32:
                        ts = struct.unpack(">I", mvhd[20:24])[0]
                        dur = struct.unpack(">Q", mvhd[24:32])[0]
                    else:
                        ts = struct.unpack(">I", mvhd[12:16])[0]
                        dur = struct.unpack(">I", mvhd[16:20])[0]
                    if ts:
                        meta["movie_duration_s"] = dur / ts
            elif btype == b"trak":
                track_info = _inspect_trak(f, dstart, bend)
                if track_info and track_info.get("fourcc") == b"gpmd":
                    gpmd_track = track_info

        if gpmd_track is None:
            raise ValueError("No 'gpmd' telemetry track found in MP4 file")

        timescale = gpmd_track["timescale"]
        sizes = gpmd_track["stsz"]
        stts = gpmd_track["stts"]
        stsc = gpmd_track["stsc"]
        offsets = gpmd_track["offsets"]

        sample_times: list[tuple[float, float]] = []
        t_ticks = 0
        for sc, sd in stts:
            for _ in range(sc):
                sample_times.append((t_ticks / timescale, sd / timescale))
                t_ticks += sd

        samples: list[GpmdSample] = []
        sample_idx = 0
        for chunk_i, chunk_offset in enumerate(offsets):
            chunk_1based = chunk_i + 1
            spc = 1
            for first_c, count_c, _ in stsc:
                if first_c <= chunk_1based:
                    spc = count_c
                else:
                    break
            byte_pos = chunk_offset
            for _ in range(spc):
                if sample_idx >= len(sizes):
                    break
                sz = sizes[sample_idx]
                if byte_pos + sz <= file_size:
                    f.seek(byte_pos)
                    raw = f.read(sz)
                    start_s, dur_s = (
                        sample_times[sample_idx]
                        if sample_idx < len(sample_times)
                        else (float(sample_idx), 1.0)
                    )
                    samples.append(GpmdSample(sample_idx, start_s, dur_s, raw))
                byte_pos += sz
                sample_idx += 1

        meta["gpmd_timescale"] = timescale
        meta["gpmd_sample_count"] = len(samples)
        meta["gpmd_total_bytes"] = sum(len(s.payload) for s in samples)
        return samples, meta


def extract_gpmd_samples_ffmpeg_fallback(filepath: str) -> tuple[list[GpmdSample], dict[str, Any]]:
    probe = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_streams", filepath],
        capture_output=True, text=True, check=False,
    )
    stream_idx = None
    duration = 0.0
    if probe.returncode == 0 and probe.stdout:
        pdata = json.loads(probe.stdout)
        for s in pdata.get("streams", []):
            if s.get("codec_tag_string") == "gpmd":
                stream_idx = s["index"]
                duration = float(s.get("duration") or 0.0)
                break
    if stream_idx is None:
        raise ValueError("No gpmd stream found via ffprobe")

    proc = subprocess.run(
        [
            "ffmpeg", "-v", "quiet", "-i", filepath,
            "-map", f"0:{stream_idx}", "-codec", "copy", "-f", "data", "pipe:1",
        ],
        capture_output=True, check=False,
    )
    raw = proc.stdout
    packets: list[bytes] = []
    off = 0
    while off + 8 <= len(raw):
        key = raw[off:off + 4]
        sz = raw[off + 5]
        rep = struct.unpack(">H", raw[off + 6:off + 8])[0]
        plen = sz * rep
        padded = (plen + 3) & ~3
        if key == b"DEVC" and off + 8 + plen <= len(raw):
            packets.append(raw[off:off + 8 + padded])
        off += 8 + padded

    dt = (duration / len(packets)) if (packets and duration > 0) else 1.0
    samples = [GpmdSample(i, i * dt, dt, pkt) for i, pkt in enumerate(packets)]
    return samples, {
        "file_size": os.path.getsize(filepath),
        "extractor": "ffmpeg_fallback",
        "gpmd_sample_count": len(samples),
        "gpmd_total_bytes": len(raw),
    }


def extract_gpmd_samples(filepath: str) -> tuple[list[GpmdSample], dict[str, Any]]:
    try:
        return extract_gpmd_samples_native(filepath)
    except Exception:
        return extract_gpmd_samples_ffmpeg_fallback(filepath)


# ---------------------------------------------------------------------------
# 2. Full GPMF KLV Binary Decoder
# ---------------------------------------------------------------------------

GPMF_TYPE_FMT = {
    "b": ("b", 1),
    "B": ("B", 1),
    "s": ("h", 2),
    "S": ("H", 2),
    "l": ("i", 4),
    "L": ("I", 4),
    "f": ("f", 4),
    "d": ("d", 8),
    "j": ("q", 8),
    "J": ("Q", 8),
    "F": ("4s", 4),
}


def _decode_simple_values(typ: str, sz: int, rep: int, payload: bytes) -> Any:
    if typ == "c":
        if rep > 1 and sz > 1:
            return [
                payload[i * sz:(i + 1) * sz].decode("latin1", errors="replace").rstrip("\x00")
                for i in range(rep)
            ]
        return payload.decode("latin1", errors="replace").rstrip("\x00")
    if typ == "U":
        return payload.decode("ascii", errors="replace").strip("\x00")
    if typ not in GPMF_TYPE_FMT:
        return payload

    fmt_ch, el_sz = GPMF_TYPE_FMT[typ]
    cols = max(1, sz // el_sz)
    total_els = cols * rep
    needed = total_els * el_sz
    if needed > len(payload):
        rep = len(payload) // (cols * el_sz)
        total_els = cols * rep
        needed = total_els * el_sz
    if total_els == 0:
        return []
    vals = struct.unpack(f">{total_els}{fmt_ch}", payload[:needed])
    if cols == 1:
        return list(vals)
    return [vals[i * cols:(i + 1) * cols] for i in range(rep)]


def _decode_complex_values(type_str: str, sz: int, rep: int, payload: bytes) -> list[tuple[Any, ...]]:
    fmt_parts = []
    expected_sz = 0
    for ch in type_str:
        if ch in GPMF_TYPE_FMT:
            fch, esz = GPMF_TYPE_FMT[ch]
            fmt_parts.append(fch)
            expected_sz += esz
        elif ch == "c":
            fmt_parts.append("c")
            expected_sz += 1
        else:
            return []
    if expected_sz == 0 or expected_sz != sz:
        return []
    rec_fmt = ">" + "".join(fmt_parts)
    rows = []
    max_rep = min(rep, len(payload) // sz)
    for i in range(max_rep):
        rows.append(struct.unpack(rec_fmt, payload[i * sz:(i + 1) * sz]))
    return rows


def _apply_scale(val: Any, scal: list[float] | None) -> Any:
    if not scal:
        return val
    if isinstance(val, (tuple, list)):
        if len(scal) == 1:
            s = scal[0] or 1.0
            return tuple(v / s if isinstance(v, (int, float)) else v for v in val)
        return tuple(
            v / (scal[i] if i < len(scal) and scal[i] else 1.0)
            if isinstance(v, (int, float)) else v
            for i, v in enumerate(val)
        )
    if isinstance(val, (int, float)):
        s = scal[0] or 1.0
        return val / s
    return val


def _remap_orin(vec: tuple[float, ...], orin: str) -> tuple[float, float, float]:
    """Map raw sensor axes via `ORIN` (e.g. 'ZXY') into (X=lateral, Y=vertical, Z=longitudinal)."""
    if len(vec) < 3:
        return (0.0, 0.0, 0.0)
    if not orin or len(orin) != 3:
        return (float(vec[0]), float(vec[1]), float(vec[2]))
    out = {"X": 0.0, "Y": 0.0, "Z": 0.0}
    for i, ch in enumerate(orin):
        axis = ch.upper()
        sign = 1.0 if ch.isupper() else -1.0
        if axis in out:
            out[axis] = float(vec[i]) * sign
    return (out["X"], out["Y"], out["Z"])


def _parse_gpsu(gpsu_str: str) -> datetime.datetime | None:
    if not gpsu_str or len(gpsu_str) < 12:
        return None
    try:
        yy = int(gpsu_str[0:2])
        year = 2000 + yy if yy < 80 else 1900 + yy
        mo = int(gpsu_str[2:4])
        da = int(gpsu_str[4:6])
        hh = int(gpsu_str[6:8])
        mi = int(gpsu_str[8:10])
        sec_f = float(gpsu_str[10:])
        base = datetime.datetime(year, mo, da, hh, mi, 0, tzinfo=datetime.timezone.utc)
        return base + datetime.timedelta(seconds=sec_f)
    except Exception:
        return None


def _gps9_timestamp(days_since_2000: float, secs_since_midnight: float) -> datetime.datetime | None:
    try:
        epoch = datetime.datetime(2000, 1, 1, tzinfo=datetime.timezone.utc)
        return epoch + datetime.timedelta(days=int(round(days_since_2000)), seconds=float(secs_since_midnight))
    except Exception:
        return None


def _walk_klv(buf: bytes):
    off = 0
    n = len(buf)
    while off + 8 <= n:
        key = buf[off:off + 4].decode("ascii", errors="replace")
        typ = chr(buf[off + 4])
        sz = buf[off + 5]
        rep = struct.unpack(">H", buf[off + 6:off + 8])[0]
        plen = sz * rep
        padded = (plen + 3) & ~3
        if off + 8 + plen > n:
            break
        yield key, typ, sz, rep, buf[off + 8:off + 8 + plen]
        off += 8 + padded


def decode_gpmf_file(filepath: str) -> dict[str, Any]:
    samples, mp4_meta = extract_gpmd_samples(filepath)

    camera_model = "GoPro"
    streams_found: set[str] = set()

    gps9_points: list[dict[str, Any]] = []
    gps5_points: list[dict[str, Any]] = []
    accl_points: list[dict[str, Any]] = []
    gyro_points: list[dict[str, Any]] = []
    grav_points: list[dict[str, Any]] = []
    cori_points: list[dict[str, Any]] = []
    temp_points: list[dict[str, Any]] = []
    iso_points: list[dict[str, Any]] = []
    shutter_points: list[dict[str, Any]] = []
    wbal_points: list[dict[str, Any]] = []
    wind_points: list[dict[str, Any]] = []
    audio_points: list[dict[str, Any]] = []
    scene_points: list[dict[str, Any]] = []

    for smp in samples:
        t0 = smp.start_s
        dur = smp.duration_s if smp.duration_s > 0 else 1.0

        for dkey, dtyp, _, _, dpayload in _walk_klv(smp.payload):
            if dkey != "DEVC" or dtyp != "\x00":
                continue

            for key, typ, sz, rep, payload in _walk_klv(dpayload):
                if key == "DVNM" and typ == "c":
                    name = _decode_simple_values(typ, sz, rep, payload)
                    if isinstance(name, str) and name:
                        camera_model = name
                elif key == "STRM" and typ == "\x00":
                    _decode_strm(
                        payload, t0, dur, streams_found,
                        gps9_points, gps5_points, accl_points, gyro_points,
                        grav_points, cori_points, temp_points, iso_points,
                        shutter_points, wbal_points, wind_points, audio_points,
                        scene_points,
                    )

    gps_source = "GPS9" if gps9_points else ("GPS5" if gps5_points else "NONE")
    raw_gps = gps9_points if gps9_points else gps5_points

    total_duration = (
        (samples[-1].start_s + samples[-1].duration_s) if samples
        else float(mp4_meta.get("movie_duration_s", 0.0))
    )

    return {
        "camera_model": camera_model,
        "mp4_meta": mp4_meta,
        "duration_s": round(total_duration, 4),
        "gps_source": gps_source,
        "streams_found": sorted(streams_found),
        "gps": raw_gps,
        "accl": accl_points,
        "gyro": gyro_points,
        "grav": grav_points,
        "cori": cori_points,
        "temp": temp_points,
        "iso": iso_points,
        "shutter": shutter_points,
        "wbal": wbal_points,
        "wind": wind_points,
        "audio": audio_points,
        "scene": scene_points,
    }


def _decode_strm(
    payload: bytes,
    t0: float,
    dur: float,
    streams_found: set[str],
    gps9_points: list[dict[str, Any]],
    gps5_points: list[dict[str, Any]],
    accl_points: list[dict[str, Any]],
    gyro_points: list[dict[str, Any]],
    grav_points: list[dict[str, Any]],
    cori_points: list[dict[str, Any]],
    temp_points: list[dict[str, Any]],
    iso_points: list[dict[str, Any]],
    shutter_points: list[dict[str, Any]],
    wbal_points: list[dict[str, Any]],
    wind_points: list[dict[str, Any]],
    audio_points: list[dict[str, Any]],
    scene_points: list[dict[str, Any]],
) -> None:
    scal: list[float] | None = None
    orin: str = ""
    type_str: str = ""
    gpsf: int = 3
    gpsp: float = 0.0
    gpsu_dt: datetime.datetime | None = None

    for key, typ, sz, rep, val_bytes in _walk_klv(payload):
        if key == "SCAL":
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list):
                scal = [float(v) for v in vals]
        elif key == "ORIN" and typ == "c":
            v = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(v, str):
                orin = v
        elif key == "TYPE" and typ == "c":
            v = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(v, str):
                type_str = v
        elif key == "GPSF":
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                gpsf = int(vals[0])
        elif key == "GPSP":
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                gpsp = float(vals[0]) / 100.0
        elif key == "GPSU":
            s = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(s, str):
                gpsu_dt = _parse_gpsu(s)
        elif key == "TMPC":
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                streams_found.add("TMPC")
                temp_points.append({"t": round(t0 + dur * 0.5, 4), "c": round(float(vals[0]), 2)})

        elif key == "GPS9" and typ == "?" and type_str:
            streams_found.add("GPS9")
            rows = _decode_complex_values(type_str, sz, rep, val_bytes)
            n = len(rows)
            for i, row in enumerate(rows):
                srow = _apply_scale(row, scal)
                if len(srow) < 9:
                    continue
                t = t0 + (dur * i / n) if n else t0
                dt_utc = _gps9_timestamp(srow[5], srow[6])
                gps9_points.append({
                    "t": round(t, 4),
                    "utc": dt_utc.isoformat() if dt_utc else None,
                    "lat": float(srow[0]),
                    "lon": float(srow[1]),
                    "alt": float(srow[2]),
                    "speed2d": float(srow[3]),
                    "speed3d": float(srow[4]),
                    "dop": float(srow[7]),
                    "fix": int(round(srow[8])),
                })

        elif key == "GPS5":
            streams_found.add("GPS5")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list):
                n = len(rows)
                for i, row in enumerate(rows):
                    srow = _apply_scale(row, scal)
                    if not isinstance(srow, (tuple, list)) or len(srow) < 5:
                        continue
                    t = t0 + (dur * i / n) if n else t0
                    dt_utc = (
                        (gpsu_dt + datetime.timedelta(seconds=dur * i / n))
                        if (gpsu_dt and n) else gpsu_dt
                    )
                    gps5_points.append({
                        "t": round(t, 4),
                        "utc": dt_utc.isoformat() if dt_utc else None,
                        "lat": float(srow[0]),
                        "lon": float(srow[1]),
                        "alt": float(srow[2]),
                        "speed2d": float(srow[3]),
                        "speed3d": float(srow[4]),
                        "dop": gpsp,
                        "fix": gpsf,
                    })

        elif key == "ACCL":
            streams_found.add("ACCL")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                n = len(rows)
                bins = min(20, n)
                step = n / bins
                for b in range(bins):
                    i0 = int(b * step)
                    i1 = max(i0 + 1, int((b + 1) * step))
                    sx = sy = sz_v = 0.0
                    g_min = 99.0
                    g_max = 0.0
                    cnt = 0
                    for j in range(i0, min(i1, n)):
                        sv = _apply_scale(rows[j], scal)
                        if isinstance(sv, (tuple, list)) and len(sv) >= 3:
                            rx, ry, rz = _remap_orin(sv, orin)
                            sx += rx; sy += ry; sz_v += rz; cnt += 1
                            gi = math.sqrt(rx * rx + ry * ry + rz * rz) / 9.80665
                            if gi < g_min:
                                g_min = gi
                            if gi > g_max:
                                g_max = gi
                    if cnt:
                        ax, ay, az = sx / cnt, sy / cnt, sz_v / cnt
                        g_tot = math.sqrt(ax * ax + ay * ay + az * az) / 9.80665
                        accl_points.append({
                            "t": round(t0 + dur * (b + 0.5) / bins, 4),
                            "x": round(ax / 9.80665, 4),
                            "y": round(ay / 9.80665, 4),
                            "z": round(az / 9.80665, 4),
                            "g": round(g_tot, 4),
                            "g_min": round(g_min, 4),
                            "g_max": round(g_max, 4),
                        })

        elif key == "GYRO":
            streams_found.add("GYRO")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                n = len(rows)
                bins = min(20, n)
                step = n / bins
                for b in range(bins):
                    i0 = int(b * step)
                    i1 = max(i0 + 1, int((b + 1) * step))
                    sx = sy = sz_v = 0.0
                    cnt = 0
                    for j in range(i0, min(i1, n)):
                        sv = _apply_scale(rows[j], scal)
                        if isinstance(sv, (tuple, list)) and len(sv) >= 3:
                            rx, ry, rz = _remap_orin(sv, orin)
                            sx += rx; sy += ry; sz_v += rz; cnt += 1
                    if cnt:
                        gyro_points.append({
                            "t": round(t0 + dur * (b + 0.5) / bins, 4),
                            "x": round(math.degrees(sx / cnt), 2),
                            "y": round(math.degrees(sy / cnt), 2),
                            "z": round(math.degrees(sz_v / cnt), 2),
                        })

        elif key == "GRAV":
            streams_found.add("GRAV")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                n = len(rows)
                # Preserve FULL native frame-exact GRAV rate (up to 60 Hz!) for silk-smooth Horizon Lock
                bins = min(60, n)
                for b in range(bins):
                    j = min(n - 1, max(0, int(round((b + 0.5) * n / bins - 0.5))))
                    sv = _apply_scale(rows[j], scal)
                    if isinstance(sv, (tuple, list)) and len(sv) >= 3:
                        gx, gy, gz = float(sv[0]), float(sv[1]), float(sv[2])
                        norm = math.sqrt(gx * gx + gy * gy + gz * gz) or 1.0
                        gx /= norm; gy /= norm; gz /= norm
                        # Hero 11 GRAV: gx=lateral, gy=vertical (+1 upright), gz=forward/back
                        # Exact 3D projected optical horizon roll around the lens Z axis: atan2(gx, gy)
                        # (works at ANY pitch angle AND full 360 deg flips; smooth fade only when pointing >80 deg straight down!)
                        horiz_mag = math.hypot(gx, gy)
                        raw_roll = math.degrees(math.atan2(gx, gy)) if horiz_mag > 0.05 else 0.0
                        if horiz_mag < 0.22:
                            fade = max(0.0, (horiz_mag - 0.05) / 0.17)
                            raw_roll *= fade * fade * (3.0 - 2.0 * fade)
                        roll_deg = raw_roll
                        pitch_deg = math.degrees(math.atan2(gz, max(1e-4, horiz_mag)))
                        grav_points.append({
                            "t": round(t0 + dur * (b + 0.5) / bins, 5),
                            "gx": round(gx, 4),
                            "gy": round(gy, 4),
                            "gz": round(gz, 4),
                            "roll": round(roll_deg, 3),
                            "pitch": round(pitch_deg, 2),
                        })

        elif key == "CORI":
            streams_found.add("CORI")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                n = len(rows)
                bins = min(15, n)
                step = n / bins
                for b in range(bins):
                    sv = _apply_scale(rows[min(int(b * step), n - 1)], scal)
                    if isinstance(sv, (tuple, list)) and len(sv) >= 4:
                        cori_points.append({
                            "t": round(t0 + dur * (b + 0.5) / bins, 4),
                            "w": round(float(sv[0]), 4),
                            "x": round(float(sv[1]), 4),
                            "y": round(float(sv[2]), 4),
                            "z": round(float(sv[3]), 4),
                        })

        elif key == "ISOE":
            streams_found.add("ISOE")
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                nums = [float(v[0] if isinstance(v, (tuple, list)) else v) for v in vals if not isinstance(v, (tuple, list)) or len(v) > 0]
                if nums:
                    iso_points.append({"t": round(t0 + dur * 0.5, 4), "iso": int(round(sum(nums) / len(nums)))})

        elif key == "SHUT":
            streams_found.add("SHUT")
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                nums = [float(v[0] if isinstance(v, (tuple, list)) else v) for v in vals if not isinstance(v, (tuple, list)) or len(v) > 0]
                if nums:
                    shutter_points.append({"t": round(t0 + dur * 0.5, 4), "s": float(sum(nums) / len(nums))})

        elif key == "WBAL":
            streams_found.add("WBAL")
            vals = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(vals, list) and vals:
                nums = [float(v[0] if isinstance(v, (tuple, list)) else v) for v in vals if not isinstance(v, (tuple, list)) or len(v) > 0]
                if nums:
                    wbal_points.append({"t": round(t0 + dur * 0.5, 4), "k": int(round(sum(nums) / len(nums)))})

        elif key == "WNDM":
            streams_found.add("WNDM")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                valid_w = [
                    float(r[1]) if (isinstance(r, (tuple, list)) and len(r) >= 2)
                    else float(r)
                    for r in rows
                    if (isinstance(r, (tuple, list)) and len(r) >= 2) or isinstance(r, (int, float))
                ]
                if valid_w:
                    wind_points.append({"t": round(t0 + dur * 0.5, 4), "level": round(sum(valid_w) / len(valid_w), 1)})

        elif key == "AALP":
            streams_found.add("AALP")
            rows = _decode_simple_values(typ, sz, rep, val_bytes)
            if isinstance(rows, list) and rows:
                valid = [r for r in rows if isinstance(r, (tuple, list)) and len(r) >= 2 and r[0] > -120]
                if valid:
                    rms = sum(r[0] for r in valid) / len(valid)
                    peak = max(r[1] for r in valid)
                    audio_points.append({"t": round(t0 + dur * 0.5, 4), "rms": round(rms, 1), "peak": round(peak, 1)})

        elif key == "SCEN" and typ == "?" and type_str:
            streams_found.add("SCEN")
            rows = _decode_complex_values(type_str, sz, rep, val_bytes)
            if rows:
                best = max(rows, key=lambda r: float(r[1]) if len(r) > 1 else 0.0)
                label = best[0].decode("ascii", errors="replace") if isinstance(best[0], bytes) else str(best[0])
                scene_points.append({"t": round(t0 + dur * 0.5, 4), "label": label, "prob": round(float(best[1]), 3)})
