# GoTelem Studio

**Open-source, local & web-based GoPro telemetry extractor, GPS repair lab, and broadcast HUD video overlay studio.**

An open-source alternative to paid telemetry overlay software for **GoPro Hero 5 – Hero 13** (optimized for **Hero 11+ `GPS9`, `ACCL`, `GYRO`, `GRAV`, `CORI`, `ISOE`, `SHUT`, `TMPC`, `SCEN`**).

---

## Modes of Operation

### 1. Live Web App (GitHub Pages — Zero Install)
Open the published web studio directly in any modern browser:
- Includes an interactive **Pyrenees Alpine Ski Demo** out of the box (no private videos included).
- Click **"Obrir vídeo..."** to open your own local GoPro `.MP4` directly in the browser — a zero-RAM `File.slice()` MP4 box parser extracts only the `gpmd` telemetry track (~500 KB) locally without uploading your video anywhere.
- Design custom overlays with all **20 widgets**, inspect & repair GPS glitches, export **GPX / CSV / JSON / GeoJSON / KML / MGJSON**, and export browser WebM video.

### 2. Local GPU Studio (4K/5.3K NVIDIA NVENC / FFmpeg)
For full-resolution **4K/8:7/5.3K GPU-accelerated MP4**, **ProRes 4444 Alpha**, **WebM VP9 Alpha**, bit-exact audio copy (`-c:a copy`), and fast GPU preview proxies:

1. Ensure **Python 3.12+** and **FFmpeg** are installed.
2. Double-click **`start_gotelem.bat`** (Windows) or run:
   ```bash
   python start_gotelem.py
   ```
3. Your browser opens automatically at `http://127.0.0.1:8765`.

---

## Key Features
- **Zero-RAM Native MP4/GPMF Decoder** (`stco` + 64-bit `co64` for >4 GB files, `<250 ms` on 1.5 GB Hero 11 clips).
- **Visual GPS Repair Lab (Before vs. After):** Filters low-fix (2D/no-lock), high-DOP, altitude spikes, and GPS teleports with live interpolation and dual visual diff graphs.
- **Smart Highlights & Jump/Airtime Detector:** Automatically bookmarks Top Speed, Max G-Force, Steepest Slope, Max Carving Lean (`GRAV`), and freefall Airtime Jumps (`<0.38G` + landing impact G) with 1-click `±5s` clip trimming.
- **20 Configurable Broadcast Widgets + 5 Themes** (`Red Bull Alpine`, `F1 Broadcast`, `Garmin Tactical`, `Minimal Glass`, `Cyber Neon`) with aspect-safe Canvas2D rendering, Snow/Bright-Sky Contrast Halo boost, keyless Esri/OSM/OpenTopoMap basemaps, magnetic snap-to-grid, and 8:7 → 16:9 / 9:16 Reels safe-area guides.
- **6 Data Export Formats:** `GPX 1.1`, `CSV`, `JSON`, `GeoJSON`, `KML` (Google Earth 3D), and `MGJSON` (After Effects).

## Roadmap (v2)
- Real-time WebGL2 **8:7 Open-Gate Digital Lenses** (`HyperView`, `SuperView`, `Wide`, `Linear`, `Linear + 360° Horizon Lock` using Hero 11+ `POLY`/`MAPX`/`MAPY`/`CORI`/`GRAV`).
- External sidecar telemetry import (`.GPX` / `.FIT` heart rate, cadence, power) and automatic multi-chapter (`GX01` + `GX02`) stitching.

## License
MIT License — see [LICENSE](LICENSE).
