"""
GoTelem Local Studio Server — Zero external dependencies (Python 3.12 stdlib + FFmpeg).

Features:
- Serves the web studio UI (`web/`)
- Recursively discovers GoPro MP4/MOV clips + native Windows file picker (`tkinter`)
- HTTP 206 Partial Content byte-range streaming for multi-GB MP4s, .LRV files, & proxies
- In-memory raw GPMF cache for instant (<15ms) live re-filtering & GPS repair tuning
- CORS-safe caching Map Tile proxy (Satellite, Dark Matter, OpenTopoMap, OSM)
- 6-format telemetry data exporter (GPX, CSV, JSON, GeoJSON, KML, MGJSON)
- Streaming GPU-accelerated FFmpeg overlay exporter (MP4, Alpha WebM/ProRes, Chroma Green)
- Saved custom HUD layout patterns persistence
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .mp4_gpmf import decode_gpmf_file
from .telemetry import export_telemetry_data, process_telemetry
from .video_engine import ExportManager, ProxyManager, detect_hardware_encoder, probe_video


TILE_PROVIDERS = {
    "satellite": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    "dark": "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    "light": "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    "voyager": "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    "topo": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
    "opentopo": "https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
    "osm": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
}


class GoTelemState:
    def __init__(self, root_dir: Path):
        self.root_dir = root_dir.resolve()
        self.web_dir = self.root_dir / "web"
        self.cache_dir = self.root_dir / ".gotelem_cache"
        self.tiles_dir = self.cache_dir / "tiles_v2"
        self.exports_dir = self.root_dir / "exports"
        self.patterns_file = self.cache_dir / "custom_patterns.json"

        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.tiles_dir.mkdir(parents=True, exist_ok=True)
        self.exports_dir.mkdir(parents=True, exist_ok=True)

        self.proxy_mgr = ProxyManager(self.cache_dir)
        self.export_mgr = ExportManager(self.exports_dir)
        detect_hardware_encoder()

        self._raw_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._probe_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._extra_paths: list[str] = []
        self._lock = threading.Lock()

    def scan_videos(self) -> list[dict[str, Any]]:
        found: dict[str, Path] = {}
        skip_dirs = {".gotelem_cache", "exports", "gotelem", "web", ".git", "__pycache__"}
        for dirpath, dirnames, filenames in os.walk(self.root_dir):
            dirnames[:] = [d for d in dirnames if d not in skip_dirs]
            for fn in filenames:
                if fn.lower().endswith((".mp4", ".mov")):
                    p = Path(dirpath) / fn
                    found[str(p.resolve())] = p.resolve()
        for ep in list(self._extra_paths):
            p = Path(ep)
            if p.exists() and p.is_file():
                found[str(p.resolve())] = p.resolve()

        items = []
        for abs_str, p in sorted(found.items(), key=lambda kv: kv[0]):
            try:
                rel = str(p.relative_to(self.root_dir))
            except ValueError:
                rel = str(p)
            st = p.stat()
            items.append({
                "path": abs_str,
                "name": p.name,
                "folder": p.parent.name,
                "rel_path": rel,
                "size_bytes": st.st_size,
                "size_mb": round(st.st_size / (1024 * 1024), 1),
                "proxy": self.proxy_mgr.get_status(abs_str),
            })
        return items

    def register_video(self, filepath: str) -> str:
        p = Path(filepath).expanduser().resolve()
        if not p.exists() or not p.is_file():
            raise FileNotFoundError(f"Video not found: {filepath}")
        s = str(p)
        with self._lock:
            if s not in self._extra_paths:
                self._extra_paths.append(s)
        return s

    def get_probe(self, filepath: str) -> dict[str, Any]:
        abs_p = str(Path(filepath).resolve())
        mtime = os.path.getmtime(abs_p)
        with self._lock:
            cached = self._probe_cache.get(abs_p)
            if cached and cached[0] == mtime:
                return cached[1]
        info = probe_video(abs_p)
        with self._lock:
            self._probe_cache[abs_p] = (mtime, info)
        return info

    def get_raw_gpmf(self, filepath: str) -> dict[str, Any]:
        abs_p = str(Path(filepath).resolve())
        mtime = os.path.getmtime(abs_p)
        with self._lock:
            cached = self._raw_cache.get(abs_p)
            if cached and cached[0] == mtime:
                return cached[1]
        decoded = decode_gpmf_file(abs_p)
        with self._lock:
            self._raw_cache[abs_p] = (mtime, decoded)
        return decoded

    def load_patterns(self) -> list[dict[str, Any]]:
        if self.patterns_file.exists():
            try:
                return json.loads(self.patterns_file.read_text(encoding="utf-8"))
            except Exception:
                return []
        return []

    def save_patterns(self, patterns: list[dict[str, Any]]) -> None:
        tmp = self.patterns_file.with_name(f".patterns.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            tmp.write_text(json.dumps(patterns, indent=2), encoding="utf-8")
            tmp.replace(self.patterns_file)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass


def _open_native_file_dialog() -> list[str]:
    """Open native file dialog to pick one or multiple local MP4/MOV clips without upload overhead."""
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        paths = filedialog.askopenfilenames(
            title="Selecciona un o diversos vídeos GoPro (MP4/MOV)",
            filetypes=[("Vídeos GoPro / MP4", "*.mp4 *.MP4 *.mov *.MOV"), ("Tots els fitxers", "*.*")],
        )
        root.destroy()
        return [p for p in paths if p] if paths else []
    except Exception:
        return []


def make_handler(state: GoTelemState):
    class GoTelemHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def handle(self) -> None:
            try:
                super().handle()
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                pass

        def log_message(self, format: str, *args: Any) -> None:
            if args and str(args[1]).startswith(("4", "5")) and "favicon.ico" not in str(args[0]):
                sys.stderr.write(f"[GoTelem] {self.address_string()} {format % args}\n")

        def _send_json(self, obj: Any, status: int = 200) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def _send_error_json(self, msg: str, status: int = 400) -> None:
            self._send_json({"error": msg}, status=status)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def _serve_file_range(self, filepath: Path, content_type: str) -> None:
            if not filepath.exists() or not filepath.is_file():
                self.send_error(404, "File not found")
                return
            size = filepath.stat().st_size
            range_hdr = self.headers.get("Range")

            start = 0
            end = size - 1
            status = 200

            if range_hdr:
                m = re.match(r"bytes=(\d*)-(\d*)", range_hdr)
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = min(int(m.group(2)), size - 1) if m.group(2) else (size - 1)
                    else:
                        suffix = int(m.group(2))
                        if suffix <= 0 or size == 0:
                            self.send_response(416)
                            self.send_header("Content-Range", f"bytes */{size}")
                            self.send_header("Content-Length", "0")
                            self.end_headers()
                            return
                        start = max(0, size - suffix)
                        end = size - 1
                    if size == 0 or start >= size or start > end:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    status = 206

            chunk_len = (end - start + 1) if size > 0 else 0
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(chunk_len))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()

            buf_size = 256 * 1024
            try:
                with open(filepath, "rb") as f:
                    f.seek(start)
                    remaining = chunk_len
                    while remaining > 0:
                        data = f.read(min(buf_size, remaining))
                        if not data:
                            break
                        self.wfile.write(data)
                        remaining -= len(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            try:
                if path == "/favicon.ico":
                    self.send_response(204)
                    self.end_headers()
                    return

                if path == "/api/info":
                    self._send_json({
                        "app": "GoTelem Studio",
                        "version": "3.1.6",
                        "root_dir": str(state.root_dir),
                        "exports_dir": str(state.exports_dir),
                        "encoder": detect_hardware_encoder(),
                    })
                    return

                if path == "/api/pistes":
                    s = float(qs.get("s", ["0"])[0])
                    w = float(qs.get("w", ["0"])[0])
                    n = float(qs.get("n", ["0"])[0])
                    e = float(qs.get("e", ["0"])[0])
                    self._serve_osm_pistes(s, w, n, e)
                    return

                if path == "/api/videos":
                    self._send_json({"videos": state.scan_videos()})
                    return

                if path == "/api/probe":
                    vpath = qs.get("path", [""])[0]
                    info = dict(state.get_probe(vpath))
                    info["proxy"] = state.proxy_mgr.get_status(vpath)
                    self._send_json(info)
                    return

                if path == "/api/telemetry":
                    vpath = qs.get("path", [""])[0]
                    raw = state.get_raw_gpmf(vpath)
                    processed = process_telemetry(
                        raw,
                        min_fix=int(qs.get("min_fix", ["3"])[0]),
                        max_dop=float(qs.get("max_dop", ["6.0"])[0]),
                        max_speed_kmh=float(qs.get("max_speed", ["250"])[0]),
                        max_jump_m=float(qs.get("max_jump", ["25"])[0]),
                        smooth_gps=int(qs.get("smooth_gps", ["5"])[0]),
                        smooth_imu=int(qs.get("smooth_imu", ["5"])[0]),
                        repair_outliers=qs.get("repair", ["1"])[0] != "0",
                    )
                    self._send_json(processed)
                    return

                if path == "/api/export-data":
                    vpath = qs.get("path", [""])[0]
                    fmt = qs.get("format", ["gpx"])[0]
                    raw = state.get_raw_gpmf(vpath)
                    processed = process_telemetry(
                        raw,
                        min_fix=int(qs.get("min_fix", ["3"])[0]),
                        max_dop=float(qs.get("max_dop", ["6.0"])[0]),
                        max_speed_kmh=float(qs.get("max_speed", ["250"])[0]),
                        max_jump_m=float(qs.get("max_jump", ["25"])[0]),
                        smooth_gps=int(qs.get("smooth_gps", ["5"])[0]),
                        smooth_imu=int(qs.get("smooth_imu", ["5"])[0]),
                        repair_outliers=qs.get("repair", ["1"])[0] != "0",
                    )
                    stem = Path(vpath).stem
                    content, mime, ext = export_telemetry_data(processed, fmt, title=stem)
                    ascii_stem = re.sub(r"[^A-Za-z0-9._-]", "_", stem) or "track"
                    utf8_name = urllib.parse.quote(f"{stem}.{ext}")
                    self.send_response(200)
                    self.send_header("Content-Type", mime)
                    self.send_header(
                        "Content-Disposition",
                        f'attachment; filename="{ascii_stem}.{ext}"; filename*=UTF-8\'\'{utf8_name}',
                    )
                    self.send_header("Content-Length", str(len(content)))
                    self.end_headers()
                    self.wfile.write(content)
                    return

                if path == "/api/video":
                    vpath = qs.get("path", [""])[0]
                    mode = qs.get("mode", ["original"])[0]
                    target = Path(vpath)
                    if mode == "proxy":
                        st = state.proxy_mgr.get_status(vpath)
                        if st["status"] == "ready" and st["proxy_file"]:
                            target = state.cache_dir / st["proxy_file"]
                    elif mode == "lrv":
                        info = state.get_probe(vpath)
                        if info.get("lrv_path"):
                            target = Path(info["lrv_path"])
                    self._serve_file_range(target, "video/mp4")
                    return

                if path == "/api/proxy/status":
                    vpath = qs.get("path", [""])[0]
                    self._send_json(state.proxy_mgr.get_status(vpath))
                    return

                if path == "/api/export/status":
                    jid = qs.get("job_id", [""])[0]
                    self._send_json(state.export_mgr.get_status(jid))
                    return

                if path == "/api/exports/list":
                    files = []
                    for f in sorted(state.exports_dir.glob("*"), key=lambda x: x.stat().st_mtime, reverse=True):
                        if f.is_file():
                            files.append({
                                "name": f.name,
                                "path": str(f),
                                "size_mb": round(f.stat().st_size / (1024 * 1024), 2),
                            })
                    self._send_json({"exports": files, "dir": str(state.exports_dir)})
                    return

                if path.startswith("/api/exports/download/"):
                    fname = urllib.parse.unquote(path[len("/api/exports/download/"):])
                    target = (state.exports_dir / Path(fname).name).resolve()
                    if not target.is_relative_to(state.exports_dir.resolve()):
                        self.send_error(403, "Forbidden")
                        return
                    mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                    self._serve_file_range(target, mime)
                    return

                if path == "/api/patterns":
                    self._send_json({"patterns": state.load_patterns()})
                    return

                # CORS-safe caching Map Tile proxy: /api/tiles/<style>/<z>/<x>/<y>.png
                tile_m = re.match(r"^/api/tiles/([a-z]+)/(\d+)/(\d+)/(\d+)\.png$", path)
                if tile_m:
                    style, z, x, y = tile_m.groups()
                    self._serve_map_tile(style, int(z), int(x), int(y))
                    return

                # Static web studio files
                rel = "index.html" if path in ("/", "") else path.lstrip("/")
                target = (state.web_dir / rel).resolve()
                if not target.is_relative_to(state.web_dir.resolve()) or not target.exists() or not target.is_file():
                    self.send_error(404, "Not found")
                    return
                mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                if target.suffix == ".js":
                    mime = "application/javascript; charset=utf-8"
                elif target.suffix == ".css":
                    mime = "text/css; charset=utf-8"
                elif target.suffix == ".html":
                    mime = "text/html; charset=utf-8"
                body = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except Exception as exc:
                self._send_error_json(str(exc), status=500)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            try:
                if path == "/api/videos/browse":
                    chosen = _open_native_file_dialog()
                    if not chosen:
                        self._send_json({"cancelled": True})
                        return
                    registered = [state.register_video(c) for c in chosen]
                    self._send_json({
                        "cancelled": False,
                        "path": registered[0],
                        "paths": registered,
                        "videos": state.scan_videos(),
                    })
                    return

                if path == "/api/videos/add":
                    data = self._read_json_body()
                    reg = state.register_video(data.get("path", ""))
                    self._send_json({"path": reg, "videos": state.scan_videos()})
                    return

                if path == "/api/proxy/start":
                    data = self._read_json_body()
                    vpath = data["path"]
                    info = state.get_probe(vpath)
                    st = state.proxy_mgr.start_proxy(vpath, info["duration_s"], audio_codec=info.get("audio_codec"))
                    self._send_json(st)
                    return

                if path == "/api/export/start":
                    data = self._read_json_body()
                    res = state.export_mgr.start_session(
                        data["path"],
                        mode=data.get("mode", "mp4"),
                        resolution=data.get("resolution", "1080p"),
                        aspect=data.get("aspect", "original"),
                        video_fps=data.get("video_fps", "original"),
                        overlay_fps=float(data.get("overlay_fps", 30.0)),
                        trim_start=float(data.get("trim_start", 0.0)),
                        trim_end=data.get("trim_end"),
                        mute_audio=bool(data.get("mute_audio", False)),
                        quality=data.get("quality", "high"),
                        codec=data.get("codec", "h264"),
                        frame_codec=data.get("frame_codec", "png"),
                        lens_cfg=data.get("lens_cfg"),
                        roll_keyframes=data.get("roll_keyframes"),
                    )
                    self._send_json(res)
                    return

                if path == "/api/export/frame":
                    jid = qs.get("job_id", [""])[0]
                    length = int(self.headers.get("Content-Length", "0"))
                    frame_bytes = self.rfile.read(length) if length > 0 else b""
                    if len(frame_bytes) != length:
                        self._send_error_json("Incomplete frame upload", status=400)
                        return
                    res = state.export_mgr.push_frame(jid, frame_bytes)
                    self._send_json(res)
                    return

                if path == "/api/export/finish":
                    data = self._read_json_body()
                    res = state.export_mgr.finish_session(data["job_id"])
                    self._send_json(res)
                    return

                if path == "/api/export/cancel":
                    data = self._read_json_body()
                    res = state.export_mgr.cancel_session(data["job_id"])
                    self._send_json(res)
                    return

                if path == "/api/export/concat":
                    data = self._read_json_body()
                    filenames = [Path(str(fn)).name for fn in (data.get("filenames") or []) if fn]
                    if len(filenames) < 2:
                        self._send_error_json("Need at least 2 parts to concat", status=400)
                        return
                    part_paths = [(state.exports_dir / fn).resolve() for fn in filenames]
                    exports_root = state.exports_dir.resolve()
                    for pp in part_paths:
                        if not pp.is_relative_to(exports_root) or not pp.exists():
                            self._send_error_json(f"Missing export part: {pp.name}", status=404)
                            return
                    ext = part_paths[0].suffix or ".mp4"
                    stem = part_paths[0].stem.split("_gotelem_")[0]
                    import time as _t
                    out_name = f"{stem}_gotelem_joined_{_t.strftime('%Y%m%d_%H%M%S')}{ext}"
                    out_path = state.exports_dir / out_name
                    list_file = state.exports_dir / f".concat_{_t.time_ns()}.txt"
                    try:
                        lines = [f"file '{pp.as_posix().replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'" for pp in part_paths]
                        list_file.write_text("\n".join(lines), encoding="utf-8")
                        cmd = ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(list_file), "-c", "copy"]
                        if ext.lower() == ".mp4":
                            cmd += ["-movflags", "+faststart"]
                        cmd.append(str(out_path))
                        proc = subprocess.run(cmd, capture_output=True, text=True)
                        if proc.returncode != 0 or not out_path.exists():
                            if out_path.exists():
                                try:
                                    out_path.unlink()
                                except OSError:
                                    pass
                            self._send_error_json(proc.stderr[-300:] or "FFmpeg concat failed", status=500)
                            return
                        for pp in part_paths:
                            try:
                                pp.unlink()
                            except OSError:
                                pass
                        self._send_json({
                            "status": "done",
                            "output_path": str(out_path),
                            "output_filename": out_name,
                            "size_bytes": out_path.stat().st_size,
                        })
                    finally:
                        try:
                            list_file.unlink()
                        except OSError:
                            pass
                    return

                if path == "/api/exports/open-folder":
                    if os.name == "nt":
                        os.startfile(str(state.exports_dir))
                    elif sys.platform == "darwin":
                        subprocess.Popen(["open", str(state.exports_dir)])
                    else:
                        subprocess.Popen(["xdg-open", str(state.exports_dir)])
                    self._send_json({"ok": True})
                    return

                if path == "/api/patterns/sync":
                    data = self._read_json_body()
                    patterns = data.get("patterns", [])
                    if not isinstance(patterns, list):
                        self._send_error_json("patterns must be a list", status=400)
                        return
                    state.save_patterns(patterns)
                    self._send_json({"patterns": patterns})
                    return

                if path == "/api/patterns":
                    data = self._read_json_body()
                    patterns = state.load_patterns()
                    pid = data.get("id")
                    name = str(data.get("name", "Custom")).strip() or "Custom"
                    patterns = [p for p in patterns if (pid and p.get("id") != pid) or (not pid and p.get("name") != name)]
                    patterns.append(data)
                    state.save_patterns(patterns)
                    self._send_json({"patterns": patterns})
                    return

                self._send_error_json("Unknown endpoint", status=404)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except Exception as exc:
                self._send_error_json(str(exc), status=500)

        def _serve_osm_pistes(self, s: float, w: float, n: float, e: float) -> None:
            pistes_dir = state.cache_dir / "pistes"
            pistes_dir.mkdir(parents=True, exist_ok=True)
            key = f"{s:.3f}_{w:.3f}_{n:.3f}_{e:.3f}"
            cache_file = pistes_dir / f"osm_{key}.json"
            if cache_file.exists():
                try:
                    self._send_json(json.loads(cache_file.read_text(encoding="utf-8")))
                    return
                except Exception:
                    pass

            query = f'[out:json][timeout:12];way["piste:type"="downhill"]({s},{w},{n},{e});out body geom;'
            payload = ("data=" + urllib.parse.quote(query)).encode("utf-8")
            mirrors = [
                "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
                "https://overpass-api.de/api/interpreter",
                "https://overpass.kumi.systems/api/interpreter",
                "https://overpass.private.coffee/api/interpreter",
            ]
            for url in mirrors:
                try:
                    req = urllib.request.Request(
                        url,
                        data=payload,
                        headers={
                            "User-Agent": "GoTelemStudio/3.1.4 (+https://github.com/truitaderiu/GoTelem)",
                            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                        },
                    )
                    with urllib.request.urlopen(req, timeout=12) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                    if isinstance(data.get("elements"), list):
                        out = {"elements": data["elements"], "source": url}
                        tmp_cache = cache_file.with_name(f".{cache_file.name}.{threading.get_ident()}.tmp")
                        try:
                            tmp_cache.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
                            tmp_cache.replace(cache_file)
                        finally:
                            if tmp_cache.exists():
                                try:
                                    tmp_cache.unlink()
                                except OSError:
                                    pass
                        self._send_json(out)
                        return
                except Exception:
                    continue
            self._send_json({"elements": [], "source": "unavailable"})

        def _serve_map_tile(self, style: str, z: int, x: int, y: int) -> None:
            tmpl = TILE_PROVIDERS.get(style)
            max_tile = 1 << z if 0 <= z <= 19 else 0
            if not tmpl or z < 0 or z > 19 or x < 0 or y < 0 or x >= max_tile or y >= max_tile:
                self.send_error(404)
                return
            tile_file = state.tiles_dir / style / str(z) / str(x) / f"{y}.png"
            if not tile_file.exists():
                url = tmpl.format(z=z, x=x, y=y)
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": "GoTelemStudio/3.1.4 (+https://github.com/truitaderiu/GoTelem)"},
                )
                try:
                    with urllib.request.urlopen(req, timeout=6) as resp:
                        tile_bytes = resp.read()
                    if not tile_bytes:
                        self.send_error(502, "Empty tile")
                        return
                    tile_file.parent.mkdir(parents=True, exist_ok=True)
                    tmp_tile = tile_file.with_name(f".{y}.{threading.get_ident()}.tmp")
                    try:
                        tmp_tile.write_bytes(tile_bytes)
                        tmp_tile.replace(tile_file)
                    finally:
                        if tmp_tile.exists():
                            try:
                                tmp_tile.unlink()
                            except OSError:
                                pass
                except Exception:
                    self.send_error(502, "Tile unavailable")
                    return
            data = tile_file.read_bytes()
            ct = "image/jpeg" if data[:2] == b"\xff\xd8" else "image/png"
            self.send_response(200)
            self.send_header("Content-Type", ct)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "public, max-age=604800")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    return GoTelemHandler


def run_server(root_dir: Path, host: str = "127.0.0.1", port: int = 8765) -> None:
    state = GoTelemState(root_dir)
    server = ThreadingHTTPServer((host, port), make_handler(state))
    hw = detect_hardware_encoder()
    display_host = "localhost" if host in ("127.0.0.1", "0.0.0.0") else host
    print(f"=======================================================")
    print(f"  GoTelem Studio — Open Source GoPro Telemetry Suite")
    print(f"  URL:     http://{display_host}:{port}")
    if display_host != host:
        print(f"  Bind:    {host}:{port}")
    print(f"  Folder:  {state.root_dir}")
    print(f"  Encoder: {hw['label']} ({hw['encoder']})")
    print(f"=======================================================")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down GoTelem Studio...")
        server.server_close()
