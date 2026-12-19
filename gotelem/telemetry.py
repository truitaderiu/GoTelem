"""
Intelligent Telemetry Engine: GPS corruption diagnostics & repair, physics metrics,
automatic highlight/jump/peak detection, scene-aware preset recommendations, and
6-format data exporter (GPX, CSV, JSON, GeoJSON, KML, MGJSON).
"""

from __future__ import annotations

import csv
import io
import json
import math
from typing import Any
from xml.sax.saxutils import escape as xml_escape


EARTH_RADIUS_M = 6_371_000.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1, rlat2 = math.radians(lat1), math.radians(lat2)
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(rlat1) * math.cos(rlat2) * math.sin(dlon / 2) ** 2
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1, rlat2 = math.radians(lat1), math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(rlat2)
    x = math.cos(rlat1) * math.sin(rlat2) - math.sin(rlat1) * math.cos(rlat2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _moving_average(values: list[float], window: int) -> list[float]:
    n = len(values)
    if window <= 1 or n < 3:
        return list(values)
    half = window // 2
    out = [0.0] * n
    prefix = [0.0] * (n + 1)
    for i, v in enumerate(values):
        prefix[i + 1] = prefix[i] + v
    for i in range(n):
        lo = max(0, i - half)
        hi = min(n, i + half + 1)
        out[i] = (prefix[hi] - prefix[lo]) / (hi - lo)
    return out


def _circular_moving_average_deg(angles: list[float], window: int) -> list[float]:
    n = len(angles)
    if window <= 1 or n < 3:
        return list(angles)
    sins = _moving_average([math.sin(math.radians(a)) for a in angles], window)
    coss = _moving_average([math.cos(math.radians(a)) for a in angles], window)
    return [(math.degrees(math.atan2(s, c)) + 360.0) % 360.0 for s, c in zip(sins, coss)]


def _interp_stream(stream: list[dict[str, Any]], t: float, keys: list[str]) -> dict[str, float]:
    if not stream:
        return {k: 0.0 for k in keys}
    if t <= stream[0]["t"]:
        return {k: float(stream[0].get(k, 0.0)) for k in keys}
    if t >= stream[-1]["t"]:
        return {k: float(stream[-1].get(k, 0.0)) for k in keys}
    lo, hi = 0, len(stream) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if stream[mid]["t"] <= t:
            lo = mid
        else:
            hi = mid
    a, b = stream[lo], stream[hi]
    dt = b["t"] - a["t"]
    frac = (t - a["t"]) / dt if dt > 1e-6 else 0.0
    return {
        k: float(a.get(k, 0.0)) + (float(b.get(k, 0.0)) - float(a.get(k, 0.0))) * frac
        for k in keys
    }


def _detect_jumps(raw_accl: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Detect true airtime/jump events from 20Hz IMU bins where freefall G drops below 0.38G
    for at least 0.22 seconds, followed by a landing impact peak > 1.5G.
    """
    jumps: list[dict[str, Any]] = []
    if not raw_accl:
        return jumps
    in_air = False
    t_start = 0.0
    min_g = 99.0
    start_idx = 0

    for i, smp in enumerate(raw_accl):
        g = smp.get("g", 1.0)
        gmin = smp.get("g_min", g)
        if not in_air and (g < 0.42 or gmin < 0.32):
            in_air = True
            t_start = smp["t"]
            min_g = min(g, gmin)
            start_idx = i
        elif in_air:
            if g < 0.55 or gmin < 0.42:
                min_g = min(min_g, g, gmin)
            else:
                t_end = smp["t"]
                airtime = t_end - t_start
                if 0.22 <= airtime <= 4.0:
                    # Look ahead 0.5s for landing impact G
                    impact_g = max(
                        (raw_accl[j].get("g_max", raw_accl[j].get("g", 1.0))
                         for j in range(i, min(len(raw_accl), i + 12))),
                        default=1.0,
                    )
                    if impact_g >= 1.45:
                        jumps.append({
                            "t_start": round(t_start, 2),
                            "t_end": round(t_end, 2),
                            "t": round((t_start + t_end) * 0.5, 2),
                            "airtime_s": round(airtime, 2),
                            "min_g": round(min_g, 2),
                            "landing_g": round(impact_g, 2),
                        })
                in_air = False
    return jumps[:25]


def _detect_highlights(
    points: list[dict[str, Any]],
    jumps: list[dict[str, Any]],
) -> dict[str, Any]:
    """Automatically bookmark the most exciting telemetry moments & GPS glitch zones."""
    if not points:
        return {"events": [], "jumps": [], "glitch_zones": []}

    events: list[dict[str, Any]] = []

    top_spd = max(points, key=lambda p: p["speed_kmh"])
    if top_spd["speed_kmh"] > 5:
        events.append({
            "type": "top_speed",
            "t": top_spd["t"],
            "value": top_spd["speed_kmh"],
            "unit": "km/h",
        })

    max_g = max(points, key=lambda p: p["g_total"])
    if max_g["g_total"] > 1.3:
        events.append({
            "type": "max_g",
            "t": max_g["t"],
            "value": max_g["g_total"],
            "unit": "G",
        })

    steep = max(points, key=lambda p: abs(p["slope"]))
    if abs(steep["slope"]) > 6:
        events.append({
            "type": "steepest_slope",
            "t": steep["t"],
            "value": steep["slope"],
            "unit": "%",
        })

    max_lean = max(points, key=lambda p: abs(p["roll"]))
    if abs(max_lean["roll"]) > 10:
        events.append({
            "type": "max_lean",
            "t": max_lean["t"],
            "value": round(abs(max_lean["roll"]), 1),
            "unit": "°",
        })

    if jumps:
        best_jump = max(jumps, key=lambda j: j["airtime_s"])
        events.append({
            "type": "biggest_jump",
            "t": best_jump["t"],
            "value": best_jump["airtime_s"],
            "unit": "s",
            "landing_g": best_jump["landing_g"],
        })

    # Find contiguous repaired/corrupted GPS zones
    glitch_zones: list[dict[str, float]] = []
    in_g = False
    gs = 0.0
    for p in points:
        if p["repaired"] and not in_g:
            in_g = True
            gs = p["t"]
        elif not p["repaired"] and in_g:
            in_g = False
            glitch_zones.append({"t_start": round(gs, 2), "t_end": round(p["t"], 2)})
    if in_g:
        glitch_zones.append({"t_start": round(gs, 2), "t_end": round(points[-1]["t"], 2)})

    return {
        "events": events,
        "jumps": jumps,
        "glitch_zones": glitch_zones,
    }


def _suggest_preset(top_scene: str | None, stats: dict[str, Any]) -> str:
    if top_scene == "SNOW" or (stats.get("max_alt_m", 0) > 1500 and stats.get("alt_drop_m", 0) > 60):
        return "alpine_ski"
    if stats.get("max_speed_kmh", 0) > 95 and stats.get("alt_drop_m", 0) < 40:
        return "motorsport"
    if stats.get("max_speed_kmh", 0) > 15:
        return "cycling_mtb"
    return "minimal_glass"


def process_telemetry(
    raw: dict[str, Any],
    *,
    min_fix: int = 3,
    max_dop: float = 6.0,
    max_speed_kmh: float = 250.0,
    max_jump_m: float = 25.0,
    smooth_gps: int = 5,
    smooth_imu: int = 5,
    repair_outliers: bool = True,
) -> dict[str, Any]:
    raw_gps = raw.get("gps", [])
    raw_accl = raw.get("accl", [])
    raw_grav = raw.get("grav", [])
    raw_temp = raw.get("temp", [])
    raw_iso = raw.get("iso", [])
    raw_shutter = raw.get("shutter", [])
    raw_wind = raw.get("wind", [])
    raw_audio = raw.get("audio", [])
    raw_scene = raw.get("scene", [])

    n_gps = len(raw_gps)
    valid_mask = [True] * n_gps
    bad_fix_cnt = 0
    high_dop_cnt = 0
    speed_spike_cnt = 0
    jump_spike_cnt = 0
    alt_spike_cnt = 0

    max_speed_ms = max_speed_kmh / 3.6
    good_candidates = [
        p for p in raw_gps
        if p["fix"] >= min_fix and (p["dop"] <= max_dop or p["dop"] == 0)
        and -90 <= p["lat"] <= 90 and -180 <= p["lon"] <= 180
        and not (abs(p["lat"]) < 1e-5 and abs(p["lon"]) < 1e-5)
    ]
    if not good_candidates:
        good_candidates = [
            p for p in raw_gps
            if -90 <= p["lat"] <= 90 and -180 <= p["lon"] <= 180
            and not (abs(p["lat"]) < 1e-5 and abs(p["lon"]) < 1e-5)
        ]

    med_lat = sorted(p["lat"] for p in good_candidates)[len(good_candidates) // 2] if good_candidates else 0.0
    med_lon = sorted(p["lon"] for p in good_candidates)[len(good_candidates) // 2] if good_candidates else 0.0
    med_alt = sorted(p["alt"] for p in good_candidates)[len(good_candidates) // 2] if good_candidates else 0.0

    # Measure raw consecutive GPS teleport jumps (before DOP filtering) for accurate diagnostics
    raw_max_jump_m = 0.0
    raw_teleport_cnt = 0
    for i in range(1, n_gps):
        p0, p1 = raw_gps[i - 1], raw_gps[i]
        p0_valid = not (abs(p0["lat"]) < 1e-5 and abs(p0["lon"]) < 1e-5)
        p1_valid = not (abs(p1["lat"]) < 1e-5 and abs(p1["lon"]) < 1e-5)
        if p0_valid and p1_valid:
            d_raw = haversine_m(p0["lat"], p0["lon"], p1["lat"], p1["lon"])
            if d_raw > raw_max_jump_m:
                raw_max_jump_m = d_raw
            if d_raw > max_jump_m:
                raw_teleport_cnt += 1

    last_good_idx = -1
    for i, p in enumerate(raw_gps):
        is_ok = True
        if abs(p["lat"]) < 1e-5 and abs(p["lon"]) < 1e-5:
            is_ok = False
        if p["fix"] < min_fix:
            bad_fix_cnt += 1
            is_ok = False
        if p["dop"] > max_dop:
            high_dop_cnt += 1
            is_ok = False
        if p["speed2d"] > max_speed_ms or p["speed3d"] > max_speed_ms * 1.25:
            speed_spike_cnt += 1
            is_ok = False
        if good_candidates:
            if haversine_m(p["lat"], p["lon"], med_lat, med_lon) > 50_000:
                jump_spike_cnt += 1
                is_ok = False
            if abs(p["alt"] - med_alt) > 800:
                alt_spike_cnt += 1
                is_ok = False

        if is_ok and last_good_idx >= 0:
            prev = raw_gps[last_good_idx]
            dt = max(0.05, p["t"] - prev["t"])
            dist = haversine_m(prev["lat"], prev["lon"], p["lat"], p["lon"])
            allowed = max(max_jump_m, max_speed_ms * dt * 1.35)
            if dist > allowed:
                jump_spike_cnt += 1
                is_ok = False
            elif abs(p["alt"] - prev["alt"]) > max(35.0, 40.0 * dt):
                alt_spike_cnt += 1
                is_ok = False

        valid_mask[i] = is_ok
        if is_ok:
            last_good_idx = i

    valid_indices = [i for i, ok in enumerate(valid_mask) if ok]
    valid_count = len(valid_indices)

    cleaned_gps: list[dict[str, Any]] = []
    if n_gps > 0 and valid_count > 0:
        if repair_outliers:
            vi_pos = 0
            for i, p in enumerate(raw_gps):
                if valid_mask[i]:
                    cleaned_gps.append({**p, "repaired": False})
                else:
                    while vi_pos < valid_count and valid_indices[vi_pos] < i:
                        vi_pos += 1
                    if vi_pos == 0:
                        ref = raw_gps[valid_indices[0]]
                        cleaned_gps.append({
                            **p,
                            "lat": ref["lat"], "lon": ref["lon"], "alt": ref["alt"],
                            "speed2d": ref["speed2d"], "speed3d": ref["speed3d"],
                            "repaired": True,
                        })
                    elif vi_pos >= valid_count:
                        ref = raw_gps[valid_indices[-1]]
                        cleaned_gps.append({
                            **p,
                            "lat": ref["lat"], "lon": ref["lon"], "alt": ref["alt"],
                            "speed2d": ref["speed2d"], "speed3d": ref["speed3d"],
                            "repaired": True,
                        })
                    else:
                        a = raw_gps[valid_indices[vi_pos - 1]]
                        b = raw_gps[valid_indices[vi_pos]]
                        dt = b["t"] - a["t"]
                        f = (p["t"] - a["t"]) / dt if dt > 1e-6 else 0.0
                        cleaned_gps.append({
                            **p,
                            "lat": a["lat"] + (b["lat"] - a["lat"]) * f,
                            "lon": a["lon"] + (b["lon"] - a["lon"]) * f,
                            "alt": a["alt"] + (b["alt"] - a["alt"]) * f,
                            "speed2d": a["speed2d"] + (b["speed2d"] - a["speed2d"]) * f,
                            "speed3d": a["speed3d"] + (b["speed3d"] - a["speed3d"]) * f,
                            "repaired": True,
                        })
        else:
            cleaned_gps = [{**raw_gps[i], "repaired": False} for i in valid_indices]
    elif n_gps > 0:
        cleaned_gps = [{**p, "repaired": True} for p in raw_gps]

    m = len(cleaned_gps)
    if m > 0:
        sm_lat = _moving_average([p["lat"] for p in cleaned_gps], smooth_gps)
        sm_lon = _moving_average([p["lon"] for p in cleaned_gps], smooth_gps)
        sm_alt = _moving_average([p["alt"] for p in cleaned_gps], max(smooth_gps, 7))
        sm_s2 = _moving_average([p["speed2d"] for p in cleaned_gps], smooth_gps)
        sm_s3 = _moving_average([p["speed3d"] for p in cleaned_gps], smooth_gps)

        cum_dist = [0.0] * m
        headings = [0.0] * m
        vspeed = [0.0] * m
        slopes = [0.0] * m
        elev_gain = 0.0
        elev_loss = 0.0

        for i in range(1, m):
            d = haversine_m(sm_lat[i - 1], sm_lon[i - 1], sm_lat[i], sm_lon[i])
            if sm_s2[i] < 0.4:
                d = 0.0
            cum_dist[i] = cum_dist[i - 1] + d
            if d > 0.25:
                headings[i] = bearing_deg(sm_lat[i - 1], sm_lon[i - 1], sm_lat[i], sm_lon[i])
            else:
                headings[i] = headings[i - 1]

            dalt = sm_alt[i] - sm_alt[i - 1]
            if dalt > 0:
                elev_gain += dalt
            else:
                elev_loss += -dalt

        if m > 1:
            headings[0] = headings[1]
        headings = _circular_moving_average_deg(headings, max(3, smooth_gps))

        look = min(10, max(2, m // 10))
        for i in range(m):
            lo = max(0, i - look)
            hi = min(m - 1, i + look)
            dt = cleaned_gps[hi]["t"] - cleaned_gps[lo]["t"]
            dd = cum_dist[hi] - cum_dist[lo]
            da = sm_alt[hi] - sm_alt[lo]
            vspeed[i] = (da / dt) if dt > 0.2 else 0.0
            if dd > 4.0:
                slopes[i] = max(-80.0, min(80.0, (da / dd) * 100.0))
            else:
                slopes[i] = 0.0
        slopes = _moving_average(slopes, 7)
        vspeed = _moving_average(vspeed, 5)
    else:
        sm_lat = sm_lon = sm_alt = sm_s2 = sm_s3 = []
        cum_dist = headings = vspeed = slopes = []
        elev_gain = elev_loss = 0.0

    if raw_accl:
        ax_s = _moving_average([p["x"] for p in raw_accl], smooth_imu)
        ay_s = _moving_average([p["y"] for p in raw_accl], smooth_imu)
        az_s = _moving_average([p["z"] for p in raw_accl], smooth_imu)
        gt_s = _moving_average([p["g"] for p in raw_accl], smooth_imu)
        med_ax = sorted(ax_s)[len(ax_s) // 2]
        med_ay = sorted(ay_s)[len(ay_s) // 2]
        med_az = sorted(az_s)[len(az_s) // 2]
        smooth_accl = [
            {
                "t": raw_accl[i]["t"],
                "x": round(ax_s[i], 3),
                "y": round(ay_s[i], 3),
                "z": round(az_s[i], 3),
                "lat_g": round(ax_s[i] - med_ax, 3),
                "lon_g": round(ay_s[i] - med_ay, 3),
                "vert_g": round(az_s[i] - med_az, 3),
                "g": round(gt_s[i], 3),
            }
            for i in range(len(raw_accl))
        ]
    else:
        smooth_accl = []

    if raw_grav:
        rl_s = _moving_average([p["roll"] for p in raw_grav], smooth_imu)
        pt_s = _moving_average([p["pitch"] for p in raw_grav], smooth_imu)
        smooth_grav = [
            {"t": raw_grav[i]["t"], "roll": round(rl_s[i], 2), "pitch": round(pt_s[i], 2)}
            for i in range(len(raw_grav))
        ]
    else:
        smooth_grav = []

    duration_s = float(raw.get("duration_s", 0.0))
    points: list[dict[str, Any]] = []

    if m > 0:
        for i, gp in enumerate(cleaned_gps):
            t = gp["t"]
            ac = _interp_stream(smooth_accl, t, ["lat_g", "lon_g", "vert_g", "g"])
            gr = _interp_stream(smooth_grav, t, ["roll", "pitch"])
            tp = _interp_stream(raw_temp, t, ["c"])
            iso = _interp_stream(raw_iso, t, ["iso"])
            sh = _interp_stream(raw_shutter, t, ["s"])
            wd = _interp_stream(raw_wind, t, ["level"])
            au = _interp_stream(raw_audio, t, ["rms", "peak"])

            points.append({
                "t": round(t, 3),
                "utc": gp.get("utc"),
                "lat": round(sm_lat[i], 7),
                "lon": round(sm_lon[i], 7),
                "alt": round(sm_alt[i], 2),
                "speed2d": round(sm_s2[i], 3),
                "speed3d": round(sm_s3[i], 3),
                "speed_kmh": round(sm_s2[i] * 3.6, 2),
                "speed3d_kmh": round(sm_s3[i] * 3.6, 2),
                "dist": round(cum_dist[i], 2),
                "heading": round(headings[i], 1),
                "slope": round(slopes[i], 1),
                "vspeed": round(vspeed[i], 2),
                "dop": round(gp["dop"], 2),
                "fix": gp["fix"],
                "repaired": bool(gp["repaired"]),
                "g_total": round(ac["g"], 3),
                "g_lat": round(ac["lat_g"], 3),
                "g_lon": round(ac["lon_g"], 3),
                "g_vert": round(ac["vert_g"], 3),
                "roll": round(gr["roll"], 1),
                "pitch": round(gr["pitch"], 1),
                "temp_c": round(tp["c"], 1),
                "iso": int(round(iso["iso"])),
                "shutter": round(sh["s"], 6),
                "wind": round(wd["level"], 1),
                "audio_db": round(au["rms"], 1),
            })
    else:
        steps = max(1, int(duration_s * 10))
        for i in range(steps):
            t = i * 0.1
            ac = _interp_stream(smooth_accl, t, ["lat_g", "lon_g", "vert_g", "g"])
            gr = _interp_stream(smooth_grav, t, ["roll", "pitch"])
            tp = _interp_stream(raw_temp, t, ["c"])
            iso = _interp_stream(raw_iso, t, ["iso"])
            sh = _interp_stream(raw_shutter, t, ["s"])
            wd = _interp_stream(raw_wind, t, ["level"])
            au = _interp_stream(raw_audio, t, ["rms", "peak"]) if raw_audio else {"rms": -60.0}
            points.append({
                "t": round(t, 3), "utc": None,
                "lat": 0.0, "lon": 0.0, "alt": 0.0,
                "speed2d": 0.0, "speed3d": 0.0, "speed_kmh": 0.0, "speed3d_kmh": 0.0,
                "dist": 0.0, "heading": 0.0, "slope": 0.0, "vspeed": 0.0,
                "dop": 99.0, "fix": 0, "repaired": True,
                "g_total": round(ac["g"], 3), "g_lat": round(ac["lat_g"], 3),
                "g_lon": round(ac["lon_g"], 3), "g_vert": round(ac["vert_g"], 3),
                "roll": round(gr["roll"], 1), "pitch": round(gr["pitch"], 1),
                "temp_c": round(tp["c"], 1), "iso": int(round(iso["iso"])),
                "shutter": round(sh["s"], 6), "wind": round(wd["level"], 1), "audio_db": round(au["rms"], 1),
            })

    speeds = [p["speed_kmh"] for p in points]
    alts = [p["alt"] for p in points]
    gs = [p["g_total"] for p in points]
    dops = [p["dop"] for p in raw_gps] if raw_gps else []
    repaired_cnt = sum(1 for p in points if p["repaired"])
    health_pct = round((valid_count / n_gps) * 100.0, 1) if n_gps else 0.0

    health_status = "excellent"
    if n_gps == 0 or valid_count == 0:
        health_status = "none"
    elif health_pct < 65 or jump_spike_cnt > 10:
        health_status = "corrupted_repaired"
    elif health_pct < 92 or high_dop_cnt > 0 or bad_fix_cnt > 0:
        health_status = "minor_glitches"

    top_scene = None
    if raw_scene:
        counts: dict[str, int] = {}
        for sc in raw_scene:
            counts[sc["label"]] = counts.get(sc["label"], 0) + 1
        top_scene = max(counts, key=counts.get)

    bounds = None
    if m > 0:
        bounds = {
            "min_lat": min(sm_lat), "max_lat": max(sm_lat),
            "min_lon": min(sm_lon), "max_lon": max(sm_lon),
        }

    # Include compact raw track (lat/lon/alt/repaired) for GPS Repair Visual Diff
    raw_track = [
        {
            "t": round(raw_gps[i]["t"], 2),
            "lat": round(raw_gps[i]["lat"], 6),
            "lon": round(raw_gps[i]["lon"], 6),
            "alt": round(raw_gps[i]["alt"], 1),
            "ok": bool(valid_mask[i]),
        }
        for i in range(0, n_gps, max(1, n_gps // 400))
    ] if n_gps > 0 else []

    jumps = _detect_jumps(raw_accl)
    highlights = _detect_highlights(points, jumps)

    stats = {
        "max_speed_kmh": round(max(speeds), 1) if speeds else 0.0,
        "avg_speed_kmh": round(sum(speeds) / len(speeds), 1) if speeds else 0.0,
        "max_alt_m": round(max(alts), 1) if alts else 0.0,
        "min_alt_m": round(min(alts), 1) if alts else 0.0,
        "alt_drop_m": round(elev_loss, 1),
        "alt_gain_m": round(elev_gain, 1),
        "total_dist_m": round(cum_dist[-1], 1) if cum_dist else 0.0,
        "max_g": round(max(gs), 2) if gs else 0.0,
        "max_slope_pct": round(max((abs(p["slope"]) for p in points), default=0.0), 1),
        "max_roll_deg": round(max((abs(p["roll"]) for p in points), default=0.0), 1),
        "avg_temp_c": round(sum(p["temp_c"] for p in points) / len(points), 1) if points else 0.0,
        "jump_count": len(jumps),
        "max_airtime_s": round(max((j["airtime_s"] for j in jumps), default=0.0), 2),
        "start_utc": next((p["utc"] for p in points if p.get("utc")), None),
    }

    # High-rate (60 Hz) Quik-grade Horizon Lock track:
    # Unwrapped 360-deg optical roll + crisp low-lag micro-denoise (sigma=0.65, preserves fast bump lock!) + steady ±2.2s zoom envelope
    horizon = None
    if raw_grav:
        n_g = len(raw_grav)
        g_t = [round(p["t"], 4) for p in raw_grav]
        # Unwrap continuous 360-degree angle across ±180 seam before filtering
        g_r = [float(raw_grav[0]["roll"])]
        for i in range(1, n_g):
            v = float(raw_grav[i]["roll"])
            prev = g_r[-1]
            diff = ((v - prev + 180.0) % 360.0) - 180.0
            g_r.append(prev + diff)

        rad = 2
        sigma = 0.65
        kern = [math.exp(-0.5 * (k / sigma) ** 2) for k in range(-rad, rad + 1)]
        ksum = sum(kern)
        kern = [w / ksum for w in kern]
        sm_r = []
        for i in range(n_g):
            acc = 0.0
            for k in range(-rad, rad + 1):
                idx = 0 if i + k < 0 else (n_g - 1 if i + k >= n_g else i + k)
                acc += g_r[idx] * kern[k + rad]
            sm_r.append(round(acc, 3))
        win = max(24, min(150, int(round(n_g / max(1.0, duration_s) * 2.2))))
        abs_r = [min(45.0, abs(((v + 180.0) % 360.0) - 180.0)) for v in sm_r]
        env_raw = [max(abs_r[max(0, i - win):min(n_g, i + win + 1)]) for i in range(n_g)]
        env_sm = _moving_average(env_raw, max(25, win))
        zoom_r = [round(max(abs_r[i], env_sm[i]), 2) for i in range(n_g)]
        horizon = {"t": g_t, "roll": sm_r, "zoom_roll": zoom_r}

    return {
        "camera_model": raw.get("camera_model", "GoPro"),
        "gps_source": raw.get("gps_source", "NONE"),
        "streams_found": raw.get("streams_found", []),
        "duration_s": duration_s,
        "mp4_meta": raw.get("mp4_meta", {}),
        "top_scene": top_scene,
        "suggested_preset": _suggest_preset(top_scene, stats),
        "filters": {
            "min_fix": min_fix,
            "max_dop": max_dop,
            "max_speed_kmh": max_speed_kmh,
            "max_jump_m": max_jump_m,
            "smooth_gps": smooth_gps,
            "smooth_imu": smooth_imu,
            "repair_outliers": repair_outliers,
        },
        "diagnostics": {
            "raw_gps_points": n_gps,
            "valid_gps_points": valid_count,
            "repaired_points": repaired_cnt,
            "health_pct": health_pct,
            "status": health_status,
            "bad_fix_count": bad_fix_cnt,
            "high_dop_count": high_dop_cnt,
            "speed_spike_count": speed_spike_cnt,
            "jump_spike_count": max(jump_spike_cnt, raw_teleport_cnt),
            "raw_max_jump_m": round(raw_max_jump_m, 1),
            "alt_spike_count": alt_spike_cnt,
            "dop_min": round(min(dops), 2) if dops else None,
            "dop_max": round(max(dops), 2) if dops else None,
        },
        "stats": stats,
        "highlights": highlights,
        "bounds": bounds,
        "raw_track": raw_track,
        "horizon": horizon,
        "points": points,
    }


def export_telemetry_data(processed: dict[str, Any], fmt: str, title: str = "GoTelem Track") -> tuple[bytes, str, str]:
    fmt = fmt.lower().strip()
    pts = processed.get("points", [])

    if fmt == "json":
        return json.dumps(processed, indent=2).encode("utf-8"), "application/json", "json"

    if fmt == "csv":
        buf = io.StringIO()
        fields = [
            "t", "utc", "lat", "lon", "alt", "speed_kmh", "speed3d_kmh",
            "dist", "heading", "slope", "vspeed", "g_total", "g_lat", "g_lon",
            "roll", "pitch", "temp_c", "iso", "shutter", "dop", "fix", "repaired",
        ]
        writer = csv.DictWriter(buf, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        for p in pts:
            writer.writerow(p)
        return buf.getvalue().encode("utf-8"), "text/csv; charset=utf-8", "csv"

    if fmt == "gpx":
        lines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<gpx version="1.1" creator="GoTelem Open Source" '
            'xmlns="http://www.topografix.com/GPX/1/1" '
            'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">',
            f"  <metadata><name>{xml_escape(title)}</name></metadata>",
            f"  <trk><name>{xml_escape(title)}</name><trkseg>",
        ]
        for p in pts:
            if p["lat"] == 0.0 and p["lon"] == 0.0:
                continue
            lines.append(f'    <trkpt lat="{p["lat"]:.7f}" lon="{p["lon"]:.7f}">')
            lines.append(f'      <ele>{p["alt"]:.2f}</ele>')
            if p.get("utc"):
                lines.append(f'      <time>{xml_escape(p["utc"])}</time>')
            lines.append(
                f'      <extensions><gpxtpx:TrackPointExtension>'
                f'<gpxtpx:speed>{p["speed2d"]:.3f}</gpxtpx:speed>'
                f'<gpxtpx:course>{p["heading"]:.1f}</gpxtpx:course>'
                f'<gpxtpx:atemp>{p["temp_c"]:.1f}</gpxtpx:atemp>'
                f'</gpxtpx:TrackPointExtension></extensions>'
            )
            lines.append("    </trkpt>")
        lines.append("  </trkseg></trk></gpx>")
        return "\n".join(lines).encode("utf-8"), "application/gpx+xml", "gpx"

    if fmt == "geojson":
        coords = [[p["lon"], p["lat"], p["alt"]] for p in pts if not (p["lat"] == 0 and p["lon"] == 0)]
        features: list[dict[str, Any]] = []
        if len(coords) >= 2:
            features.append({
                "type": "Feature",
                "properties": {
                    "name": title,
                    "camera": processed.get("camera_model"),
                    "stats": processed.get("stats"),
                },
                "geometry": {"type": "LineString", "coordinates": coords},
            })
        features.extend(
            {
                "type": "Feature",
                "properties": {
                    "t": p["t"], "speed_kmh": p["speed_kmh"],
                    "alt": p["alt"], "slope": p["slope"],
                    "g_total": p["g_total"], "dop": p["dop"],
                },
                "geometry": {"type": "Point", "coordinates": [p["lon"], p["lat"], p["alt"]]},
            }
            for p in pts[::5]
            if not (p["lat"] == 0 and p["lon"] == 0)
        )
        fc = {
            "type": "FeatureCollection",
            "features": features,
        }
        return json.dumps(fc, indent=2).encode("utf-8"), "application/geo+json", "geojson"

    if fmt == "kml":
        coord_str = "\n".join(
            f"{p['lon']:.7f},{p['lat']:.7f},{p['alt']:.2f}"
            for p in pts if not (p["lat"] == 0 and p["lon"] == 0)
        )
        kml = f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>{xml_escape(title)}</name>
    <Style id="trackStyle">
      <LineStyle><color>ff00c8ff</color><width>4</width></LineStyle>
    </Style>
    <Placemark>
      <name>{xml_escape(title)}</name>
      <styleUrl>#trackStyle</styleUrl>
      <LineString>
        <tessellate>1</tessellate>
        <altitudeMode>absolute</altitudeMode>
        <coordinates>
{coord_str}
        </coordinates>
      </LineString>
    </Placemark>
  </Document>
</kml>"""
        return kml.encode("utf-8"), "application/vnd.google-earth.kml+xml", "kml"

    if fmt == "mgjson":
        mg = {
            "version": "MGJSON2.0.0",
            "creator": "GoTelem Open Source",
            "dynamicSamplesPresentB": True,
            "dataOutline": [
                {
                    "objectType": "dataDynamic",
                    "displayName": "Speed (km/h)",
                    "sampleSetID": "speed_kmh",
                    "dataType": {"type": "numberString", "numberStringProperties": {"pattern": {"digitsInteger": 3, "digitsDecimal": 1}}},
                    "samples": [{"time": p["t"], "value": p["speed_kmh"]} for p in pts],
                },
                {
                    "objectType": "dataDynamic",
                    "displayName": "Altitude (m)",
                    "sampleSetID": "altitude_m",
                    "dataType": {"type": "numberString", "numberStringProperties": {"pattern": {"digitsInteger": 4, "digitsDecimal": 1}}},
                    "samples": [{"time": p["t"], "value": p["alt"]} for p in pts],
                },
                {
                    "objectType": "dataDynamic",
                    "displayName": "G-Force (G)",
                    "sampleSetID": "g_total",
                    "dataType": {"type": "numberString", "numberStringProperties": {"pattern": {"digitsInteger": 2, "digitsDecimal": 2}}},
                    "samples": [{"time": p["t"], "value": p["g_total"]} for p in pts],
                },
                {
                    "objectType": "dataDynamic",
                    "displayName": "Slope (%)",
                    "sampleSetID": "slope_pct",
                    "dataType": {"type": "numberString", "numberStringProperties": {"pattern": {"digitsInteger": 2, "digitsDecimal": 1}}},
                    "samples": [{"time": p["t"], "value": p["slope"]} for p in pts],
                },
            ],
        }
        return json.dumps(mg, indent=2).encode("utf-8"), "application/json", "mgjson"

    raise ValueError(f"Unsupported export format: {fmt}")
