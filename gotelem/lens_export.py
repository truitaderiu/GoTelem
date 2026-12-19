"""
GoPro 8:7 Digital Lens LUT Generator for FFmpeg GPU Export.

Generates exact 16-bit PGM (P5) remap LUT files (`xmap.pgm`, `ymap.pgm`) matching
GoTelem's WebGL2 preview shader pixel-for-pixel for:
- Wide (native 1:1 fisheye crop + zoom/pan/tilt)
- SuperView (4:3 -> 16:9 GoPro Quik-calibrated hyperbolic dynamic stretch)
- HyperView (full 8:7 -> 16:9 GoPro Quik-calibrated 2D warp mesh, 0.62 px RMSE vs real Quik)
- Linear (Hero 11/12/13 equidistant fisheye -> rectilinear pinhole undistortion)
- Static Roll offset / Horizon Lock baseline
"""

from __future__ import annotations

import hashlib
import math
import os
import threading
from pathlib import Path
from typing import Any

import numpy as np


def _write_pgm16(path: Path, arr_u16: np.ndarray) -> None:
    h, w = arr_u16.shape
    header = f"P5\n{w} {h}\n65535\n".encode("ascii")
    # PGM P5 16-bit is big-endian unsigned short (>u2); write atomically to avoid partial reads
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(header)
            f.write(arr_u16.astype(">u2", copy=False).tobytes())
        tmp.replace(path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def compute_auto_zoom_for_roll(src_ar: float, dst_ar: float, roll_rad: float) -> float:
    r = abs(roll_rad)
    if r < 0.002:
        return 1.0
    c = abs(math.cos(r))
    s = abs(math.sin(r))
    rot_w = dst_ar * c + 1.0 * s
    rot_h = dst_ar * s + 1.0 * c
    scale_x = rot_w / max(0.1, dst_ar if dst_ar >= src_ar else src_ar)
    scale_y = rot_h / (dst_ar / max(0.1, src_ar) if dst_ar >= src_ar else 1.0)
    crop_x = rot_w / max(0.1, dst_ar)
    crop_y = rot_h / 1.0
    return max(1.0, min(2.2, max(scale_x, scale_y, min(crop_x, crop_y))))


def build_horizon_rotate_expr(roll_keyframes: list[tuple[float, float]]) -> str:
    """
    Build a compact piecewise-linear FFmpeg `rotate` angle expression (in radians, CW positive)
    from [(t_rel_s, roll_deg), ...] keyframes so Linear + Horizon Lock levels dynamically per frame.
    """
    if not roll_keyframes:
        return "0"
    if len(roll_keyframes) == 1:
        return f"{math.radians(roll_keyframes[0][1]):.5f}"
    # Build nested if(lt(t, t1), lerp, ...) from back to front
    expr = f"{math.radians(roll_keyframes[-1][1]):.5f}"
    for i in range(len(roll_keyframes) - 2, -1, -1):
        t0, r0 = roll_keyframes[i]
        t1, r1 = roll_keyframes[i + 1]
        dt = max(1e-4, t1 - t0)
        rad0 = math.radians(r0)
        rad1 = math.radians(r1)
        slope = (rad1 - rad0) / dt
        seg = f"({rad0:.5f}+{slope:.5f}*(t-{t0:.3f}))"
        expr = f"if(lt(t,{t1:.3f}),{seg},{expr})"
    if roll_keyframes[0][0] > 0.001:
        expr = f"if(lt(t,{roll_keyframes[0][0]:.3f}),{math.radians(roll_keyframes[0][1]):.5f},{expr})"
    return expr


def generate_lens_lut_pair(
    cache_dir: Path,
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
    lens_cfg: dict[str, Any],
) -> tuple[Path, Path]:
    """
    Generate (or return cached) 16-bit PGM xmap & ymap for FFmpeg `remap` filter.
    Uses vectorized NumPy so a 1920x1080 LUT pair computes in ~90 ms!
    """
    lens = str(lens_cfg.get("lens", "wide"))
    zoom = max(1.0, float(lens_cfg.get("zoom", 1.0)))
    pan_x = float(lens_cfg.get("panX", 0.0))
    pan_y = -float(lens_cfg.get("panY", 0.0))
    stretch_alpha = float(lens_cfg.get("stretchAlpha", 0.85))
    fisheye_k = float(lens_cfg.get("fisheyeK", 1.0))
    roll_deg = float(lens_cfg.get("rollOffsetDeg", 0.0))
    roll_rad = math.radians(roll_deg)

    src_ar = src_w / max(1.0, float(src_h))
    dst_ar = out_w / max(1.0, float(out_h))

    if "autoZoomOverride" in lens_cfg and lens_cfg["autoZoomOverride"] is not None:
        extra_zoom = max(1.0, float(lens_cfg["autoZoomOverride"]))
    elif lens_cfg.get("autoZoom", True) and abs(roll_deg) > 0.05:
        extra_zoom = compute_auto_zoom_for_roll(src_ar, dst_ar, abs(roll_rad))
    else:
        extra_zoom = 1.0

    # When rendering a padded intermediate canvas for dynamic FFmpeg `rotate` (ow=target_w, oh=target_h),
    # divide focal zoom by lut_pad_scale so pixel angular density matches the unpadded output exactly.
    lut_pad_scale = max(1.0, float(lens_cfg.get("lutPadScale", 1.0)))
    eff_zoom = max(0.15, (zoom * extra_zoom) / lut_pad_scale)

    sig_str = f"v5_{src_w}x{src_h}_{out_w}x{out_h}_{lens}_{eff_zoom:.4f}_{pan_x:.3f}_{pan_y:.3f}_{stretch_alpha:.3f}_{fisheye_k:.3f}_{roll_deg:.2f}"
    key = hashlib.sha1(sig_str.encode()).hexdigest()[:14]
    lut_dir = cache_dir / "luts"
    lut_dir.mkdir(parents=True, exist_ok=True)
    x_path = lut_dir / f"xmap_{key}.pgm"
    y_path = lut_dir / f"ymap_{key}.pgm"
    if x_path.exists() and y_path.exists():
        return x_path, y_path

    # Normalized destination pixel-center coordinates NDC [-1, 1], with +1 = top, -1 = bottom (matches WebGL2 gl_FragCoord)
    xs = np.linspace(-1.0 + 1.0 / out_w, 1.0 - 1.0 / out_w, out_w, dtype=np.float32)
    ys = np.linspace(1.0 - 1.0 / out_h, -1.0 + 1.0 / out_h, out_h, dtype=np.float32)
    px, py = np.meshgrid(xs, ys)

    zoom = eff_zoom

    if lens in ("superview", "hyperview"):
        a = max(0.0, min(1.0, stretch_alpha))
        qx, qy = px, py
        if abs(roll_rad) > 1e-4:
            ix = qx * dst_ar
            iy = qy
            c_r, s_r = math.cos(roll_rad), math.sin(roll_rad)
            qx = (c_r * ix - s_r * iy) / dst_ar
            qy = s_r * ix + c_r * iy

        if dst_ar >= src_ar:
            v_scale = min(1.0, src_ar / (4.0 / 3.0)) if lens == "superview" else 1.0
            eff_src_ar = src_ar / max(0.01, v_scale)
            aspect_excess = max(0.0, (dst_ar / eff_src_ar) - 1.0)
            aspect_gain = min(1.15, max(0.0, aspect_excess / 0.555556))
            w_h = min(0.96, max(0.0, a * aspect_gain))
            s2d = min(1.15, max(0.0, w_h / 0.85))
            qx2 = qx * qx
            qy2 = qy * qy
            if w_h < 1e-4:
                base_x = qx
            else:
                inv_asinh_k = 1.0 / math.asinh(3.15)
                base_x = (1.0 - w_h) * qx + w_h * np.arcsinh(3.15 * qx) * inv_asinh_k
            us = base_x * (1.0 - (0.0238 * s2d) * qy2)
            y_mod = 1.0 + s2d * (0.0231 * (1.0 - qy2) - 0.0718 * qx2 + 0.0241 * qx2 * qx2)
            vs = qy * v_scale * y_mod
            max_px = max(0.0, 1.0 - 1.0 / zoom)
            max_py = max(0.0, 1.0 - v_scale / zoom)
            sx = us / zoom + pan_x * max_px
            sy = vs / zoom + pan_y * max_py
        else:
            ratio = dst_ar / src_ar
            pack = ratio + (1.0 - ratio) * (0.50 if lens == "hyperview" else 0.32)
            ideal_c = min(0.36, max(0.0, 1.0 - (ratio / max(0.01, pack))))
            c_v = ideal_c * a
            us = ((1.0 - c_v) * qx + c_v * (qx * qx * qx)) * pack
            max_px = max(0.0, 1.0 - pack / zoom)
            max_py = max(0.0, 1.0 - 1.0 / zoom)
            sx = us / zoom + pan_x * max_px
            sy = qy / zoom + pan_y * max_py

    elif lens in ("linear", "linear_horizon"):
        f_out = 0.94 * zoom
        denom = f_out * max(1.0, dst_ar * 0.62)
        rx = (px * dst_ar) / denom
        ry = py / denom
        rz = np.ones_like(rx)
        norm = np.sqrt(rx * rx + ry * ry + rz * rz)
        rx /= norm
        ry /= norm
        rz /= norm

        if abs(roll_rad) > 1e-4:
            c, s = math.cos(roll_rad), math.sin(roll_rad)
            rx, ry = c * rx - s * ry, s * rx + c * ry

        rho = np.sqrt(rx * rx + ry * ry)
        theta = np.arccos(np.clip(rz, -1.0, 1.0))
        k = max(0.0, min(1.4, fisheye_k))
        t2 = theta * theta
        lin_r = np.tan(np.minimum(theta, 1.35))
        fish_r = theta * (1.0 - 0.032 * t2 + 0.004 * t2 * t2)
        theta_d = lin_r * (1.0 - k) + fish_r * k
        scale = np.where(rho > 1e-5, theta_d / np.maximum(rho, 1e-5), 1.0)
        f_in = 0.935
        sx = (rx * scale * f_in) / src_ar + pan_x * 0.42
        sy = (ry * scale * f_in) + pan_y * 0.42

    else:
        # Wide (native fisheye slice + zoom + pan/tilt + optional roll)
        qx, qy = px, py
        if abs(roll_rad) > 1e-4:
            ix = qx * dst_ar
            iy = qy
            c, s = math.cos(roll_rad), math.sin(roll_rad)
            qx = (c * ix - s * iy) / dst_ar
            qy = s * ix + c * iy

        if dst_ar >= src_ar:
            v_frac = src_ar / dst_ar
            max_py = max(0.0, 1.0 - v_frac / zoom)
            max_px = max(0.0, 1.0 - 1.0 / zoom)
            sx = qx / zoom + pan_x * max_px
            sy = qy * (v_frac / zoom) + pan_y * max_py
        else:
            h_frac = dst_ar / src_ar
            max_px = max(0.0, 1.0 - h_frac / zoom)
            max_py = max(0.0, 1.0 - 1.0 / zoom)
            sx = qx * (h_frac / zoom) + pan_x * max_px
            sy = qy / zoom + pan_y * max_py

    # Convert normalized source NDC -> nearest integer pixel coordinates [0..src_w-1, 0..src_h-1]
    # Mark out-of-bounds pixels as 65535 so FFmpeg `remap` fills them cleanly with black instead of smearing edges.
    oob = (sx < -1.0) | (sx > 1.0) | (sy < -1.0) | (sy > 1.0)
    u_px = np.rint(np.clip((sx * 0.5 + 0.5) * (src_w - 1), 0, src_w - 1)).astype(np.uint16)
    v_px = np.rint(np.clip((0.5 - sy * 0.5) * (src_h - 1), 0, src_h - 1)).astype(np.uint16)
    if src_w < 65535 and src_h < 65535:
        u_px[oob] = 65535
        v_px[oob] = 65535

    _write_pgm16(x_path, u_px)
    _write_pgm16(y_path, v_px)
    return x_path, y_path
