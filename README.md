# GoTelem Studio v2.0

**Open-source, local & web-based GoPro telemetry extractor, 8:7 Digital Lens reframer, GPS repair lab, and broadcast HUD video overlay studio.**

An open-source alternative to paid telemetry overlay & GoPro Quik apps for **GoPro Hero 5 – Hero 13** (optimized for **Hero 11+ 8:7 Open-Gate `GPS9`, `ACCL`, `GYRO`, `GRAV`, `CORI`, `ISOE`, `SHUT`, `TMPC`, `SCEN`**).

---

## Modes of Operation

### 1. Live Web App (GitHub Pages — Zero Install)
Open the published web studio directly at **`https://truitaderiu.github.io/GoTelem/`**:
- Includes an interactive **Pyrenees 8:7 Alpine Ski Demo** out of the box (no private videos included).
- Click **"Obrir vídeo..."** to open your own local GoPro `.MP4` directly in the browser — a zero-RAM `File.slice()` MP4 box parser extracts only the `gpmd` telemetry track (~500 KB) locally without uploading your video anywhere.
- Apply **real-time WebGL2 8:7 Digital Lenses** (`Wide`, `SuperView`, `HyperView`, `Linear`, `Linear + Horizon Lock 360°`), reframe to `16:9 / 9:16 / 4:3 / 1:1 / 8:7`, customize all **20 widgets + Custom Theme Builder**, inspect & repair GPS glitches, export **GPX / CSV / JSON / GeoJSON / KML / MGJSON**, and record reframed WebM video right in the browser.

### 2. Local GPU Studio (4K/5.3K NVIDIA NVENC / FFmpeg)
For full-resolution **4K/8:7/5.3K GPU-accelerated MP4** with exact **FFmpeg `remap` 16-bit Digital Lens LUTs**, **ProRes 4444 Alpha**, **WebM VP9 Alpha**, bit-exact audio copy (`-c:a copy`), and fast GPU preview proxies:

1. Ensure **Python 3.12+** and **FFmpeg** are installed.
2. Double-click **`start_gotelem.bat`** (Windows) or run:
   ```bash
   python start_gotelem.py
   ```
3. Your browser opens automatically at `http://127.0.0.1:8765`.

---

## Key Features
- **8:7 Open-Gate Digital Lenses & Reframing (WebGL2 + FFmpeg LUT):**
  - `Wide (Native)`, `SuperView` (dynamic edge anamorphic stretch), `HyperView` (ultra-wide 8:7→16:9 dynamic squeeze), `Linear` (Brown-Conrady barrel distortion dewarp), and `Linear + Horizon Lock 360°` (driven by GoPro `GRAV` telemetry).
  - Aspect ratios `8:7`, `16:9` (YouTube), `9:16` (Reels/TikTok), `4:3`, and `1:1` with zoom, pan/tilt, and automatic anti-border zoom.
- **Zero-RAM Native MP4/GPMF Decoder** (`stco` + 64-bit `co64` for >4 GB files, `<250 ms` on 1.5 GB Hero 11 clips).
- **Visual GPS Repair Lab (Before vs. After):** Filters low-fix (2D/no-lock), high-DOP, altitude spikes, and GPS teleports with live interpolation, dual visual diff graphs, and 1-click default resets.
- **Smart Highlights & Jump/Airtime Detector:** Automatically bookmarks Top Speed, Max G-Force, Steepest Slope, Max Carving Lean (`GRAV`), and freefall Airtime Jumps (`<0.38G` + landing impact G) with 1-click `±5s` clip trimming.
- **20 Deeply Customizable Widgets + Custom Theme Builder:** 5 broadcast themes (`Red Bull Alpine`, `F1 Broadcast`, `Garmin Tactical`, `Minimal Glass`, `Cyber Neon`) + **`Personalitzat`** (persisted color/font/corner builder). Per-widget rotation, custom text/bg/accent colors, border radius/width, position lock (`🔒`), custom PNG/SVG logo upload, stopwatch custom start/stop timestamps, real-time GPS UTC clock, Snow/Bright-Sky Contrast Halo boost, and keyless Esri/OSM/OpenTopoMap basemaps.
- **6 Data Export Formats:** `GPX 1.1`, `CSV`, `JSON`, `GeoJSON`, `KML` (Google Earth 3D), and `MGJSON` (After Effects).

## Architecture & Development
See [AGENTS.md](AGENTS.md) for full architecture, file layout, verification commands, and UX design rules.

## License
MIT License — see [LICENSE](LICENSE).
