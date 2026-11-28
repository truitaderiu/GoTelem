# AGENTS.md — Guia d'Arquitectura i Manteniment de GoTelem Studio

Aquest document facilita la feina a **futures instàncies d'agents d'IA i desenvolupadors** que treballin en el repositori de **GoTelem Studio** (`https://truitaderiu.github.io/GoTelem/`).

---

## 1. Visió General del Projecte

**GoTelem Studio** és una alternativa open-source, gratuïta i local/web a *Telemetry Overlay* per extreure, reparar, visualitzar i superposar telemetria de càmeres **GoPro (Hero 5 – Hero 13)** sobre vídeo, amb motor de **Lents Digitals 8:7 en temps real (WebGL2)** i exportació accelerada per GPU (FFmpeg NVENC / AMF / QSV).

Funciona en **dos modes automàtics** sense duplicar codi:
1. **Mode Estudi Local GPU (`start_gotelem.py`):** servidor HTTP Python 3.12 (zero dependències externes) + FFmpeg NVENC per vídeos 4K/5.3K/8:7 HEVC amb àudio original intacte (`-c:a copy`), proxies fluids, cache local de tessel·les de mapa i exportació ProRes 4444 / WebM Alpha.
2. **Mode Web Autònom (GitHub Pages):** si `/api/info` retorna 404, activa automàticament `state.webMode = true`, carrega una demo interactiva dels Pirineus 8:7 (sense vídeos privats) i permet obrir qualsevol `.MP4` GoPro local directament al navegador amb `File.slice()` (zero-RAM, 100% privat).

---

## 2. Mapa de Fitxers

| Fitxer / Ruta | Responsabilitat principal |
| :--- | :--- |
| `start_gotelem.py`, `start_gotelem.bat` | Llançador local en 1 clic (`http://127.0.0.1:8765`). |
| `gotelem/mp4_gpmf.py` | Parser natiu d'àtoms MP4 (`moov/stco/co64/stts/stsz`) sense RAM + decodificador complet GPMF KLV (`GPS9`, `GPS5`, `ACCL`, `GYRO`, `GRAV`, `CORI`, `TMPC`, `ISOE`, `SHUT`, `WBAL`, `WNDM`, `AALP`, `SCEN`). |
| `gotelem/telemetry.py` | Diagnòstic i reparació GPS (Fix, DOP, teleports, pics d'altitud), detector automàtic de **Salts/Airtime** i **Moments Clau**, i exportadors (`GPX`, `CSV`, `JSON`, `GeoJSON`, `KML`, `MGJSON`). |
| `gotelem/lens_export.py` | Generador NumPy de taules LUT PGM 16-bit (`xmap`/`ymap`) per al filtre `remap` d'FFmpeg (paritat pixel-a-pixel amb el shader WebGL2). |
| `gotelem/video_engine.py` | Probing `ffprobe`, auto-detecció GPU (`h264_nvenc`/`hevc_nvenc`), generador de proxies curts GOP i compositor streaming FFmpeg. |
| `gotelem/server.py` | Servidor `ThreadingHTTPServer`, streaming `206 Partial Content`, proxy/cache CORS de mapes keyless (Esri/OSM/OpenTopo) i persistència de plantilles. |
| `web/index.html`, `web/styles.css` | Interfície NLE fosca (Topbar, 4 pestanyes esquerra `Widgets / Lent 8:7 / Plantilles / Moments`, Escenari central, Inspector dret contextual, Timeline multicanal i Modals). |
| `web/assets/logo.svg` | Logotip vectorial geomètric de GoTelem (barra superior i favicon). |
| `web/js/lens-webgl.js` | Shader fragment **WebGL2 GLSL ES 3.00** per a re-enquadrament 8:7 (`Wide`, `SuperView`, `HyperView`, `Linear`, `Linear + Horizon Lock 360°`, zoom/pan/tilt). |
| `web/js/gauges.js` | Motor WYSIWYG Canvas2D dels **20 widgets** (compartit entre preview i exportació) amb `clip()` estricte, `fitFontSize()`, halo contrast neu i propietats avançades. |
| `web/js/themes.js` | 5 temes broadcast + tema `custom` personalitzable, plantilles integrades i primitives de dibuix. |
| `web/js/timeline.js` | Línia de temps multicanal (Velocitat, Altitud, Força G, Salut GPS DOP) + Laboratori Visual Diff GPS (Cru vs Reparat). |
| `web/js/gpmf-browser.js` | Motor MP4/GPMF + processador + exportador 100% client-side per al Mode Web (GitHub Pages). |
| `web/js/app.js` | Estat central, historial Undo/Redo (50 passos), imant d'alineació, controls de lents i coordinador d'exportació. |
| `.github/workflows/deploy-pages.yml` | Desplegament automàtic de `web/` a GitHub Pages a cada `push` a `main`. |

---

## 3. Regles d'Or i Invariants de Disseny

1. **Norma d'or de UX:** les configuracions extra són sempre benvingudes, però les bàsiques van a primera vista i les avançades dins `<details class="adv-details">` perquè l'experiència simple continuï sent neta.
2. **Tots els paràmetres tècnics** (DOP, Fix, suavitzat, zoom, estirament, correcció fisheye, sync) han de tenir botó **`↺` (restablir per defecte)** i tooltip **`(?)`** explicatiu.
3. **Zero vídeos privats al repositori:** `.gitignore` bloqueja `*.mp4`, `*.mov`, `*.lrv`, `.gotelem_cache/` i `exports/`. Comproveu sempre `git status` abans de cada commit.
4. **Claus `localStorage` estables:**
   - `gotelem_patterns` — plantilles guardades en Mode Web.
   - `gotelem_custom_theme` — colors i tipografia del tema `custom`.
5. **Paritat Preview ↔ Export:** qualsevol canvi òptic a `web/js/lens-webgl.js` s'ha de reflectir idènticament a `gotelem/lens_export.py`; qualsevol canvi de widget a `web/js/gauges.js` s'aplica automàticament a tots dos entorns.
6. **Mapes sense API Key:** utilitzeu només proveïdors oberts/keyless verificats (`Esri World Imagery`, `Esri Dark Gray`, `Esri Light Gray`, `Esri Topo`, `OpenTopoMap`, `OpenStreetMap`). Mai CartoDB sense clau.
