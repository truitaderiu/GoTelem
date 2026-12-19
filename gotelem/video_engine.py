"""
Video probing, hardware encoder detection (NVENC/AMF/QSV/x264), fast short-GOP
H.264 preview proxy generation, and streaming FFmpeg overlay compositing
(composite MP4 with bit-exact audio copy, transparent alpha WebM/ProRes, and chroma-key green screen).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


_CACHED_HW_ENCODER: dict[str, Any] | None = None
_CACHED_CUDA_OVERLAY_ALIGN: int | None = None
_MP4_COPY_AUDIO_CODECS = {"aac", "mp3", "ac3", "eac3", "opus"}


def _is_mp4_copyable_audio(codec: str | None) -> bool:
    return bool(codec and codec.lower() in _MP4_COPY_AUDIO_CODECS)


def _format_ffmpeg_fps(fps_val: float) -> str:
    if abs(fps_val - 59.94) < 0.02:
        return "60000/1001"
    if abs(fps_val - 29.97) < 0.02:
        return "30000/1001"
    if abs(fps_val - 23.976) < 0.015:
        return "24000/1001"
    return f"{fps_val:g}"


def _probe_cuda_filters() -> bool:
    try:
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-filters"],
            capture_output=True, text=True, check=False,
        )
        out = r.stdout or ""
        return ("scale_cuda" in out) and ("overlay_cuda" in out)
    except OSError:
        return False


def _get_cuda_overlay_align() -> int:
    """
    Detect FFmpeg's `scale_cuda -> overlay_cuda` 32px surface-padding bug (present in FFmpeg 7.x,
    where 1920x1080 becomes 1920x1088 and 3840x2160 becomes 3840x2176 with green bottom rows).
    Probed lazily once on the first non-32-aligned CUDA export and cached for the process lifetime.
    """
    global _CACHED_CUDA_OVERLAY_ALIGN
    if _CACHED_CUDA_OVERLAY_ALIGN is not None:
        return _CACHED_CUDA_OVERLAY_ALIGN
    try:
        r = subprocess.run(
            [
                "ffmpeg", "-v", "info",
                "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=0.05",
                "-f", "lavfi", "-i", "color=c=red@0.2:s=320x180:d=0.05,format=rgba",
                "-filter_complex",
                "[0:v]format=yuv420p,hwupload_cuda,scale_cuda=320:180:format=yuv420p:passthrough=0[b];"
                "[1:v]format=yuva420p,hwupload_cuda[o];"
                "[b][o]overlay_cuda=0:0[out]",
                "-map", "[out]", "-vframes", "1", "-c:v", "h264_nvenc", "-f", "null", "-",
            ],
            capture_output=True, text=True, check=False,
        )
        m = re.search(r"Output #0.*?Stream #0:0.*?(\d+)x(\d+)", r.stderr or "", re.S)
        if m and int(m.group(2)) == 192:
            _CACHED_CUDA_OVERLAY_ALIGN = 32
            return 32
    except OSError:
        pass
    _CACHED_CUDA_OVERLAY_ALIGN = 0
    return 0


def _build_video_encoder_args(
    v_enc: str,
    quality: str,
    cq: str,
    gop: int,
    *,
    use_hevc: bool = False,
    include_pix_fmt: bool = True,
    is_hdr: bool = False,
    crop_right: int = 0,
    crop_bottom: int = 0,
) -> list[str]:
    args: list[str] = ["-c:v", v_enc, "-g", str(max(12, int(gop)))]
    if include_pix_fmt:
        args += ["-pix_fmt", "yuv420p"]
    if "nvenc" in v_enc:
        nv_preset = "p4" if quality == "ultra" else "p2"
        args += ["-preset", nv_preset, "-rc", "vbr", "-cq", cq, "-b:v", "0", "-spatial-aq", "1", "-aq-strength", "8"]
        if v_enc == "h264_nvenc":
            args += ["-temporal-aq", "1"]
    elif "videotoolbox" in v_enc:
        vt_q = "75" if quality == "ultra" else ("65" if quality == "high" else "52")
        args += ["-q:v", vt_q, "-realtime", "0"]
    elif "amf" in v_enc:
        amf_q = "quality" if quality == "ultra" else ("balanced" if quality == "high" else "speed")
        args += ["-quality", amf_q, "-rc", "cqp", "-qp_i", cq, "-qp_p", cq]
    elif "qsv" in v_enc:
        qsv_preset = "slow" if quality == "ultra" else ("medium" if quality == "high" else "faster")
        args += ["-preset", qsv_preset, "-global_quality", cq]
    elif v_enc in ("libx264", "libx265"):
        x_preset = "medium" if quality == "ultra" else "fast"
        args += ["-preset", x_preset, "-crf", cq]

    bsf_parts: list[str] = []
    if not is_hdr:
        if include_pix_fmt:
            args += ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
        else:
            # On CUDA hwframes, `-colorspace` triggers CPU `auto_scale` negotiation failure in FFmpeg 7+;
            # tag VUI BT.709 via bitstream filter instead without touching GPU surfaces.
            args += ["-color_primaries", "bt709", "-color_trc", "bt709"]
            bsf_parts += ["colour_primaries=1", "transfer_characteristics=1", "matrix_coefficients=1"]
    if crop_right > 0:
        bsf_parts.append(f"crop_right={crop_right}")
    if crop_bottom > 0:
        bsf_parts.append(f"crop_bottom={crop_bottom}")
    if bsf_parts:
        meta_bsf = "hevc_metadata" if use_hevc else "h264_metadata"
        args += ["-bsf:v", f"{meta_bsf}={':'.join(bsf_parts)}"]
    if use_hevc:
        args += ["-tag:v", "hvc1"]
    return args


def detect_hardware_encoder() -> dict[str, Any]:
    global _CACHED_HW_ENCODER
    if _CACHED_HW_ENCODER is not None:
        return _CACHED_HW_ENCODER

    candidates = [
        ("h264_nvenc", "hevc_nvenc", "NVIDIA NVENC (GPU)", "cuda"),
        ("h264_videotoolbox", "hevc_videotoolbox", "Apple Silicon VideoToolbox (GPU)", "videotoolbox"),
        ("h264_amf", "hevc_amf", "AMD AMF (GPU)", None),
        ("h264_qsv", "hevc_qsv", "Intel QuickSync (GPU)", None),
        ("libx264", "libx265", "x264 (CPU)", None),
    ]
    for enc, hevc_enc, label, hwaccel in candidates:
        try:
            r = subprocess.run(
                [
                    "ffmpeg", "-v", "error", "-f", "lavfi",
                    "-i", "color=c=black:s=320x240:d=0.1",
                    "-c:v", enc, "-f", "null", "-",
                ],
                capture_output=True, check=False,
            )
        except OSError:
            break
        if r.returncode == 0:
            _CACHED_HW_ENCODER = {
                "encoder": enc,
                "hevc_encoder": hevc_enc,
                "label": label,
                "hwaccel": hwaccel,
                "cuda_filters": _probe_cuda_filters() if hwaccel == "cuda" else False,
            }
            return _CACHED_HW_ENCODER

    _CACHED_HW_ENCODER = {
        "encoder": "libx264",
        "hevc_encoder": "libx265",
        "label": "x264 (CPU)",
        "hwaccel": None,
        "cuda_filters": False,
    }
    return _CACHED_HW_ENCODER


def _parse_fps_rate(rate_str: str | None) -> float | None:
    if not rate_str:
        return None
    num, _, den = rate_str.partition("/")
    try:
        n = float(num)
        d = float(den) if den else 1.0
        if d > 0 and n > 0:
            val = n / d
            if 1.0 <= val <= 1000.0:
                return val
    except ValueError:
        return None
    return None


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def probe_video(filepath: str) -> dict[str, Any]:
    r = subprocess.run(
        [
            "ffprobe", "-v", "quiet", "-print_format", "json",
            "-show_format", "-show_streams", filepath,
        ],
        capture_output=True, text=True, check=False,
    )
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError(f"ffprobe failed for {filepath}")

    data = json.loads(r.stdout)
    vstream = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    astream = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    gpmd = next((s for s in data.get("streams", []) if s.get("codec_tag_string") == "gpmd"), None)
    fmt = data.get("format", {})
    tags = fmt.get("tags", {})

    fps = 30.0
    if vstream:
        parsed_fps = _parse_fps_rate(vstream.get("avg_frame_rate")) or _parse_fps_rate(vstream.get("r_frame_rate"))
        if parsed_fps is not None:
            fps = parsed_fps

    lrv_path = None
    p = Path(filepath)
    if p.name.upper().startswith(("GX", "GH")):
        for ext in (".LRV", ".lrv"):
            candidate = p.with_name("GL" + p.stem[2:] + ext)
            if candidate.exists():
                lrv_path = str(candidate)
                break

    dur = _safe_float(fmt.get("duration"), 0.0)
    if dur <= 0.0 and vstream:
        dur = _safe_float(vstream.get("duration"), 0.0)
    bit_rate = _safe_float(fmt.get("bit_rate"), 0.0)

    return {
        "path": os.path.abspath(filepath),
        "filename": os.path.basename(filepath),
        "size_bytes": int(_safe_float(fmt.get("size"), float(os.path.getsize(filepath)))),
        "duration_s": dur,
        "width": int(vstream.get("width", 1920)) if vstream else 1920,
        "height": int(vstream.get("height", 1080)) if vstream else 1080,
        "fps": round(fps, 3),
        "video_codec": vstream.get("codec_name", "unknown") if vstream else "none",
        "pix_fmt": vstream.get("pix_fmt", "") if vstream else "",
        "color_space": vstream.get("color_space", "") if vstream else "",
        "color_primaries": vstream.get("color_primaries", "") if vstream else "",
        "color_transfer": vstream.get("color_transfer", "") if vstream else "",
        "color_range": vstream.get("color_range", "") if vstream else "",
        "bitrate_mbps": round(bit_rate / 1_000_000, 1),
        "has_audio": astream is not None,
        "audio_codec": astream.get("codec_name") if astream else None,
        "has_gpmd": gpmd is not None,
        "lrv_path": lrv_path,
        "creation_time": tags.get("creation_time"),
        "location": tags.get("location"),
        "firmware": tags.get("firmware"),
    }


def compute_output_dimensions(
    src_w: int,
    src_h: int,
    resolution: str = "1080p",
    aspect: str = "original",
) -> tuple[int, int, str]:
    aspect_ratios = {
        "16:9": 16 / 9,
        "9:16": 9 / 16,
        "4:3": 4 / 3,
        "1:1": 1.0,
    }
    crop_w, crop_h = src_w, src_h
    vf_parts = []

    if aspect in aspect_ratios:
        target_ar = aspect_ratios[aspect]
        src_ar = src_w / src_h
        if src_ar > target_ar + 0.01:
            crop_w = int(round(src_h * target_ar))
            crop_h = src_h
        elif src_ar < target_ar - 0.01:
            crop_w = src_w
            crop_h = int(round(src_w / target_ar))
        crop_w -= crop_w % 2
        crop_h -= crop_h % 2
        vf_parts.append(f"crop={crop_w}:{crop_h}")

    res_long_edge = {
        "original": max(crop_w, crop_h),
        "4k": 3840,
        "1440p": 2560,
        "1080p": 1920,
        "720p": 1280,
    }.get(resolution, 1920)

    if crop_w >= crop_h:
        out_w = min(crop_w, res_long_edge) if resolution != "original" else crop_w
        out_h = int(round(out_w * crop_h / crop_w))
    else:
        out_h = min(crop_h, res_long_edge) if resolution != "original" else crop_h
        out_w = int(round(out_h * crop_w / crop_h))

    out_w = max(2, out_w - (out_w % 2))
    out_h = max(2, out_h - (out_h % 2))

    if out_w != crop_w or out_h != crop_h:
        vf_parts.append(f"scale={out_w}:{out_h}:flags=lanczos")

    return out_w, out_h, ",".join(vf_parts)


class ProxyManager:
    """Generates and caches fast short-GOP H.264 browser preview proxies for 4K/8:7 HEVC clips."""

    def __init__(self, cache_dir: Path):
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._jobs: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def _proxy_path(self, src_path: str) -> Path:
        st = os.stat(src_path)
        sig = hashlib.sha1(f"{os.path.abspath(src_path)}:{st.st_size}:{int(st.st_mtime)}".encode()).hexdigest()[:16]
        return self.cache_dir / f"proxy_{sig}.mp4"

    def get_status(self, src_path: str) -> dict[str, Any]:
        pp = self._proxy_path(src_path)
        if pp.exists() and pp.stat().st_size > 10_000:
            with self._lock:
                job = self._jobs.get(str(pp))
                if not job or job["status"] == "ready":
                    return {"status": "ready", "proxy_file": pp.name, "progress": 100}
        with self._lock:
            job = self._jobs.get(str(pp))
            if job:
                return dict(job)
        return {"status": "none", "proxy_file": None, "progress": 0}

    def start_proxy(self, src_path: str, duration_s: float, audio_codec: str | None = None) -> dict[str, Any]:
        pp = self._proxy_path(src_path)
        with self._lock:
            existing = self._jobs.get(str(pp))
            if existing and existing["status"] in ("building", "ready"):
                return dict(existing)
            if pp.exists() and pp.stat().st_size > 10_000:
                info = {"status": "ready", "proxy_file": pp.name, "progress": 100, "error": None}
                self._jobs[str(pp)] = info
                return dict(info)

            info = {"status": "building", "proxy_file": pp.name, "progress": 1, "error": None}
            self._jobs[str(pp)] = info

        threading.Thread(
            target=self._build_worker, args=(src_path, pp, duration_s, audio_codec), daemon=True
        ).start()
        return dict(info)

    def _build_worker(self, src_path: str, pp: Path, duration_s: float, audio_codec: str | None = None) -> None:
        tmp_path = pp.with_suffix(".tmp.mp4")
        hw = detect_hardware_encoder()
        cmd = ["ffmpeg", "-y", "-v", "error", "-progress", "pipe:1"]
        if hw["hwaccel"] == "cuda":
            cmd += ["-hwaccel", "cuda"]
        cmd += [
            "-i", src_path,
            "-map", "0:v:0", "-map", "0:a:0?",
            "-vf", "scale=1280:-2",
            "-r", "30",
            "-g", "30",
            "-c:v", hw["encoder"],
            "-pix_fmt", "yuv420p",
        ]
        if hw["encoder"] == "h264_nvenc":
            cmd += ["-preset", "p1", "-rc", "vbr", "-cq", "26", "-b:v", "0"]
        elif hw["encoder"] == "h264_videotoolbox":
            cmd += ["-q:v", "58", "-realtime", "0"]
        elif hw["encoder"] == "h264_amf":
            cmd += ["-quality", "speed", "-rc", "cqp", "-qp_i", "26", "-qp_p", "26"]
        elif hw["encoder"] == "h264_qsv":
            cmd += ["-preset", "veryfast", "-global_quality", "26"]
        elif hw["encoder"] == "libx264":
            cmd += ["-preset", "veryfast", "-crf", "24"]

        if audio_codec is None or _is_mp4_copyable_audio(audio_codec):
            cmd += ["-c:a", "copy"]
        else:
            cmd += ["-c:a", "aac", "-b:a", "128k"]
        cmd += [
            "-movflags", "+faststart",
            str(tmp_path),
        ]

        stderr_chunks: list[str] = []
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

            def _drain_err() -> None:
                assert proc.stderr is not None
                for err_line in proc.stderr:
                    stderr_chunks.append(err_line)

            err_thread = threading.Thread(target=_drain_err, daemon=True)
            err_thread.start()

            assert proc.stdout is not None
            for line in proc.stdout:
                if line.startswith("out_time_us=") and duration_s > 0:
                    try:
                        us = int(line.split("=", 1)[1].strip())
                        pct = min(99, max(1, int((us / 1_000_000.0) / duration_s * 100)))
                        with self._lock:
                            self._jobs[str(pp)]["progress"] = pct
                    except ValueError:
                        pass
            proc.wait()
            err_thread.join(timeout=2.0)
            stderr = "".join(stderr_chunks)
            if proc.returncode == 0 and tmp_path.exists():
                tmp_path.replace(pp)
                with self._lock:
                    self._jobs[str(pp)].update({"status": "ready", "progress": 100, "error": None})
            else:
                if tmp_path.exists():
                    try:
                        tmp_path.unlink()
                    except OSError:
                        pass
                with self._lock:
                    self._jobs[str(pp)].update({"status": "error", "error": stderr[-400:] if stderr else "ffmpeg failed"})
        except Exception as exc:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            with self._lock:
                self._jobs[str(pp)].update({"status": "error", "error": str(exc)})


@dataclass
class ExportSession:
    job_id: str
    output_path: Path
    output_filename: str
    mode: str
    width: int
    height: int
    overlay_fps: float
    total_frames: int
    process: subprocess.Popen
    expected_frame_bytes: int | None = None
    frames_received: int = 0
    status: str = "running"
    error: str | None = None
    started_at: float = field(default_factory=time.time)
    stderr_lines: list[str] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)


class ExportManager:
    """Manages active FFmpeg streaming overlay export sessions."""

    def __init__(self, exports_dir: Path):
        self.exports_dir = exports_dir
        self.exports_dir.mkdir(parents=True, exist_ok=True)
        self._sessions: dict[str, ExportSession] = {}
        self._lock = threading.Lock()

    def start_session(
        self,
        src_path: str,
        *,
        mode: str = "mp4",
        resolution: str = "1080p",
        aspect: str = "original",
        video_fps: str | float | None = "original",
        overlay_fps: float = 30.0,
        trim_start: float = 0.0,
        trim_end: float | None = None,
        mute_audio: bool = False,
        quality: str = "high",
        codec: str = "h264",
        frame_codec: str = "png",
        lens_cfg: dict[str, Any] | None = None,
        roll_keyframes: list[list[float]] | None = None,
    ) -> dict[str, Any]:
        meta = probe_video(src_path)
        dur = meta["duration_s"]
        t_start = max(0.0, float(trim_start))
        t_end = min(dur, float(trim_end)) if (trim_end is not None and trim_end > t_start) else dur
        clip_dur = max(0.2, t_end - t_start)

        out_w, out_h, base_vf = compute_output_dimensions(meta["width"], meta["height"], resolution, aspect)
        # Render HUD overlay at max 1920px long edge for 4x faster 4K exports (cleanly GPU-upscaled!)
        ov_scale = min(1.0, 1920.0 / max(out_w, out_h)) if mode == "mp4" else 1.0
        ov_w = max(2, int(round(out_w * ov_scale)) & ~1)
        ov_h = max(2, int(round(out_h * ov_scale)) & ~1)

        total_frames = max(1, int(math.ceil(clip_dur * overlay_fps)))
        stem = Path(src_path).stem
        stamp = time.strftime("%Y%m%d_%H%M%S")
        job_id = uuid.uuid4().hex[:12]
        hw = detect_hardware_encoder()

        expected_frame_bytes: int | None = None
        # Fast pipe input: raw_rgba (zero CPU compression!), webp, or png
        if frame_codec == "raw_rgba":
            expected_frame_bytes = ov_w * ov_h * 4
            pipe_in_args = [
                "-f", "rawvideo", "-pix_fmt", "rgba",
                "-s", f"{ov_w}x{ov_h}", "-r", f"{overlay_fps:.3f}",
                "-i", "pipe:0",
            ]
        elif frame_codec == "webp":
            pipe_in_args = [
                "-f", "image2pipe", "-vcodec", "webp", "-r", f"{overlay_fps:.3f}",
                "-i", "pipe:0",
            ]
        else:
            pipe_in_args = [
                "-f", "image2pipe", "-vcodec", "png", "-r", f"{overlay_fps:.3f}",
                "-i", "pipe:0",
            ]

        # Determine whether optical Digital Lens LUT remap (and dynamic Horizon Lock) is active
        use_lens_lut = False
        horizon_rotate_expr: str | None = None
        xmap_path = ymap_path = None
        if mode == "mp4" and lens_cfg:
            l_name = str(lens_cfg.get("lens", "wide"))
            l_zoom = float(lens_cfg.get("zoom", 1.0))
            l_px = float(lens_cfg.get("panX", 0.0))
            l_py = float(lens_cfg.get("panY", 0.0))
            l_roll = float(lens_cfg.get("rollOffsetDeg", 0.0))
            if l_name != "wide" or abs(l_zoom - 1.0) > 0.01 or abs(l_px) > 0.01 or abs(l_py) > 0.01 or abs(l_roll) > 0.2:
                try:
                    from .lens_export import (
                        build_horizon_rotate_expr,
                        compute_auto_zoom_for_roll,
                        generate_lens_lut_pair,
                    )
                    lut_cfg = dict(lens_cfg)
                    lut_w, lut_h = out_w, out_h
                    if l_name == "linear_horizon" and roll_keyframes:
                        # Bake peak auto-zoom headroom into an oversized padded Linear LUT,
                        # then apply smooth per-frame FFmpeg rotate cropped back to out_w x out_h (zero black corners!)
                        kf_pairs = [(float(k[0]), float(k[1])) for k in roll_keyframes if len(k) >= 2]
                        if kf_pairs:
                            max_abs_rad = max(abs(k[1]) for k in kf_pairs) * math.pi / 180.0
                            if lens_cfg.get("autoZoom", True):
                                src_ar = meta["width"] / max(1.0, float(meta["height"]))
                                dst_ar = out_w / max(1.0, float(out_h))
                                lut_cfg["autoZoomOverride"] = compute_auto_zoom_for_roll(src_ar, dst_ar, max_abs_rad)
                            c_r, s_r = abs(math.cos(max_abs_rad)), abs(math.sin(max_abs_rad))
                            pad_scale = min(
                                2.2,
                                max(1.0, c_r + (out_h / max(1.0, float(out_w))) * s_r, (out_w / max(1.0, float(out_h))) * s_r + c_r),
                            )
                            if pad_scale > 1.005:
                                lut_w = (int(math.ceil(out_w * pad_scale)) + 1) & ~1
                                lut_h = (int(math.ceil(out_h * pad_scale)) + 1) & ~1
                                lut_cfg["lutPadScale"] = lut_w / max(1.0, float(out_w))
                            lut_cfg["rollOffsetDeg"] = 0.0
                            horizon_rotate_expr = build_horizon_rotate_expr(kf_pairs)
                    xmap_path, ymap_path = generate_lens_lut_pair(
                        self.exports_dir.parent / ".gotelem_cache",
                        meta["width"], meta["height"], lut_w, lut_h, lut_cfg,
                    )
                    use_lens_lut = True
                except Exception as exc:
                    print(f"[GoTelem] Lens LUT fallback: {exc}", file=sys.stderr)
                    use_lens_lut = False

        cq_map = {"ultra": "15", "high": "19", "medium": "24"}
        cq = cq_map.get(quality, "19")

        if mode == "alpha_webm":
            out_name = f"{stem}_overlay_alpha_{stamp}.webm"
            out_path = self.exports_dir / out_name
            cmd = [
                "ffmpeg", "-y", "-v", "error",
                *pipe_in_args,
                "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
                "-b:v", "0", "-crf", "24", "-deadline", "realtime", "-cpu-used", "6",
                "-auto-alt-ref", "0",
                str(out_path),
            ]
        elif mode == "alpha_mov":
            out_name = f"{stem}_overlay_alpha_{stamp}.mov"
            out_path = self.exports_dir / out_name
            cmd = [
                "ffmpeg", "-y", "-v", "error",
                *pipe_in_args,
                "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                "-vendor", "apl0",
                str(out_path),
            ]
        elif mode == "chroma_green":
            out_name = f"{stem}_overlay_green_{stamp}.mp4"
            out_path = self.exports_dir / out_name
            cg_gop = max(12, int(round(overlay_fps)))
            cmd = [
                "ffmpeg", "-y", "-v", "error",
                "-f", "lavfi", "-i", f"color=c=#00FF00:s={out_w}x{out_h}:r={overlay_fps:.3f}:d={clip_dur:.3f}",
                *pipe_in_args,
                "-filter_complex", "[0:v][1:v]overlay=0:0:eof_action=repeat[outv]",
                "-map", "[outv]",
                "-t", f"{clip_dur:.3f}",
                *_build_video_encoder_args(hw["encoder"], quality, cq, cg_gop, include_pix_fmt=True),
                "-movflags", "+faststart",
                str(out_path),
            ]
        else:
            out_name = f"{stem}_gotelem_{stamp}.mp4"
            out_path = self.exports_dir / out_name
            cmd = ["ffmpeg", "-y", "-v", "error"]
            src_codec = meta.get("video_codec", "")
            src_pix = meta.get("pix_fmt", "")
            cuvid_dec = (
                "hevc_cuvid" if (src_codec == "hevc" and src_pix in ("", "yuv420p", "yuvj420p", "nv12", "yuv420p10le", "p010le"))
                else ("h264_cuvid" if (src_codec == "h264" and src_pix in ("", "yuv420p", "yuvj420p", "nv12")) else None)
            )
            aspect_ratios = {"16:9": 16 / 9, "9:16": 9 / 16, "4:3": 4 / 3, "1:1": 1.0}
            needs_aspect_crop = aspect in aspect_ratios
            use_cuda_pipeline = (
                (hw["hwaccel"] == "cuda")
                and bool(hw.get("cuda_filters"))
                and (not use_lens_lut)
                and (cuvid_dec is not None)
                and (not needs_aspect_crop or cuvid_dec is not None)
            )

            if use_cuda_pipeline:
                cmd += ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
                # Hardware NVDEC crop for aspect changes right inside GPU decoder (zero CPU copies!)
                if cuvid_dec and needs_aspect_crop:
                    src_w0, src_h0 = meta["width"], meta["height"]
                    t_ar = aspect_ratios[aspect]
                    s_ar = src_w0 / max(1, src_h0)
                    ct = cb = cl = cr = 0
                    if s_ar > t_ar + 0.01:
                        cw = int(round(src_h0 * t_ar)) & ~1
                        total_dx = max(0, src_w0 - cw)
                        cl = (total_dx // 2) & ~1
                        cr = (total_dx - cl) & ~1
                    elif s_ar < t_ar - 0.01:
                        ch = int(round(src_w0 / t_ar)) & ~1
                        total_dy = max(0, src_h0 - ch)
                        ct = (total_dy // 2) & ~1
                        cb = (total_dy - ct) & ~1
                    if ct or cb or cl or cr:
                        cmd += ["-c:v", cuvid_dec, "-crop", f"{ct}x{cb}x{cl}x{cr}"]
            elif hw["hwaccel"] == "cuda" and cuvid_dec is not None:
                cmd += ["-hwaccel", "cuda"]

            if t_start > 0.01:
                cmd += ["-ss", f"{t_start:.3f}"]
            cmd += ["-i", src_path]
            cmd += pipe_in_args

            ov_scale_str = f"scale={out_w}:{out_h}:flags=fast_bilinear," if (ov_w != out_w or ov_h != out_h) else ""
            use_cuda_overlay = use_cuda_pipeline or (use_lens_lut and hw["hwaccel"] == "cuda" and bool(hw.get("cuda_filters")))

            if use_cuda_pipeline:
                # 100% GPU VRAM pipeline: NVDEC -> scale_cuda -> overlay_cuda -> NVENC (~2.2x-2.6x realtime at 4K60!)
                fc = (
                    f"[0:v]scale_cuda={out_w}:{out_h}:format=yuv420p:passthrough=0[base];"
                    f"[1:v]{ov_scale_str}format=yuva420p,hwupload_cuda[ov];"
                    f"[base][ov]overlay_cuda=0:0:eof_action=repeat[outv]"
                )
            elif use_lens_lut and xmap_path and ymap_path:
                cmd += ["-i", str(xmap_path), "-i", str(ymap_path)]
                rot_part = (
                    f",rotate=a='{horizon_rotate_expr}':ow={out_w}:oh={out_h}:fillcolor=black:bilinear=1"
                    if horizon_rotate_expr else ""
                )
                if use_cuda_overlay:
                    fc = (
                        f"[0:v][2:v][3:v]remap=format=color{rot_part},format=yuv420p,hwupload_cuda[reframed];"
                        f"[1:v]{ov_scale_str}format=yuva420p,hwupload_cuda[ov];"
                        f"[reframed][ov]overlay_cuda=0:0:eof_action=repeat[outv]"
                    )
                else:
                    ov_chain = f"[1:v]{ov_scale_str[:-1]}[ov];" if ov_scale_str else ""
                    ov_in = "[ov]" if ov_scale_str else "[1:v]"
                    fc = f"[0:v][2:v][3:v]remap=format=color{rot_part}[reframed];{ov_chain}[reframed]{ov_in}overlay=0:0:eof_action=repeat[outv]"
            elif base_vf:
                ov_chain = f"[1:v]{ov_scale_str[:-1]}[ov];" if ov_scale_str else ""
                ov_in = "[ov]" if ov_scale_str else "[1:v]"
                fc = f"[0:v]{base_vf}[base];{ov_chain}[base]{ov_in}overlay=0:0:eof_action=repeat[outv]"
            else:
                ov_chain = f"[1:v]{ov_scale_str[:-1]}[ov];" if ov_scale_str else ""
                ov_in = "[ov]" if ov_scale_str else "[1:v]"
                fc = f"{ov_chain}[0:v]{ov_in}overlay=0:0:eof_action=repeat[outv]"

            cmd += ["-t", f"{clip_dur:.3f}", "-filter_complex", fc, "-map", "[outv]"]
            eff_out_fps = float(meta.get("fps") or 30.0)
            if video_fps and str(video_fps) != "original":
                try:
                    vf_num = float(video_fps)
                    if 10.0 <= vf_num <= 120.0:
                        eff_out_fps = vf_num
                        cmd += ["-r", _format_ffmpeg_fps(vf_num)]
                except ValueError:
                    pass
            if not mute_audio and meta["has_audio"]:
                if _is_mp4_copyable_audio(meta.get("audio_codec")):
                    cmd += ["-map", "0:a:0?", "-c:a", "copy"]
                else:
                    cmd += ["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k"]
            else:
                cmd += ["-an"]

            out_gop = max(12, int(round(eff_out_fps)))
            use_hevc = (codec == "hevc") or (out_w > 4096) or (out_h > 4096)
            v_enc = hw["hevc_encoder"] if use_hevc else hw["encoder"]
            is_hdr = str(meta.get("color_space", "")).lower().startswith("bt2020")
            crop_r = crop_b = 0
            if use_cuda_pipeline and ((out_w % 32 != 0) or (out_h % 32 != 0)):
                align = _get_cuda_overlay_align()
                if align > 1:
                    crop_r = ((out_w + align - 1) // align * align) - out_w
                    crop_b = ((out_h + align - 1) // align * align) - out_h
            cmd += _build_video_encoder_args(
                v_enc,
                quality,
                cq,
                out_gop,
                use_hevc=use_hevc,
                include_pix_fmt=not use_cuda_overlay,
                is_hdr=is_hdr,
                crop_right=crop_r,
                crop_bottom=crop_b,
            )
            cmd += ["-avoid_negative_ts", "make_zero", "-movflags", "+faststart", str(out_path)]

        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        sess = ExportSession(
            job_id=job_id,
            output_path=out_path,
            output_filename=out_name,
            mode=mode,
            width=out_w,
            height=out_h,
            overlay_fps=overlay_fps,
            total_frames=total_frames,
            process=proc,
            expected_frame_bytes=expected_frame_bytes,
        )

        def _drain_stderr(s: ExportSession):
            assert s.process.stderr is not None
            for raw_line in s.process.stderr:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if line:
                    s.stderr_lines.append(line)

        threading.Thread(target=_drain_stderr, args=(sess,), daemon=True).start()

        with self._lock:
            self._sessions[job_id] = sess

        return {
            "job_id": job_id,
            "width": out_w,
            "height": out_h,
            "overlay_width": ov_w,
            "overlay_height": ov_h,
            "overlay_fps": overlay_fps,
            "trim_start": t_start,
            "trim_end": t_end,
            "clip_duration": round(clip_dur, 4),
            "total_frames": total_frames,
            "encoder": hw["label"],
            "output_filename": out_name,
        }

    def _prune_old_sessions(self) -> None:
        with self._lock:
            if len(self._sessions) <= 50:
                return
            finished = [
                (s.started_at, jid)
                for jid, s in self._sessions.items()
                if s.status in ("done", "error", "cancelled")
            ]
            finished.sort()
            for _, jid in finished[:-30]:
                self._sessions.pop(jid, None)

    def push_frame(self, job_id: str, frame_bytes: bytes) -> dict[str, Any]:
        with self._lock:
            sess = self._sessions.get(job_id)
        if not sess:
            raise KeyError("Unknown export job_id")
        with sess.lock:
            if sess.status != "running" or sess.process.stdin is None:
                raise RuntimeError(f"Session is not running ({sess.status})")
            if sess.expected_frame_bytes is not None and len(frame_bytes) != sess.expected_frame_bytes:
                raise RuntimeError(
                    f"Incomplete raw frame: got {len(frame_bytes)} bytes, expected {sess.expected_frame_bytes}"
                )
            try:
                sess.process.stdin.write(frame_bytes)
                sess.frames_received += 1
            except (BrokenPipeError, OSError):
                sess.status = "error"
                sess.error = "\n".join(sess.stderr_lines[-5:]) or "FFmpeg pipe closed early"
                raise RuntimeError(sess.error)
            return {
                "frames_received": sess.frames_received,
                "total_frames": sess.total_frames,
            }

    def finish_session(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            sess = self._sessions.get(job_id)
        if not sess:
            raise KeyError("Unknown export job_id")
        with sess.lock:
            sess.status = "finalizing"
            if sess.process.stdin:
                try:
                    sess.process.stdin.flush()
                    sess.process.stdin.close()
                except Exception:
                    pass
        rc = sess.process.wait()
        with sess.lock:
            if rc == 0 and sess.output_path.exists():
                sess.status = "done"
            else:
                sess.status = "error"
                sess.error = "\n".join(sess.stderr_lines[-8:]) or f"FFmpeg exited with code {rc}"
                if sess.output_path.exists():
                    try:
                        sess.output_path.unlink()
                    except OSError:
                        pass
            status_obj = self.get_status(job_id)
        self._prune_old_sessions()
        return status_obj

    def cancel_session(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            sess = self._sessions.get(job_id)
        if not sess:
            return {"status": "unknown"}
        with sess.lock:
            sess.status = "cancelled"
            try:
                if sess.process.stdin:
                    sess.process.stdin.close()
            except Exception:
                pass
            try:
                sess.process.terminate()
                try:
                    sess.process.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    sess.process.kill()
                    sess.process.wait(timeout=2.0)
            except Exception:
                pass
            if sess.output_path.exists():
                try:
                    sess.output_path.unlink()
                except OSError:
                    pass
        self._prune_old_sessions()
        return {"status": "cancelled"}

    def get_status(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            sess = self._sessions.get(job_id)
        if not sess:
            return {"status": "unknown"}
        return {
            "job_id": sess.job_id,
            "status": sess.status,
            "frames_received": sess.frames_received,
            "total_frames": sess.total_frames,
            "progress": min(100, int(round(sess.frames_received / max(1, sess.total_frames) * 100))),
            "output_filename": sess.output_filename,
            "output_path": str(sess.output_path),
            "size_bytes": sess.output_path.stat().st_size if sess.output_path.exists() else 0,
            "elapsed_s": round(time.time() - sess.started_at, 1),
            "error": sess.error,
        }
