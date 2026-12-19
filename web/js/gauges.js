// GoTelem 20-Widget Pro Broadcast Canvas2D Telemetry Engine (v2 — Aspect-Safe & Full Settings)
// Shared identically between real-time browser preview and FFmpeg PNG export!

import {
  THEMES,
  buildActiveTheme,
  UNIT_SYSTEMS,
  formatDistance,
  formatTimeMMSS,
  speedColor,
  sampleTelemetryAt,
  peakSoFar,
  minMaxSoFar,
  drawWidgetPlate,
  drawHaloText,
  fitFontSize,
  roundedOrChamferPath,
} from "./themes.js?v=314";
import { PISTE_DIFFICULTY, samplePisteAt } from "./ski-pistes.js?v=314";

const logoBitmapCache = new Map();
function getCustomLogoImage(dataUrl) {
  if (!dataUrl) return null;
  let rec = logoBitmapCache.get(dataUrl);
  if (rec) return rec.loaded ? rec.img : null;
  const img = new Image();
  rec = { img, loaded: false };
  logoBitmapCache.set(dataUrl, rec);
  img.onload = () => { rec.loaded = true; if (tileLoadedCallback) tileLoadedCallback(); };
  img.src = dataUrl;
  return null;
}

// ---- CORS-Safe Cached Map Tile Loader (Local Proxy OR Direct Keyless Esri/OSM for GitHub Pages) ----
const tileImageCache = new Map();
let tileLoadedCallback = null;
let directTileMode = false;
let tileLoadVersion = 0;
const minimapStaticCache = new Map();

const DIRECT_TILE_URLS = {
  satellite: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
  dark: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
  light: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
  voyager: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
  topo: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${z}/${y}/${x}`,
  opentopo: (z, x, y) => `https://a.tile.opentopomap.org/${z}/${x}/${y}.png`,
  osm: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
};

export function setTileLoadedCallback(cb) {
  tileLoadedCallback = cb;
}

export function setDirectTileMode(enabled) {
  directTileMode = Boolean(enabled);
}

function getTileUrl(style, z, x, y) {
  if (directTileMode) {
    const fn = DIRECT_TILE_URLS[style] || DIRECT_TILE_URLS.dark;
    return fn(z, x, y);
  }
  return `/api/tiles/${style}/${z}/${x}/${y}.png`;
}

function getTileImage(style, z, x, y) {
  const maxTile = 1 << z;
  const wx = ((x % maxTile) + maxTile) % maxTile;
  if (y < 0 || y >= maxTile) return null;
  const key = `${directTileMode ? "d" : "p"}/${style}/${z}/${wx}/${y}`;
  const entry = tileImageCache.get(key);
  if (entry) return entry.loaded ? entry.img : null;

  const img = new Image();
  img.crossOrigin = "anonymous";
  const record = { img, loaded: false, failed: false };
  tileImageCache.set(key, record);
  img.onload = () => {
    record.loaded = true;
    tileLoadVersion++;
    if (tileLoadedCallback) tileLoadedCallback();
  };
  img.onerror = () => {
    record.failed = true;
  };
  img.src = getTileUrl(style, z, wx, y);
  return null;
}

export async function prewarmMapTiles(widgets, telemetry) {
  const bounds = telemetry?.bounds;
  if (!bounds) return;
  const mapWidgets = widgets.filter((w) => w.type === "gps_minimap" && (w.props?.mapStyle || "dark") !== "none");
  if (!mapWidgets.length) return;

  const promises = [];
  for (const w of mapWidgets) {
    const style = w.props?.mapStyle || "dark";
    const { z, minTx, maxTx, minTy, maxTy } = computeTileBounds(bounds, 360, 360);
    const maxTile = 1 << z;
    for (let tx = minTx; tx <= maxTx; tx++) {
      const wx = ((tx % maxTile) + maxTile) % maxTile;
      for (let ty = minTy; ty <= maxTy; ty++) {
        if (ty < 0 || ty >= maxTile) continue;
        const key = `${directTileMode ? "d" : "p"}/${style}/${z}/${wx}/${ty}`;
        if (tileImageCache.get(key)?.loaded) continue;
        promises.push(
          new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = "anonymous";
            const rec = { img, loaded: false, failed: false };
            tileImageCache.set(key, rec);
            const done = () => resolve();
            img.onload = () => { rec.loaded = true; tileLoadVersion++; done(); };
            img.onerror = () => { rec.failed = true; done(); };
            img.src = getTileUrl(style, z, wx, ty);
            setTimeout(done, 2500);
          })
        );
      }
    }
  }
  await Promise.all(promises);
}

function latLonToTileFloat(lat, lon, z) {
  const n = 1 << z;
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, Number(lat) || 0));
  const latRad = (clampedLat * Math.PI) / 180;
  const x = (((Number(lon) || 0) + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

function computeTileBounds(bounds, w, h) {
  const padLat = Math.max(0.0008, (bounds.max_lat - bounds.min_lat) * 0.25);
  const padLon = Math.max(0.0008, (bounds.max_lon - bounds.min_lon) * 0.25);
  const minLat = bounds.min_lat - padLat;
  const maxLat = bounds.max_lat + padLat;
  const minLon = bounds.min_lon - padLon;
  const maxLon = bounds.max_lon + padLon;

  let z = 16;
  for (; z >= 6; z--) {
    const tl = latLonToTileFloat(maxLat, minLon, z);
    const br = latLonToTileFloat(minLat, maxLon, z);
    const pxW = (br.x - tl.x) * 256;
    const pxH = (br.y - tl.y) * 256;
    if (pxW <= w * 1.15 && pxH <= h * 1.15) break;
  }
  const tl = latLonToTileFloat(maxLat, minLon, z);
  const br = latLonToTileFloat(minLat, maxLon, z);
  const cx = (tl.x + br.x) * 0.5;
  const cy = (tl.y + br.y) * 0.5;
  const halfX = Math.ceil(w / 512) + 1;
  const halfY = Math.ceil(h / 512) + 1;
  return {
    z, cx, cy,
    minTx: Math.floor(cx) - halfX,
    maxTx: Math.floor(cx) + halfX,
    minTy: Math.floor(cy) - halfY,
    maxTy: Math.floor(cy) + halfY,
  };
}

// ---- Widget Catalog (20 Widgets across 5 Categories, full default properties) ----

export const WIDGET_CATALOG = [
  // A. Speed & Motion
  { type: "speed_arc", cat: "catSpeed", icon: "🏎️", name_ca: "Velocímetre Arc", name_en: "Speedometer Arc", defW: 0.21, defH: 0.27, defProps: { style: "segmented", showPeak: true, showTicks: true, maxScale: 0, redlinePct: 82, backdrop: "card" } },
  { type: "speed_bar", cat: "catSpeed", icon: "📊", name_ca: "Barra Velocitat RPM", name_en: "Speed LED Bar", defW: 0.34, defH: 0.10, defProps: { segments: 26, showMax: true, skewBars: true, maxScale: 0, backdrop: "card" } },
  { type: "speed_digital", cat: "catSpeed", icon: "⚡", name_ca: "Velocitat Digital", name_en: "Digital Speed", defW: 0.19, defH: 0.21, defProps: { decimals: 1, showPeakAvg: true, showDeltaArrow: true, label: "SPEED", backdrop: "card" } },

  // B. Navigation, Maps & Elevation
  { type: "gps_minimap", cat: "catNav", icon: "🗺️", name_ca: "Mapa GPS / Satèl·lit", name_en: "GPS Mini-Map", defW: 0.22, defH: 0.27, defProps: { mapStyle: "satellite", colorBy: "speed", shape: "rounded", lineWidth: 3.5, showStartEnd: true, showNorth: true, backdrop: "card" } },
  { type: "elevation_profile", cat: "catNav", icon: "⛰️", name_ca: "Perfil d'Altitud", name_en: "Elevation Profile", defW: 0.44, defH: 0.16, defProps: { colorByGrade: true, showMinMax: true, showGrid: true, fillOpacity: 0.36, backdrop: "card" } },
  { type: "altimeter", cat: "catNav", icon: "🛫", name_ca: "Altímetre (Cinta/Dial)", name_en: "Altimeter Tape/Dial", defW: 0.12, defH: 0.28, defProps: { variant: "tape", stepUnit: 50, reference: "asl", backdrop: "card" } },
  { type: "vsi_gauge", cat: "catNav", icon: "↕️", name_ca: "Velocitat Vertical", name_en: "Vertical Speed VSI", defW: 0.11, defH: 0.28, defProps: { maxVsi: 15, unitMode: "ms", backdrop: "card" } },
  { type: "odometer", cat: "catNav", icon: "📏", name_ca: "Distància i Desnivell", name_en: "Distance & Drop", defW: 0.25, defH: 0.11, defProps: { showDist: true, showDeltaAlt: true, showAlt: true, backdrop: "card" } },
  { type: "compass_tape", cat: "catNav", icon: "🧭", name_ca: "Brúixola Aèria", name_en: "Compass Tape", defW: 0.38, defH: 0.085, defProps: { fovDegrees: 120, showDegrees: true, showCardinals: true, backdrop: "card" } },
  { type: "ski_piste", cat: "catNav", icon: "🎿", name_ca: "Pista d'Esquí (Beta)", name_en: "Ski Piste Sign (Beta)", defW: 0.25, defH: 0.105, defProps: { showDifficulty: true, showRef: true, minHoldSec: 4.0, offPisteLabel: "FORA PISTA", manualName: "", backdrop: "card" } },

  // C. Dynamics, Carving & G-Force
  { type: "gforce_ball", cat: "catDynamics", icon: "🎯", name_ca: "Bola Forces G (2D)", name_en: "2D G-Force Ball", defW: 0.21, defH: 0.26, defProps: { maxG: 2.0, trailSec: 1.2, showPeak: true, showCrosshair: true, backdrop: "card" } },
  { type: "gforce_bars", cat: "catDynamics", icon: "🚦", name_ca: "Barres Fre / Accel G", name_en: "G-Force Split Bars", defW: 0.22, defH: 0.15, defProps: { maxG: 2.0, showNumeric: true, showVertical: false, backdrop: "card" } },
  { type: "lean_horizon", cat: "catDynamics", icon: "⛷️", name_ca: "Inclinació / Carving", name_en: "Lean / Carving Angle", defW: 0.22, defH: 0.25, defProps: { zeroOffsetDeg: 0, maxAngle: 60, showPeakAngles: true, backdrop: "card" } },
  { type: "slope_ramp", cat: "catDynamics", icon: "📐", name_ca: "Pendent % i Rampa", name_en: "Slope / Grade Ramp", defW: 0.165, defH: 0.15, defProps: { skiDifficultyDot: true, showDegrees: true, showLabel: false, backdrop: "card" } },

  // D. Graphs, Tricks & Highlights
  { type: "sparkline_hud", cat: "catGraphs", icon: "📈", name_ca: "Gràfic en Directe", name_en: "Live Sparkline HUD", defW: 0.26, defH: 0.15, defProps: { channel1: "speed", channel2: "g", windowSec: 15, showGrid: true, backdrop: "card" } },
  { type: "jump_airtime", cat: "catGraphs", icon: "🚀", name_ca: "Salts i Airtime", name_en: "Jump & Airtime", defW: 0.26, defH: 0.10, defProps: { autoHideWhenIdle: false, holdSec: 4.0, showLandingG: true, backdrop: "card" } },
  { type: "moment_callout", cat: "catGraphs", icon: "🔥", name_ca: "Avisos de Rècord", name_en: "Peak Moment Callout", defW: 0.28, defH: 0.095, defProps: { durationSec: 3.0, showTopSpeed: true, showMaxG: true, showJump: true, showSlope: true, backdrop: "card" } },

  // E. Camera & Broadcast
  { type: "camera_meta", cat: "catBroadcast", icon: "📷", name_ca: "Metadades GoPro", name_en: "GoPro Camera Pill", defW: 0.56, defH: 0.044, defProps: { showModel: true, showIso: true, showShutter: true, showTemp: true, showGps: true, showScene: true, backdrop: "card" } },
  { type: "time_stopwatch", cat: "catBroadcast", icon: "⏱️", name_ca: "Rellotge GPS i Crono", name_en: "GPS Clock & Stopwatch", defW: 0.23, defH: 0.11, defProps: { mode: "both", useTrim: true, startSec: 0, stopSec: 0, showDate: true, showMs: true, tzOffsetHours: 2, backdrop: "card" } },
  { type: "lower_third", cat: "catBroadcast", icon: "📺", name_ca: "Barra Broadcast TV", name_en: "Broadcast Lower-3rd", defW: 0.94, defH: 0.072, defProps: { title: "GOTELEM STUDIO", subtitle: "LIVE TELEMETRY", showSpeed: true, showAlt: true, showSlope: true, showG: true, showDist: true, showTime: true, backdrop: "card" } },
  { type: "title_badge", cat: "catBroadcast", icon: "🏷️", name_ca: "Títol / Ubicació", name_en: "Title / Location Badge", defW: 0.25, defH: 0.11, defProps: { title: "BOÍ TAÜLL", subtitle: "GOPRO HERO 11 BLACK", showLiveCoords: true, align: "left", backdrop: "card" } },
];

export function getCatalogItem(type) {
  return WIDGET_CATALOG.find((c) => c.type === type);
}

// ---- Master Frame Renderer ----

export function renderHudFrame(ctx, canvasW, canvasH, state, videoTimeSec) {
  ctx.clearRect(0, 0, canvasW, canvasH);
  const telemetry = state.telemetry;
  if (!telemetry || !state.widgets?.length) return;

  const tSync = videoTimeSec + (state.global.timeSyncMs || 0) / 1000;
  const smp = sampleTelemetryAt(telemetry, tSync);
  if (!smp) return;

  const baseTheme = buildActiveTheme(state.themeId, state.customTheme, state.global);
  const units = UNIT_SYSTEMS[state.global.unitSystem || "metric"] || UNIT_SYSTEMS.metric;
  const snowBoost = Math.max(0, Math.min(1, state.global.snowBoost ?? 0.55));

  const renderCtx = {
    telemetry,
    smp,
    t: tSync,
    videoTime: videoTimeSec,
    trimStart: state.trimStart || 0,
    trimEnd: state.trimEnd || telemetry.duration_s || 0,
    segments: state.segments || null,
    units,
    unitSystem: state.global.unitSystem || "metric",
    lang: state.lang || "ca",
    pistesLoading: Boolean(state.pistesLoading),
    halo: snowBoost,
    snowBoost,
    theme: baseTheme,
  };

  for (const widget of state.widgets) {
    if (widget.visible === false) continue;
    const x = widget.x * canvasW;
    const y = widget.y * canvasH;
    const w = Math.max(36, widget.w * canvasW);
    const h = Math.max(22, widget.h * canvasH);
    const props = widget.props || {};
    const useGlobal = Boolean(state.global.forceGlobalAccent && state.global.accentOverride);
    const accent = useGlobal ? baseTheme.accent : (props.accentColor || baseTheme.accent);
    const textCol = props.textColor || baseTheme.text;
    const theme = { ...baseTheme, accent, text: textCol };
    const rotRad = ((Number(props.rotationDeg) || 0) * Math.PI) / 180;
    const fontScale = Math.max(0.6, Math.min(1.6, Number(props.fontScale) || 1.0));

    ctx.save();
    ctx.globalAlpha = (state.global.opacity ?? 1.0) * (widget.opacity ?? 1.0);
    if (Math.abs(rotRad) > 0.001) {
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate(rotRad);
      ctx.translate(-w / 2, -h / 2);
    } else {
      ctx.translate(x, y);
    }

    const fn = RENDERERS[widget.type];
    if (fn) {
      fn(ctx, w, h, { ...renderCtx, theme, props, accent, fontScale });
    }
    ctx.restore();
  }
}

function clipInsidePlate(ctx, w, h, theme, opts = null) {
  const sc = Math.min(w, h) / 200;
  const hasCustomR = opts && opts.borderRadius !== undefined && opts.borderRadius !== null;
  const radius = hasCustomR ? Number(opts.borderRadius) : theme.radius * Math.max(0.45, Math.min(1.5, sc));
  const chamfer = hasCustomR ? 0 : theme.chamfer * Math.max(0.45, Math.min(1.5, sc));
  roundedOrChamferPath(ctx, 0, 0, w, h, radius, chamfer);
  ctx.clip();
}

// =========================================================================
// ALL 20 ASPECT-SAFE, FULLY CONFIGURABLE CANVAS2D WIDGET RENDERERS
// =========================================================================

const RENDERERS = {
  // 1. Speedometer Arc
  speed_arc(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const dim = Math.min(w, h);
    const sc = dim / 200;
    const cx = w * 0.5;
    const cy = h * 0.54;
    const r = Math.max(14, dim * 0.39);
    const spd = smp.speed_kmh * units.speedFactor;
    const rawMax = (telemetry.stats?.max_speed_kmh || 80) * units.speedFactor;
    const maxScale = props.maxScale > 0 ? props.maxScale : Math.max(30, Math.ceil((rawMax * 1.15) / 20) * 20);
    const ratio = Math.max(0, Math.min(1, spd / maxScale));
    const redFrac = Math.max(0.5, Math.min(0.98, (props.redlinePct ?? 82) / 100));

    const startA = Math.PI * 0.78;
    const sweep = Math.PI * 1.44;
    const endA = startA + sweep;
    const arcW = Math.max(4, Math.min(r * 0.24, 13 * sc));

    ctx.save();
    if (props.style !== "smooth") {
      const segs = dim < 90 ? 16 : 28;
      const gap = 0.022;
      const segSpan = (sweep - gap * (segs - 1)) / segs;
      const activeSegs = Math.round(ratio * segs);
      for (let i = 0; i < segs; i++) {
        const a0 = startA + i * (segSpan + gap);
        const a1 = a0 + segSpan;
        const frac = i / Math.max(1, segs - 1);
        ctx.beginPath();
        ctx.arc(cx, cy, r, a0, a1);
        ctx.lineWidth = arcW;
        ctx.lineCap = "butt";
        if (i < activeSegs) {
          ctx.strokeStyle = frac >= redFrac ? theme.danger : frac >= redFrac - 0.2 ? theme.warn : theme.accent;
          if (theme.glow) { ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = theme.glow; }
        } else {
          ctx.shadowBlur = 0;
          ctx.strokeStyle = "rgba(255,255,255,0.14)";
        }
        ctx.stroke();
      }
    } else {
      ctx.beginPath();
      ctx.arc(cx, cy, r, startA, endA);
      ctx.lineWidth = arcW;
      ctx.lineCap = "round";
      ctx.strokeStyle = "rgba(255,255,255,0.14)";
      ctx.stroke();

      const grad = ctx.createLinearGradient(cx - r, cy, cx + r, cy);
      grad.addColorStop(0, theme.accent3 || theme.accent);
      grad.addColorStop(0.65, theme.accent);
      grad.addColorStop(1, theme.danger);
      ctx.beginPath();
      ctx.arc(cx, cy, r, startA, startA + sweep * ratio);
      ctx.strokeStyle = grad;
      if (theme.glow) { ctx.shadowColor = theme.accent; ctx.shadowBlur = theme.glow; }
      ctx.stroke();
    }
    ctx.restore();

    if (props.showTicks !== false && dim >= 95) {
      const tickCount = 5;
      for (let i = 0; i <= tickCount; i++) {
        const f = i / tickCount;
        const a = startA + sweep * f;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * (r - arcW * 0.9), cy + Math.sin(a) * (r - arcW * 0.9));
        ctx.lineTo(cx + Math.cos(a) * (r - arcW * 0.48), cy + Math.sin(a) * (r - arcW * 0.48));
        ctx.strokeStyle = "rgba(255,255,255,0.45)";
        ctx.lineWidth = Math.max(1, 1.4 * sc);
        ctx.stroke();
        if (dim >= 125) {
          const lx = cx + Math.cos(a) * (r - arcW * 1.5);
          const ly = cy + Math.sin(a) * (r - arcW * 1.5);
          drawHaloText(ctx, String(Math.round(maxScale * f)), lx, ly, {
            color: theme.muted,
            font: `600 ${Math.max(7.5, 9.5 * sc)}px ${theme.fontMono}`,
            align: "center",
            baseline: "middle",
            halo: halo * 0.5,
          });
        }
      }
    }

    if (props.showPeak !== false) {
      const peakSpd = peakSoFar(telemetry, smp.index, "speed_kmh") * units.speedFactor;
      const pRatio = Math.max(0, Math.min(1, peakSpd / maxScale));
      const pa = startA + sweep * pRatio;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(pa) * (r - arcW * 0.65), cy + Math.sin(pa) * (r - arcW * 0.65));
      ctx.lineTo(cx + Math.cos(pa) * (r + arcW * 0.72), cy + Math.sin(pa) * (r + arcW * 0.72));
      ctx.strokeStyle = theme.accent2 || "#ff3b5c";
      ctx.lineWidth = Math.max(1.8, 2.8 * sc);
      ctx.stroke();

      if (dim >= 85) {
        const peakTxt = `MAX ${peakSpd.toFixed(0)}`;
        const pf = fitFontSize(ctx, peakTxt, r * 1.3, 11.5 * sc, 7, "700", theme.fontMono);
        drawHaloText(ctx, peakTxt, cx, Math.min(h - pf * 0.8, cy + r * 0.86), {
          color: theme.accent2 || theme.accent,
          font: `700 ${pf}px ${theme.fontMono}`,
          align: "center",
          baseline: "middle",
          halo,
        });
      }
    }

    const spdTxt = spd.toFixed(0);
    const numF = fitFontSize(ctx, spdTxt, r * 1.25, 50 * sc, 14, "800", theme.fontDisplay);
    drawHaloText(ctx, spdTxt, cx, cy - numF * 0.06, {
      color: theme.text,
      font: `800 ${numF}px ${theme.fontDisplay}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    const unitF = fitFontSize(ctx, units.speedUnit, r * 1.1, 12.5 * sc, 7, "700", theme.fontUi);
    drawHaloText(ctx, units.speedUnit, cx, cy + numF * 0.56, {
      color: theme.accent,
      font: `700 ${unitF}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    ctx.restore();
  },

  // 2. Speedometer Linear Bar
  speed_bar(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const padX = Math.max(8, Math.min(16, w * 0.04));
    const padY = Math.max(5, h * 0.1);
    const spd = smp.speed_kmh * units.speedFactor;
    const peakSpd = peakSoFar(telemetry, smp.index, "speed_kmh") * units.speedFactor;
    const rawMax = (telemetry.stats?.max_speed_kmh || 80) * units.speedFactor;
    const maxScale = props.maxScale > 0 ? props.maxScale : Math.max(30, Math.ceil((rawMax * 1.15) / 20) * 20);
    const ratio = Math.max(0, Math.min(1, spd / maxScale));

    const topRowH = h * 0.48;
    const valStr = `${spd.toFixed(1)} ${units.speedUnit}`;
    const maxStr = props.showMax !== false ? `MAX ${peakSpd.toFixed(0)}` : "";
    const leftMaxW = maxStr ? (w - padX * 2) * 0.66 : (w - padX * 2);
    const valF = fitFontSize(ctx, valStr, leftMaxW, topRowH * 0.72, 10, "800", theme.fontDisplay);
    drawHaloText(ctx, valStr, padX, padY + topRowH * 0.44, {
      color: theme.text,
      font: `800 ${valF}px ${theme.fontDisplay}`,
      baseline: "middle",
      halo,
    });
    if (maxStr) {
      const mF = fitFontSize(ctx, maxStr, (w - padX * 2) * 0.32, topRowH * 0.42, 8, "700", theme.fontMono);
      drawHaloText(ctx, maxStr, w - padX, padY + topRowH * 0.48, {
        color: theme.muted,
        font: `700 ${mF}px ${theme.fontMono}`,
        align: "right",
        baseline: "middle",
        halo,
      });
    }

    const bx = padX;
    const by = h * 0.56;
    const bw = Math.max(20, w - padX * 2);
    const bh = Math.max(6, h * 0.30);
    const segs = Math.max(8, Math.min(40, props.segments || 26));
    const gap = Math.max(1.5, Math.min(4, bw * 0.008));
    const skew = props.skewBars !== false ? Math.min(5, bh * 0.3) : 0;
    const segW = Math.max(2, (bw - skew - gap * (segs - 1)) / segs);
    const active = Math.round(ratio * segs);

    for (let i = 0; i < segs; i++) {
      const sx = bx + i * (segW + gap);
      const frac = i / Math.max(1, segs - 1);
      ctx.beginPath();
      ctx.moveTo(sx + skew, by);
      ctx.lineTo(sx + segW + skew, by);
      ctx.lineTo(sx + segW, by + bh);
      ctx.lineTo(sx, by + bh);
      ctx.closePath();
      ctx.fillStyle =
        i < active
          ? frac > 0.82 ? theme.danger : frac > 0.6 ? theme.warn : theme.accent
          : "rgba(255,255,255,0.13)";
      ctx.fill();
    }

    const px = bx + Math.min(1, peakSpd / maxScale) * bw;
    ctx.fillStyle = theme.accent2 || "#ff3b5c";
    ctx.fillRect(px - 1.5, by - 2, 3, bh + 4);
    ctx.restore();
  },

  // 3. Digital Speed + Peak
  speed_digital(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, Math.min(w, h) * 0.08);
    const spd = smp.speed_kmh * units.speedFactor;
    const peakSpd = peakSoFar(telemetry, smp.index, "speed_kmh") * units.speedFactor;
    const dec = props.decimals ?? 1;
    const showFooter = props.showPeakAvg !== false && h >= 72;

    if (props.showDeltaArrow !== false) {
      const pts = telemetry.points;
      const prev = pts[Math.max(0, smp.index - 3)];
      const dv = prev ? smp.speed_kmh - prev.speed_kmh : 0;
      if (Math.abs(dv) > 1.2) {
        drawHaloText(ctx, dv > 0 ? "▲" : "▼", w - pad, pad + 6, {
          color: dv > 0 ? theme.good : theme.danger,
          font: `800 ${Math.max(9, Math.min(15, h * 0.11))}px sans-serif`,
          align: "right",
          baseline: "middle",
          halo,
        });
      }
    }

    const lblF = fitFontSize(ctx, props.label || "SPEED", w * 0.65, h * 0.09, 8, "700", theme.fontUi);
    drawHaloText(ctx, (props.label || "SPEED").toUpperCase(), pad, pad + lblF * 0.5, {
      color: theme.muted,
      font: `700 ${lblF}px ${theme.fontUi}`,
      baseline: "middle",
      halo,
    });

    const valStr = spd.toFixed(dec);
    const valF = fitFontSize(ctx, valStr, w - pad * 2, h * (showFooter ? 0.42 : 0.56), 14, "800", theme.fontDisplay);
    drawHaloText(ctx, valStr, w * 0.5, h * (showFooter ? 0.44 : 0.52), {
      color: theme.text,
      font: `800 ${valF}px ${theme.fontDisplay}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    const uF = fitFontSize(ctx, units.speedUnit, w * 0.8, h * 0.11, 8, "700", theme.fontUi);
    drawHaloText(ctx, units.speedUnit, w * 0.5, h * (showFooter ? 0.69 : 0.82), {
      color: theme.accent,
      font: `700 ${uF}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    if (showFooter) {
      ctx.strokeStyle = "rgba(255,255,255,0.14)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad, h * 0.80);
      ctx.lineTo(w - pad, h * 0.80);
      ctx.stroke();

      const avg = (telemetry.stats?.avg_speed_kmh || 0) * units.speedFactor;
      const footF = fitFontSize(ctx, `MAX ${peakSpd.toFixed(0)}`, (w - pad * 2) * 0.48, h * 0.095, 7.5, "700", theme.fontMono);
      drawHaloText(ctx, `MAX ${peakSpd.toFixed(0)}`, pad, h * 0.90, {
        color: theme.muted,
        font: `700 ${footF}px ${theme.fontMono}`,
        baseline: "middle",
        halo,
      });
      drawHaloText(ctx, `AVG ${avg.toFixed(0)}`, w - pad, h * 0.90, {
        color: theme.muted,
        font: `700 ${footF}px ${theme.fontMono}`,
        align: "right",
        baseline: "middle",
        halo,
      });
    }
    ctx.restore();
  },

  // 4. GPS Mini-Map
  gps_minimap(ctx, w, h, rc) {
    const { smp, telemetry, theme, props, halo, snowBoost } = rc;
    const pts = telemetry.points;
    const bounds = telemetry.bounds;
    const dim = Math.min(w, h);
    const sc = dim / 200;
    const mapStyle = props.mapStyle || "satellite";
    const isCircle = props.shape === "circle";

    ctx.save();
    if (isCircle) {
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, dim / 2, 0, Math.PI * 2);
      ctx.closePath();
      if ((props.backdrop || "card") !== "floating") {
        ctx.fillStyle = theme.bg;
        ctx.fill();
      }
      ctx.clip();
    } else {
      drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
      clipInsidePlate(ctx, w, h, theme, props);
    }

    if (!bounds || !pts.length) {
      drawHaloText(ctx, "NO GPS", w / 2, h / 2, { color: theme.muted, align: "center", baseline: "middle", halo });
      ctx.restore();
      return;
    }

    const maxSpd = Math.max(10, telemetry.stats?.max_speed_kmh || 60);
    const minAlt = telemetry.stats?.min_alt_m || 0;
    const altSpan = Math.max(1, (telemetry.stats?.max_alt_m || 1) - minAlt);
    const step = Math.max(1, Math.floor(pts.length / 260));
    const colorBy = props.colorBy || "speed";
    const lw = Math.max(1.5, (props.lineWidth ?? 3.5) * Math.max(0.55, sc));
    const rw = Math.max(2, Math.round(w));
    const rh = Math.max(2, Math.round(h));

    // Cache static basemap + projected track coordinates + dimmed base track offscreen (~20x faster at 60fps & 4K export!)
    const cacheKey = `${rw}x${rh}_${mapStyle}_${colorBy}_${lw.toFixed(1)}_${theme.accent}_${props.showStartEnd !== false}_${tileLoadVersion}_${pts.length}`;
    let cached = minimapStaticCache.get(cacheKey);
    if (!cached || cached.telRef !== telemetry) {
      if (minimapStaticCache.size > 16) minimapStaticCache.clear();
      const bgC = document.createElement("canvas");
      bgC.width = rw;
      bgC.height = rh;
      const bctx = bgC.getContext("2d");

      let projFn;
      if (mapStyle !== "none") {
        const tb = computeTileBounds(bounds, rw, rh);
        const scale = 256;
        for (let tx = tb.minTx; tx <= tb.maxTx; tx++) {
          for (let ty = tb.minTy; ty <= tb.maxTy; ty++) {
            const img = getTileImage(mapStyle, tb.z, tx, ty);
            if (img) {
              const dx = rw / 2 + (tx - tb.cx) * scale;
              const dy = rh / 2 + (ty - tb.cy) * scale;
              bctx.drawImage(img, Math.floor(dx), Math.floor(dy), scale + 1, scale + 1);
            }
          }
        }
        bctx.fillStyle = mapStyle === "satellite" ? "rgba(5, 10, 20, 0.22)" : "rgba(5, 10, 20, 0.10)";
        bctx.fillRect(0, 0, rw, rh);
        projFn = (lat, lon) => {
          const tf = latLonToTileFloat(lat, lon, tb.z);
          return { x: rw / 2 + (tf.x - tb.cx) * scale, y: rh / 2 + (tf.y - tb.cy) * scale };
        };
      } else {
        const cosLat = Math.cos(((bounds.min_lat + bounds.max_lat) * 0.5 * Math.PI) / 180);
        const spanLon = Math.max(0.0002, (bounds.max_lon - bounds.min_lon) * cosLat);
        const spanLat = Math.max(0.0002, bounds.max_lat - bounds.min_lat);
        const pad = dim * 0.14;
        const k = Math.min((rw - pad * 2) / spanLon, (rh - pad * 2) / spanLat);
        const midLon = (bounds.min_lon + bounds.max_lon) * 0.5;
        const midLat = (bounds.min_lat + bounds.max_lat) * 0.5;
        projFn = (lat, lon) => ({ x: rw / 2 + (lon - midLon) * cosLat * k, y: rh / 2 - (lat - midLat) * k });
      }

      // Pre-project sampled polyline once
      const poly = [];
      for (let i = 0; i < pts.length; i += step) {
        const p = projFn(pts[i].lat, pts[i].lon);
        let col = theme.accent;
        if (colorBy === "speed") col = speedColor(pts[i].speed_kmh / maxSpd);
        else if (colorBy === "altitude") col = speedColor((pts[i].alt - minAlt) / altSpan);
        poly.push({ idx: i, x: p.x, y: p.y, col });
      }

      // Draw black casing + dimmed full track onto cached layer
      bctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        if (i === 0) bctx.moveTo(poly[i].x, poly[i].y);
        else bctx.lineTo(poly[i].x, poly[i].y);
      }
      bctx.strokeStyle = "rgba(0,0,0,0.75)";
      bctx.lineWidth = lw + 2.6;
      bctx.lineCap = "round";
      bctx.lineJoin = "round";
      bctx.stroke();

      bctx.globalAlpha = 0.40;
      bctx.lineWidth = lw;
      for (let i = 1; i < poly.length; i++) {
        bctx.beginPath();
        bctx.moveTo(poly[i - 1].x, poly[i - 1].y);
        bctx.lineTo(poly[i].x, poly[i].y);
        bctx.strokeStyle = poly[i].col;
        bctx.stroke();
      }
      bctx.globalAlpha = 1.0;

      if (props.showStartEnd !== false && poly.length) {
        const pStart = poly[0];
        const pEnd = poly[poly.length - 1];
        const pr = Math.max(2.5, 4 * sc);
        bctx.fillStyle = "#00e676";
        bctx.beginPath(); bctx.arc(pStart.x, pStart.y, pr, 0, Math.PI * 2); bctx.fill();
        bctx.fillStyle = "#ff3b5c";
        bctx.beginPath(); bctx.arc(pEnd.x, pEnd.y, pr, 0, Math.PI * 2); bctx.fill();
      }

      cached = { canvas: bgC, projFn, poly, telRef: telemetry };
      minimapStaticCache.set(cacheKey, cached);
    }

    // 1 fast blit for entire basemap + track casing + dimmed track
    ctx.drawImage(cached.canvas, 0, 0, w, h);

    // Draw only the active (completed) track segments brightly
    const poly = cached.poly;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = lw;
    for (let i = 1; i < poly.length && poly[i].idx <= smp.index; i++) {
      ctx.beginPath();
      ctx.moveTo(poly[i - 1].x, poly[i - 1].y);
      ctx.lineTo(poly[i].x, poly[i].y);
      ctx.strokeStyle = poly[i].col;
      ctx.stroke();
    }

    const cur = cached.projFn(smp.lat, smp.lon);
    ctx.save();
    ctx.translate(cur.x, cur.y);
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(6, 11 * sc), 0, Math.PI * 2);
    ctx.fillStyle = "rgba(0, 210, 255, 0.28)";
    ctx.fill();
    ctx.rotate((smp.heading * Math.PI) / 180);
    const sz = Math.max(4.5, 8 * sc);
    ctx.beginPath();
    ctx.moveTo(0, -sz * 1.2);
    ctx.lineTo(sz * 0.85, sz * 0.9);
    ctx.lineTo(0, sz * 0.4);
    ctx.lineTo(-sz * 0.85, sz * 0.9);
    ctx.closePath();
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#000";
    ctx.lineWidth = Math.max(1.1, 1.7 * sc);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    if (props.showNorth !== false) {
      drawHaloText(ctx, "N", w - 12 * Math.max(0.7, sc), 13 * Math.max(0.7, sc), {
        color: "#ffffff",
        font: `800 ${Math.max(8.5, 11 * sc)}px ${theme.fontMono}`,
        align: "center",
        baseline: "middle",
        halo,
      });
    }
    ctx.restore();

    if (isCircle) {
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, dim / 2 - 1, 0, Math.PI * 2);
      ctx.strokeStyle = theme.border;
      ctx.lineWidth = Math.max(1.5, 2 * sc);
      ctx.stroke();
    }
  },

  // 5. Elevation Profile Area Chart
  elevation_profile(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);
    const pts = telemetry.points;
    if (!pts.length) { ctx.restore(); return; }

    const padX = Math.max(8, w * 0.03);
    const hdrH = Math.max(18, Math.min(30, h * 0.28));
    const padB = Math.max(8, h * 0.1);
    const gw = Math.max(16, w - padX * 2);
    const gh = Math.max(14, h - hdrH - padB);

    const minA = telemetry.stats?.min_alt_m ?? 0;
    const maxA = telemetry.stats?.max_alt_m ?? 100;
    const spanA = Math.max(5, maxA - minA);
    const step = Math.max(1, Math.floor(pts.length / 200));

    const curStr = `ALT ${Math.round(smp.alt * units.altFactor)} ${units.altUnit}`;
    const rangeStr = props.showMinMax !== false ? `${Math.round(minA * units.altFactor)}–${Math.round(maxA * units.altFactor)}${units.altUnit}` : "";
    const hf = fitFontSize(ctx, curStr, gw * (rangeStr ? 0.56 : 0.95), hdrH * 0.55, 8.5, "800", theme.fontMono);
    drawHaloText(ctx, curStr, padX, hdrH * 0.52, {
      color: theme.text,
      font: `800 ${hf}px ${theme.fontMono}`,
      baseline: "middle",
      halo,
    });
    if (rangeStr) {
      const rf = fitFontSize(ctx, rangeStr, gw * 0.4, hdrH * 0.42, 7.5, "600", theme.fontMono);
      drawHaloText(ctx, rangeStr, w - padX, hdrH * 0.52, {
        color: theme.muted,
        font: `600 ${rf}px ${theme.fontMono}`,
        align: "right",
        baseline: "middle",
        halo,
      });
    }

    if (props.showGrid !== false) {
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      for (let i = 0; i <= 2; i++) {
        const gy = hdrH + (gh * i) / 2;
        ctx.beginPath(); ctx.moveTo(padX, gy); ctx.lineTo(padX + gw, gy); ctx.stroke();
      }
    }

    const denom = Math.max(1, pts.length - 1);
    ctx.beginPath();
    ctx.moveTo(padX, hdrH + gh);
    for (let i = 0; i < pts.length; i += step) {
      const px = padX + (i / denom) * gw;
      const py = hdrH + gh - ((pts[i].alt - minA) / spanA) * gh;
      ctx.lineTo(px, py);
    }
    ctx.lineTo(padX + gw, hdrH + gh);
    ctx.closePath();
    const fillOp = Math.max(0.05, Math.min(0.8, props.fillOpacity ?? 0.36));
    const grad = ctx.createLinearGradient(0, hdrH, 0, hdrH + gh);
    grad.addColorStop(0, `rgba(0, 210, 255, ${fillOp})`);
    grad.addColorStop(1, "rgba(0, 210, 255, 0.02)");
    ctx.fillStyle = grad;
    ctx.fill();

    for (let i = step; i < pts.length; i += step) {
      const x0 = padX + ((i - step) / denom) * gw;
      const y0 = hdrH + gh - ((pts[i - step].alt - minA) / spanA) * gh;
      const x1 = padX + (i / denom) * gw;
      const y1 = hdrH + gh - ((pts[i].alt - minA) / spanA) * gh;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      if (props.colorByGrade !== false) {
        const sl = pts[i].slope;
        ctx.strokeStyle = sl < -22 ? "#ff3b5c" : sl < -10 ? "#00d2ff" : sl > 8 ? "#ffb300" : "#00e676";
      } else {
        ctx.strokeStyle = theme.accent;
      }
      ctx.lineWidth = Math.max(1.5, Math.min(3, h * 0.022));
      ctx.stroke();
    }

    const cx = padX + (smp.index / Math.max(1, pts.length - 1)) * gw;
    const cy = hdrH + gh - ((smp.alt - minA) / spanA) * gh;
    ctx.beginPath();
    ctx.moveTo(cx, hdrH);
    ctx.lineTo(cx, hdrH + gh);
    ctx.strokeStyle = "rgba(255,255,255,0.65)";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(3.5, Math.min(6, h * 0.045)), 0, Math.PI * 2);
    ctx.fillStyle = theme.accent;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.6;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  },

  // 6. Altimeter (Aviation Tape OR Classic Circular Dial!)
  altimeter(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const refBase = props.reference === "agl" ? (telemetry.points?.[0]?.alt ?? 0) : 0;
    const alt = (smp.alt - refBase) * units.altFactor;

    if (props.variant === "dial") {
      const dim = Math.min(w, h);
      const cx = w * 0.5;
      const cy = h * 0.52;
      const r = Math.max(14, dim * 0.38);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = Math.max(2, dim * 0.02);
      ctx.stroke();

      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i / 10) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * (r * 0.82), cy + Math.sin(a) * (r * 0.82));
        ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
        ctx.strokeStyle = "rgba(255,255,255,0.65)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        if (dim >= 95) {
          drawHaloText(ctx, String(i), cx + Math.cos(a) * (r * 0.67), cy + Math.sin(a) * (r * 0.67), {
            color: theme.muted,
            font: `700 ${Math.max(7.5, dim * 0.065)}px ${theme.fontMono}`,
            align: "center",
            baseline: "middle",
            halo: halo * 0.5,
          });
        }
      }
      // 1000-unit stubby needle + 100-unit long needle
      const a1000 = -Math.PI / 2 + ((alt % 10000) / 10000) * Math.PI * 2;
      const a100 = -Math.PI / 2 + ((alt % 1000) / 1000) * Math.PI * 2;
      ctx.strokeStyle = theme.muted;
      ctx.lineWidth = Math.max(2.5, dim * 0.025);
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a1000) * r * 0.48, cy + Math.sin(a1000) * r * 0.48); ctx.stroke();
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = Math.max(1.8, dim * 0.016);
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a100) * r * 0.78, cy + Math.sin(a100) * r * 0.78); ctx.stroke();

      const txt = `${Math.round(alt)}${units.altUnit}`;
      const tf = fitFontSize(ctx, txt, r * 1.4, dim * 0.11, 8, "800", theme.fontMono);
      drawHaloText(ctx, txt, cx, cy + r * 0.36, {
        color: theme.text,
        font: `800 ${tf}px ${theme.fontMono}`,
        align: "center",
        baseline: "middle",
        halo,
      });
      ctx.restore();
      return;
    }

    // Vertical Aviation Tape
    const hdrH = Math.max(18, Math.min(26, h * 0.14));
    const stepUnit = props.stepUnit || (units.altUnit === "ft" ? 100 : 50);
    const pxPerUnit = Math.max(0.2, (h - hdrH) / (stepUnit * 4.5));
    const cy = hdrH + (h - hdrH) * 0.5;

    ctx.save();
    ctx.beginPath();
    ctx.rect(2, hdrH, w - 4, h - hdrH - 3);
    ctx.clip();

    const minor = Math.max(5, stepUnit / 5);
    const base = Math.floor(alt / minor) * minor;
    for (let v = base - stepUnit * 3; v <= base + stepUnit * 3; v += minor) {
      const y = cy - (v - alt) * pxPerUnit;
      if (y < hdrH || y > h - 2) continue;
      const isMajor = Math.abs(v % stepUnit) < 0.01;
      const tickL = isMajor ? Math.min(18, w * 0.2) : Math.min(10, w * 0.11);
      ctx.beginPath();
      ctx.moveTo(w - tickL - 3, y);
      ctx.lineTo(w - 3, y);
      ctx.strokeStyle = isMajor ? "rgba(255,255,255,0.7)" : "rgba(255,255,255,0.28)";
      ctx.lineWidth = isMajor ? 1.5 : 1;
      ctx.stroke();
      if (isMajor && w >= 56) {
        const tf = fitFontSize(ctx, String(Math.round(v)), w - tickL - 10, 10, 7, "600", theme.fontMono);
        drawHaloText(ctx, String(Math.round(v)), w - tickL - 6, y, {
          color: theme.muted,
          font: `600 ${tf}px ${theme.fontMono}`,
          align: "right",
          baseline: "middle",
          halo: halo * 0.4,
        });
      }
    }
    ctx.restore();

    const lbl = `${props.reference === "agl" ? "ΔALT" : "ALT"} (${units.altUnit})`;
    const lf = fitFontSize(ctx, lbl, w - 8, hdrH * 0.5, 7.5, "800", theme.fontUi);
    drawHaloText(ctx, lbl, w * 0.5, hdrH * 0.52, {
      color: theme.accent,
      font: `800 ${lf}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    const bh = Math.max(18, Math.min(30, h * 0.16));
    ctx.fillStyle = "rgba(0,0,0,0.88)";
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(4, cy - bh / 2, w - 10, bh, 4);
    ctx.fill();
    ctx.stroke();

    const valTxt = `${Math.round(alt)}`;
    const vf = fitFontSize(ctx, valTxt, w - 18, bh * 0.62, 9, "800", theme.fontMono);
    drawHaloText(ctx, valTxt, (w - 6) * 0.5, cy, {
      color: theme.text,
      font: `800 ${vf}px ${theme.fontMono}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    ctx.restore();
  },

  // 7. Vertical Speed Indicator (VSI: m/s or m/h VAM)
  vsi_gauge(ctx, w, h, rc) {
    const { smp, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const isMh = props.unitMode === "mh";
    const vsi = isMh ? smp.vspeed * 3600 * (units.altFactor) : smp.vspeed * units.vspeedFactor;
    const unitLbl = isMh ? `${units.altUnit}/h` : units.vspeedUnit;
    const maxV = isMh ? (props.maxVsi || 15) * 180 : (props.maxVsi || 15) * (units.vspeedFactor > 10 ? 150 : 1);
    const norm = Math.max(-1, Math.min(1, vsi / Math.max(1, maxV)));

    const topH = Math.max(16, h * 0.13);
    const botH = Math.max(26, h * 0.22);
    const lf = fitFontSize(ctx, "VSI", w - 8, topH * 0.6, 8, "800", theme.fontUi);
    drawHaloText(ctx, "VSI", w * 0.5, topH * 0.52, {
      color: theme.muted,
      font: `800 ${lf}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    const barW = Math.max(8, Math.min(26, w * 0.30));
    const barX = (w - barW) * 0.5;
    const topY = topH + 4;
    const botY = Math.max(topY + 14, h - botH - 4);
    const midY = (topY + botY) * 0.5;
    const halfH = (botY - topY) * 0.5;

    ctx.fillStyle = "rgba(255,255,255,0.13)";
    ctx.fillRect(barX, topY, barW, botY - topY);

    ctx.fillStyle = norm >= 0 ? theme.good : theme.accent3 || theme.accent;
    const fillH = Math.abs(norm) * halfH;
    if (norm >= 0) ctx.fillRect(barX, midY - fillH, barW, fillH);
    else ctx.fillRect(barX, midY, barW, fillH);

    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(barX - 4, midY); ctx.lineTo(barX + barW + 4, midY); ctx.stroke();

    const sign = vsi > 0.05 ? "+" : "";
    const valStr = isMh ? `${sign}${Math.round(vsi)}` : `${sign}${vsi.toFixed(1)}`;
    const vf = fitFontSize(ctx, valStr, w - 8, botH * 0.45, 8.5, "800", theme.fontMono);
    drawHaloText(ctx, valStr, w * 0.5, h - botH * 0.62, {
      color: theme.text,
      font: `800 ${vf}px ${theme.fontMono}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    const uf = fitFontSize(ctx, unitLbl, w - 8, botH * 0.30, 7, "700", theme.fontUi);
    drawHaloText(ctx, unitLbl, w * 0.5, h - botH * 0.22, {
      color: theme.muted,
      font: `700 ${uf}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    ctx.restore();
  },

  // 8. Distance & Vertical Drop Odometer
  odometer(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, unitSystem, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const startAlt = telemetry.points?.[0]?.alt ?? smp.alt;
    const netAlt = (smp.alt - startAlt) * units.altFactor;
    const cols = [];
    if (props.showDist !== false) cols.push({ k: "DIST", v: formatDistance(smp.dist, unitSystem), col: theme.text });
    if (props.showDeltaAlt !== false) cols.push({ k: "Δ ALT", v: `${netAlt >= 0 ? "+" : ""}${Math.round(netAlt)} ${units.altUnit}`, col: netAlt < -5 ? theme.accent3 || theme.accent : theme.good });
    if (props.showAlt !== false) cols.push({ k: "ALT", v: `${Math.round(smp.alt * units.altFactor)} ${units.altUnit}`, col: theme.text });
    if (!cols.length) cols.push({ k: "DIST", v: formatDistance(smp.dist, unitSystem), col: theme.text });

    const padX = Math.max(8, w * 0.03);
    const innerW = w - padX * 2;
    const isStacked = h > w * 0.85 && cols.length > 1;

    if (isStacked) {
      const rh = h / cols.length;
      cols.forEach((c, i) => {
        const cy = rh * i + rh * 0.5;
        if (i > 0) {
          ctx.strokeStyle = "rgba(255,255,255,0.12)";
          ctx.beginPath(); ctx.moveTo(padX, rh * i); ctx.lineTo(w - padX, rh * i); ctx.stroke();
        }
        const kf = fitFontSize(ctx, c.k, innerW * 0.4, rh * 0.34, 7.5, "700", theme.fontUi);
        const vf = fitFontSize(ctx, c.v, innerW * 0.58, rh * 0.45, 9, "800", theme.fontMono);
        drawHaloText(ctx, c.k, padX, cy, { color: theme.muted, font: `700 ${kf}px ${theme.fontUi}`, baseline: "middle", halo });
        drawHaloText(ctx, c.v, w - padX, cy, { color: c.col, font: `800 ${vf}px ${theme.fontMono}`, align: "right", baseline: "middle", halo });
      });
    } else {
      const cw = innerW / cols.length;
      cols.forEach((c, i) => {
        const cx = padX + cw * i + cw * 0.5;
        if (i > 0) {
          ctx.strokeStyle = "rgba(255,255,255,0.12)";
          ctx.beginPath(); ctx.moveTo(padX + cw * i, h * 0.2); ctx.lineTo(padX + cw * i, h * 0.8); ctx.stroke();
        }
        const kf = fitFontSize(ctx, c.k, cw - 6, h * 0.22, 7.5, "700", theme.fontUi);
        const vf = fitFontSize(ctx, c.v, cw - 8, h * 0.34, 9, "800", theme.fontMono);
        drawHaloText(ctx, c.k, cx, h * 0.30, { color: theme.muted, font: `700 ${kf}px ${theme.fontUi}`, align: "center", baseline: "middle", halo });
        drawHaloText(ctx, c.v, cx, h * 0.68, { color: c.col, font: `800 ${vf}px ${theme.fontMono}`, align: "center", baseline: "middle", halo });
      });
    }
    ctx.restore();
  },

  // 9. Compass Heading Tape
  compass_tape(ctx, w, h, rc) {
    const { smp, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const hdg = ((smp.heading % 360) + 360) % 360;
    const fov = props.fovDegrees || 120;
    const pxPerDeg = w / fov;
    const cardinals = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };

    const startDeg = Math.floor((hdg - fov / 2) / 5) * 5;
    for (let d = startDeg; d <= hdg + fov / 2 + 5; d += 5) {
      const x = w / 2 + (d - hdg) * pxPerDeg;
      if (x < 4 || x > w - 4) continue;
      const normD = ((d % 360) + 360) % 360;
      const isCard = cardinals[normD] !== undefined;
      const isMaj = normD % 15 === 0;
      const edgeFade = Math.max(0.15, 1 - Math.abs(x - w / 2) / (w * 0.52));
      ctx.save();
      ctx.globalAlpha *= edgeFade;

      ctx.beginPath();
      ctx.moveTo(x, h * 0.52);
      ctx.lineTo(x, h * (isCard ? 0.78 : isMaj ? 0.68 : 0.61));
      ctx.strokeStyle = isCard ? theme.accent : "rgba(255,255,255,0.5)";
      ctx.lineWidth = isCard ? 2 : 1;
      ctx.stroke();

      if (isCard && props.showCardinals !== false) {
        const cf = Math.max(9, Math.min(20, h * 0.28));
        drawHaloText(ctx, cardinals[normD], x, h * 0.28, {
          color: normD === 0 ? theme.danger : theme.text,
          font: `800 ${cf}px ${theme.fontDisplay}`,
          align: "center",
          baseline: "middle",
          halo,
        });
      }
      ctx.restore();
    }

    const tri = Math.max(4, Math.min(7, h * 0.1));
    ctx.fillStyle = theme.accent;
    ctx.beginPath();
    ctx.moveTo(w / 2, h * 0.50);
    ctx.lineTo(w / 2 - tri, h * 0.50 - tri * 1.4);
    ctx.lineTo(w / 2 + tri, h * 0.50 - tri * 1.4);
    ctx.closePath();
    ctx.fill();

    if (props.showDegrees !== false) {
      const df = Math.max(8.5, Math.min(15, h * 0.20));
      drawHaloText(ctx, `${Math.round(hdg)}°`, w / 2, h * 0.87, {
        color: theme.accent,
        font: `800 ${df}px ${theme.fontMono}`,
        align: "center",
        baseline: "middle",
        halo,
      });
    }
    ctx.restore();
  },

  // 10. 2D G-Force Ball
  gforce_ball(ctx, w, h, rc) {
    const { smp, telemetry, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const dim = Math.min(w, h);
    const sc = dim / 200;
    const cx = w * 0.5;
    const cy = h * 0.48;
    const r = Math.max(14, dim * 0.34);
    const maxG = props.maxG || 2.0;

    for (let i = 1; i <= 3; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, (r * i) / 3, 0, Math.PI * 2);
      ctx.strokeStyle = i === 3 ? "rgba(255,255,255,0.32)" : "rgba(255,255,255,0.13)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (props.showCrosshair !== false) {
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.beginPath();
      ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy);
      ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r);
      ctx.stroke();
    }

    const pts = telemetry.points;
    const trailLen = Math.round((props.trailSec ?? 1.2) * 10);
    for (let k = Math.max(0, smp.index - trailLen); k < smp.index; k++) {
      const p = pts[k];
      const frac = (k - (smp.index - trailLen)) / Math.max(1, trailLen);
      const px = cx + Math.max(-1, Math.min(1, p.g_lat / maxG)) * r;
      const py = cy - Math.max(-1, Math.min(1, p.g_lon / maxG)) * r;
      ctx.beginPath();
      ctx.arc(px, py, Math.max(1.5, 4.5 * sc * frac), 0, Math.PI * 2);
      ctx.fillStyle = `rgba(0, 210, 255, ${0.08 + frac * 0.52})`;
      ctx.fill();
    }

    const px = cx + Math.max(-1, Math.min(1, smp.g_lat / maxG)) * r;
    const py = cy - Math.max(-1, Math.min(1, smp.g_lon / maxG)) * r;
    const dynG = Math.hypot(smp.g_lat, smp.g_lon);
    ctx.beginPath();
    ctx.arc(px, py, Math.max(4.5, 8 * sc), 0, Math.PI * 2);
    ctx.fillStyle = dynG > maxG * 0.7 ? theme.danger : theme.accent;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.6;
    ctx.fill();
    ctx.stroke();

    const gStr = `${smp.g_total.toFixed(2)} G`;
    const gf = fitFontSize(ctx, gStr, w - 12, 17 * sc, 9, "800", theme.fontMono);
    drawHaloText(ctx, gStr, cx, h - Math.max(10, h * 0.1), {
      color: theme.text,
      font: `800 ${gf}px ${theme.fontMono}`,
      align: "center",
      baseline: "middle",
      halo,
    });
    const topF = fitFontSize(ctx, "G-FORCE", w * 0.45, 10.5 * sc, 7.5, "700", theme.fontUi);
    drawHaloText(ctx, "G-FORCE", 10, Math.max(11, h * 0.09), {
      color: theme.muted,
      font: `700 ${topF}px ${theme.fontUi}`,
      baseline: "middle",
      halo,
    });
    if (props.showPeak !== false) {
      const maxGSoFar = peakSoFar(telemetry, smp.index, "g_total");
      const mf = fitFontSize(ctx, `MAX ${maxGSoFar.toFixed(1)}G`, w * 0.45, 10.5 * sc, 7.5, "700", theme.fontMono);
      drawHaloText(ctx, `MAX ${maxGSoFar.toFixed(1)}G`, w - 10, Math.max(11, h * 0.09), {
        color: theme.accent2 || theme.warn,
        font: `700 ${mf}px ${theme.fontMono}`,
        align: "right",
        baseline: "middle",
        halo,
      });
    }
    ctx.restore();
  },

  // 11. G-Force Split Bars
  gforce_bars(ctx, w, h, rc) {
    const { smp, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, w * 0.05);
    const maxG = props.maxG || 2.0;
    const rows = [
      { label: "LATERAL", val: smp.g_lat, pos: theme.accent, neg: theme.accent3 || "#00d2ff" },
      { label: "ACCEL / BRAKE", val: smp.g_lon, pos: theme.good, neg: theme.danger },
    ];
    if (props.showVertical) {
      rows.push({ label: "VERTICAL", val: smp.g_vert, pos: theme.warn, neg: "#b53cff" });
    }

    const rowH = (h - 10) / rows.length;
    rows.forEach((row, idx) => {
      const top = 5 + idx * rowH;
      const lf = fitFontSize(ctx, row.label, (w - pad * 2) * 0.55, rowH * 0.28, 7.5, "700", theme.fontUi);
      drawHaloText(ctx, row.label, pad, top + rowH * 0.26, {
        color: theme.muted,
        font: `700 ${lf}px ${theme.fontUi}`,
        baseline: "middle",
        halo,
      });
      if (props.showNumeric !== false) {
        const vs = `${row.val >= 0 ? "+" : ""}${row.val.toFixed(2)}G`;
        const vf = fitFontSize(ctx, vs, (w - pad * 2) * 0.42, rowH * 0.30, 7.5, "700", theme.fontMono);
        drawHaloText(ctx, vs, w - pad, top + rowH * 0.26, {
          color: theme.text,
          font: `700 ${vf}px ${theme.fontMono}`,
          align: "right",
          baseline: "middle",
          halo,
        });
      }
      const bw = Math.max(16, w - pad * 2);
      const bh = Math.max(5, rowH * 0.34);
      const by = top + rowH * 0.52;
      const mid = pad + bw / 2;
      ctx.fillStyle = "rgba(255,255,255,0.13)";
      ctx.fillRect(pad, by, bw, bh);
      const norm = Math.max(-1, Math.min(1, row.val / maxG));
      ctx.fillStyle = norm >= 0 ? row.pos : row.neg;
      if (norm >= 0) ctx.fillRect(mid, by, (bw / 2) * norm, bh);
      else ctx.fillRect(mid + (bw / 2) * norm, by, (bw / 2) * -norm, bh);
      ctx.fillStyle = "#fff";
      ctx.fillRect(mid - 1, by - 1.5, 2, bh + 3);
    });
    ctx.restore();
  },

  // 12. Lean Angle & Artificial Horizon
  lean_horizon(ctx, w, h, rc) {
    const { smp, telemetry, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const dim = Math.min(w, h);
    const sc = dim / 200;
    const cx = w * 0.5;
    const cy = h * 0.60;
    const r = Math.max(14, dim * 0.40);

    const zeroOff = props.zeroOffsetDeg || 0;
    const maxA = props.maxAngle || 60;
    const roll = Math.max(-maxA, Math.min(maxA, smp.roll - zeroOff));
    const rad = (roll * Math.PI) / 180;
    const maxRad = (maxA * Math.PI) / 180;

    ctx.beginPath();
    ctx.arc(cx, cy, r, -Math.PI / 2 - maxRad, -Math.PI / 2 + maxRad);
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = Math.max(3.5, 7 * sc);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + rad, rad < 0);
    ctx.strokeStyle = Math.abs(roll) > maxA * 0.65 ? theme.danger : theme.accent;
    ctx.lineWidth = Math.max(4.5, 8.5 * sc);
    ctx.stroke();

    for (let d = -maxA; d <= maxA; d += 15) {
      const a = -Math.PI / 2 + (d * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * (r - 9 * sc), cy + Math.sin(a) * (r - 9 * sc));
      ctx.lineTo(cx + Math.cos(a) * (r - 2.5 * sc), cy + Math.sin(a) * (r - 2.5 * sc));
      ctx.strokeStyle = d === 0 ? "#fff" : "rgba(255,255,255,0.45)";
      ctx.lineWidth = d === 0 ? 2 : 1;
      ctx.stroke();
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rad);
    ctx.strokeStyle = theme.accent3 || "#00d2ff";
    ctx.lineWidth = Math.max(1.5, 2.2 * sc);
    ctx.beginPath();
    ctx.moveTo(-r * 0.56, 0); ctx.lineTo(-r * 0.16, 0);
    ctx.moveTo(r * 0.16, 0); ctx.lineTo(r * 0.56, 0);
    ctx.stroke();

    ctx.strokeStyle = theme.text;
    ctx.lineWidth = Math.max(2.2, 3.2 * sc);
    ctx.beginPath(); ctx.moveTo(0, 5 * sc); ctx.lineTo(0, -r * 0.60); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, -r * 0.66, Math.max(3, 5 * sc), 0, Math.PI * 2); ctx.fillStyle = theme.accent; ctx.fill();
    ctx.restore();

    const tf = fitFontSize(ctx, "LEAN / CARVE", w - 12, 10.5 * sc, 7.5, "700", theme.fontUi);
    drawHaloText(ctx, "LEAN / CARVE", cx, Math.max(11, h * 0.09), {
      color: theme.muted,
      font: `700 ${tf}px ${theme.fontUi}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    const dir = roll > 1.5 ? "R" : roll < -1.5 ? "L" : "";
    const valStr = `${dir} ${Math.abs(roll).toFixed(0)}°`.trim();
    const vf = fitFontSize(ctx, valStr, w * 0.6, 24 * sc, 11, "800", theme.fontDisplay);
    drawHaloText(ctx, valStr, cx, h * 0.85, {
      color: theme.text,
      font: `800 ${vf}px ${theme.fontDisplay}`,
      align: "center",
      baseline: "middle",
      halo,
    });

    if (props.showPeakAngles !== false && dim >= 110) {
      const mm = minMaxSoFar(telemetry, smp.index, "roll");
      const maxL = Math.max(0, -(mm.min - zeroOff));
      const maxR = Math.max(0, mm.max - zeroOff);
      const pf = fitFontSize(ctx, `L${Math.round(maxL)}°`, w * 0.25, 9.5 * sc, 7, "700", theme.fontMono);
      drawHaloText(ctx, `L${Math.round(maxL)}°`, 8, h * 0.88, { color: theme.muted, font: `700 ${pf}px ${theme.fontMono}`, baseline: "middle", halo });
      drawHaloText(ctx, `R${Math.round(maxR)}°`, w - 8, h * 0.88, { color: theme.muted, font: `700 ${pf}px ${theme.fontMono}`, align: "right", baseline: "middle", halo });
    }
    ctx.restore();
  },

  // 13. Slope / Grade % + Visual Incline Ramp
  slope_ramp(ctx, w, h, rc) {
    const { smp, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, Math.min(w, h) * 0.08);
    const slope = smp.slope;
    const deg = (Math.atan(slope / 100) * 180) / Math.PI;
    const absS = Math.abs(slope);

    let sevCol = "#00e676", skiLbl = "VERDA";
    if (absS >= 32) { sevCol = "#ff3b5c"; skiLbl = "NEGRA"; }
    else if (absS >= 20) { sevCol = "#ff6d00"; skiLbl = "VERMELLA"; }
    else if (absS >= 11) { sevCol = "#00b0ff"; skiLbl = "BLAVA"; }

    const topLbl = props.showLabel ? `SLOPE · ${skiLbl}` : "SLOPE";
    const tf = fitFontSize(ctx, topLbl, w - pad * 3, h * 0.13, 7.5, "700", theme.fontUi);
    drawHaloText(ctx, topLbl, pad, pad + tf * 0.5, {
      color: theme.muted,
      font: `700 ${tf}px ${theme.fontUi}`,
      baseline: "middle",
      halo,
    });

    if (props.skiDifficultyDot !== false) {
      const dr = Math.max(3.5, Math.min(6, h * 0.055));
      ctx.beginPath();
      ctx.arc(w - pad - dr, pad + tf * 0.5, dr, 0, Math.PI * 2);
      ctx.fillStyle = absS >= 32 ? "#111" : sevCol;
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.4;
      ctx.fill();
      ctx.stroke();
    }

    const rx = pad;
    const rw = Math.max(18, w * 0.42);
    const baseY = h * 0.80;
    const clampedRad = (Math.max(-38, Math.min(38, deg)) * Math.PI) / 180;
    const dy = Math.tan(clampedRad) * rw;

    ctx.beginPath();
    if (dy <= 0) {
      const topY = Math.max(h * 0.34, baseY + dy);
      ctx.moveTo(rx, topY); ctx.lineTo(rx + rw, baseY); ctx.lineTo(rx, baseY);
    } else {
      const topY = Math.max(h * 0.34, baseY - dy);
      ctx.moveTo(rx, baseY); ctx.lineTo(rx + rw, topY); ctx.lineTo(rx + rw, baseY);
    }
    ctx.closePath();
    ctx.fillStyle = sevCol + "44";
    ctx.strokeStyle = sevCol;
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();

    const pctStr = `${slope > 0 ? "+" : ""}${slope.toFixed(0)}%`;
    const pf = fitFontSize(ctx, pctStr, w * 0.46, h * 0.32, 11, "800", theme.fontDisplay);
    drawHaloText(ctx, pctStr, w - pad, h * (props.showDegrees !== false ? 0.54 : 0.62), {
      color: theme.text,
      font: `800 ${pf}px ${theme.fontDisplay}`,
      align: "right",
      baseline: "middle",
      halo,
    });
    if (props.showDegrees !== false) {
      const df = fitFontSize(ctx, `${deg.toFixed(1)}°`, w * 0.44, h * 0.14, 7.5, "700", theme.fontMono);
      drawHaloText(ctx, `${deg.toFixed(1)}°`, w - pad, h * 0.80, {
        color: theme.muted,
        font: `700 ${df}px ${theme.fontMono}`,
        align: "right",
        baseline: "middle",
        halo,
      });
    }
    ctx.restore();
  },

  // 14. Real-Time Rolling Sparkline HUD
  sparkline_hud(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);
    const pts = telemetry.points;
    if (!pts.length) { ctx.restore(); return; }

    const winSec = props.windowSec || 15;
    const padX = Math.max(8, w * 0.04);
    const hdrH = Math.max(18, Math.min(26, h * 0.25));
    const gw = Math.max(16, w - padX * 2);
    const gh = Math.max(12, h - hdrH - 8);
    const tEnd = smp.t;
    const tStart = tEnd - winSec;
    let firstIdx = Math.min(pts.length - 1, Math.max(0, smp.index | 0));
    while (firstIdx > 0 && pts[firstIdx - 1].t >= tStart) firstIdx--;
    let lastIdx = Math.min(pts.length - 1, Math.max(0, smp.index | 0));
    while (lastIdx + 1 < pts.length && pts[lastIdx + 1].t <= tEnd) lastIdx++;
    const windowPts = pts.slice(firstIdx, lastIdx + 1).filter((p) => p.t >= tStart && p.t <= tEnd);

    const extract = (ch, p) => {
      if (ch === "alt") {
        const minA = telemetry.stats?.min_alt_m ?? 0;
        return (p.alt - minA) / Math.max(5, (telemetry.stats?.max_alt_m ?? 100) - minA);
      }
      if (ch === "g") return p.g_total / Math.max(2, telemetry.stats?.max_g || 2.5);
      if (ch === "slope") return (p.slope + 50) / 100;
      return (p.speed_kmh * units.speedFactor) / Math.max(15, (telemetry.stats?.max_speed_kmh || 60) * units.speedFactor);
    };
    const fmtCh = (ch, p) => {
      if (ch === "alt") return `${Math.round(p.alt * units.altFactor)}${units.altUnit}`;
      if (ch === "g") return `${p.g_total.toFixed(1)}G`;
      if (ch === "slope") return `${p.slope.toFixed(0)}%`;
      return `${(p.speed_kmh * units.speedFactor).toFixed(0)} ${units.speedUnit}`;
    };

    const ch1 = props.channel1 || "speed";
    const ch2 = props.channel2 || "g";
    const hdrRight = ch2 !== "none" ? `${fmtCh(ch1, smp)} · ${fmtCh(ch2, smp)}` : fmtCh(ch1, smp);
    const lf = fitFontSize(ctx, `LIVE ${winSec}S`, gw * 0.36, hdrH * 0.45, 7.5, "700", theme.fontUi);
    const rf = fitFontSize(ctx, hdrRight, gw * 0.62, hdrH * 0.48, 7.5, "700", theme.fontMono);
    drawHaloText(ctx, `LIVE ${winSec}S`, padX, hdrH * 0.52, { color: theme.muted, font: `700 ${lf}px ${theme.fontUi}`, baseline: "middle", halo });
    drawHaloText(ctx, hdrRight, w - padX, hdrH * 0.52, { color: theme.accent, font: `700 ${rf}px ${theme.fontMono}`, align: "right", baseline: "middle", halo });

    if (props.showGrid !== false) {
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      for (let i = 1; i <= 3; i++) {
        const gx = padX + (gw * i) / 4;
        ctx.beginPath(); ctx.moveTo(gx, hdrH); ctx.lineTo(gx, hdrH + gh); ctx.stroke();
      }
    }

    if (windowPts.length > 1) {
      const drawSeries = (ch, col, lw) => {
        ctx.beginPath();
        windowPts.forEach((p, i) => {
          const px = padX + ((p.t - tStart) / winSec) * gw;
          const py = hdrH + gh - Math.max(0, Math.min(1, extract(ch, p))) * gh;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.strokeStyle = col;
        ctx.lineWidth = lw;
        ctx.stroke();
      };
      drawSeries(ch1, theme.accent, 2.2);
      if (ch2 !== "none") drawSeries(ch2, theme.danger, 1.5);
    }
    ctx.restore();
  },

  // 15. Jump / Airtime & Peak G Counter
  jump_airtime(ctx, w, h, rc) {
    const { t, telemetry, theme, props, halo, snowBoost } = rc;
    const jumps = telemetry.highlights?.jumps || [];
    const holdSec = props.holdSec ?? 4.0;
    const activeJump = jumps.find((j) => t >= j.t_start - 0.05 && t <= j.t_end + 0.05);
    const recentJump = jumps.find((j) => t > j.t_end && t <= j.t_end + holdSec);
    const jumpsSoFar = jumps.filter((j) => j.t_start <= t);

    if (props.autoHideWhenIdle && !activeJump && !recentJump) return;

    drawWidgetPlate(ctx, w, h, theme, {
      ...props,
      accent: activeJump ? "#ffcc00" : recentJump ? theme.danger : theme.accent,
    }, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, w * 0.05);
    let topStr, botStr, topCol;
    if (activeJump) {
      topStr = "🚀 AIRTIME LIVE";
      botStr = `${Math.max(0, t - activeJump.t_start).toFixed(2)} s`;
      topCol = "#ffcc00";
    } else if (recentJump) {
      topStr = "🔥 JUMP LANDED!";
      botStr = props.showLandingG !== false
        ? `${recentJump.airtime_s.toFixed(2)}s · ${recentJump.landing_g.toFixed(1)}G`
        : `${recentJump.airtime_s.toFixed(2)} s`;
      topCol = theme.accent;
    } else {
      const bestAir = jumpsSoFar.reduce((m, j) => Math.max(m, j.airtime_s), 0);
      topStr = "JUMPS / AIRTIME";
      botStr = jumps.length ? `${jumpsSoFar.length}/${jumps.length} · BEST ${bestAir.toFixed(2)}s` : "0 JUMPS";
      topCol = theme.muted;
    }

    const tf = fitFontSize(ctx, topStr, w - pad * 2, h * 0.24, 7.5, "800", theme.fontUi);
    const bf = fitFontSize(ctx, botStr, w - pad * 2, h * 0.38, 9, "800", theme.fontMono);
    drawHaloText(ctx, topStr, pad, h * 0.30, { color: topCol, font: `800 ${tf}px ${theme.fontUi}`, baseline: "middle", halo });
    drawHaloText(ctx, botStr, pad, h * 0.70, { color: "#ffffff", font: `800 ${bf}px ${theme.fontMono}`, baseline: "middle", halo });
    ctx.restore();
  },

  // 16. Auto Peak Moment Callout Banner
  moment_callout(ctx, w, h, rc) {
    const { t, telemetry, theme, units, props, halo, snowBoost } = rc;
    const dur = props.durationSec ?? 3.0;
    const events = (telemetry.highlights?.events || []).filter((e) => {
      if (e.type === "top_speed" && props.showTopSpeed === false) return false;
      if (e.type === "max_g" && props.showMaxG === false) return false;
      if (e.type === "biggest_jump" && props.showJump === false) return false;
      if ((e.type === "steepest_slope" || e.type === "max_lean") && props.showSlope === false) return false;
      return true;
    });
    const active = events.find((e) => t >= e.t - 0.35 && t <= e.t + dur);
    if (!active) return;

    const dt = t - (active.t - 0.35);
    const total = dur + 0.35;
    let alpha = 1, slideX = 0;
    if (dt < 0.25) { alpha = dt / 0.25; slideX = -(1 - alpha) * 24; }
    else if (dt > total - 0.35) { alpha = Math.max(0, (total - dt) / 0.35); slideX = -(1 - alpha) * 16; }

    const labels = {
      top_speed: { icon: "⚡", title: "TOP SPEED PEAK", val: `${(active.value * units.speedFactor).toFixed(1)} ${units.speedUnit}`, col: "#00d2ff" },
      max_g: { icon: "🔥", title: "MAX G-FORCE", val: `${active.value.toFixed(2)} G`, col: "#ff3b5c" },
      steepest_slope: { icon: "⛰️", title: "STEEPEST PITCH", val: `${active.value.toFixed(0)}%`, col: "#ffb300" },
      max_lean: { icon: "⛷️", title: "MAX CARVE LEAN", val: `${active.value.toFixed(0)}°`, col: "#ffcc00" },
      biggest_jump: { icon: "🚀", title: "BIGGEST AIRTIME", val: `${active.value.toFixed(2)}s`, col: "#ffcc00" },
    };
    const info = labels[active.type] || { icon: "★", title: active.type, val: String(active.value), col: theme.accent };

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(slideX, 0);
    drawWidgetPlate(ctx, w, h, theme, { ...props, accent: info.col }, snowBoost);
    clipInsidePlate(ctx, w, h, theme, props);
    const pad = Math.max(8, w * 0.05);
    const tf = fitFontSize(ctx, `${info.icon} ${info.title}`, w - pad * 2, h * 0.24, 7.5, "800", theme.fontUi);
    const vf = fitFontSize(ctx, info.val, w - pad * 2, h * 0.42, 10, "800", theme.fontMono);
    drawHaloText(ctx, `${info.icon} ${info.title}`, pad, h * 0.30, { color: info.col, font: `800 ${tf}px ${theme.fontUi}`, baseline: "middle", halo });
    drawHaloText(ctx, info.val, pad, h * 0.72, { color: "#ffffff", font: `800 ${vf}px ${theme.fontMono}`, baseline: "middle", halo });
    ctx.restore();
  },

  // 17. GoPro Camera Metadata Pill (with crisp custom-drawn vector GPS signal bars!)
  camera_meta(ctx, w, h, rc) {
    const { smp, telemetry, theme, units, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const shutterStr = smp.shutter > 0
      ? (smp.shutter >= 0.5 ? `${smp.shutter.toFixed(1)}s` : `1/${Math.max(1, Math.round(1 / smp.shutter))}`)
      : "--";
    const segments = [];
    if (props.showModel !== false) segments.push({ type: "text", text: telemetry.camera_model || "GOPRO" });
    if (props.showIso !== false) segments.push({ type: "text", text: `ISO ${smp.iso || "--"}` });
    if (props.showShutter !== false) segments.push({ type: "text", text: shutterStr });
    if (props.showTemp !== false) segments.push({ type: "text", text: units.tempFn(smp.temp_c || 0) });
    if (props.showGps !== false) {
      const bars = smp.fix < 2 ? 1 : smp.fix >= 3 && smp.dop <= 3.5 ? 4 : smp.fix >= 3 && smp.dop <= 6.0 ? 3 : 2;
      const barCol = bars >= 4 ? "#00e676" : bars === 3 ? "#ffb300" : "#ff3b5c";
      segments.push({ type: "gps", text: "GPS", bars, barCol });
    }
    if (props.showScene !== false && telemetry.top_scene) segments.push({ type: "text", text: telemetry.top_scene });
    if (!segments.length) segments.push({ type: "text", text: "GOPRO" });

    // Compute font size to fit all items + vector signal icon cleanly
    const plainApprox = segments.map((s) => (s.type === "gps" ? "GPS    " : s.text)).join("  ·  ");
    const fontSize = fitFontSize(ctx, plainApprox, w - 20, Math.min(15, h * 0.44), 7, "700", theme.fontMono);
    ctx.font = `700 ${fontSize}px ${theme.fontMono}`;

    const sepW = ctx.measureText("  ·  ").width;
    const iconW = fontSize * 1.45;
    const iconH = fontSize * 0.88;
    const widths = segments.map((s) =>
      s.type === "gps" ? ctx.measureText("GPS ").width + iconW : ctx.measureText(s.text).width
    );
    const totalW = widths.reduce((a, b) => a + b, 0) + sepW * Math.max(0, segments.length - 1);
    let curX = (w - totalW) * 0.5;
    const cy = h * 0.52;

    segments.forEach((seg, idx) => {
      if (idx > 0) {
        drawHaloText(ctx, "  ·  ", curX, cy, { color: "rgba(255,255,255,0.34)", font: `700 ${fontSize}px ${theme.fontMono}`, align: "left", baseline: "middle", halo: halo * 0.5 });
        curX += sepW;
      }
      if (seg.type === "gps") {
        const lblW = ctx.measureText("GPS ").width;
        drawHaloText(ctx, "GPS ", curX, cy, { color: theme.text, font: `700 ${fontSize}px ${theme.fontMono}`, align: "left", baseline: "middle", halo });
        // Crisp 4-bar rounded vector signal strength indicator
        const bx = curX + lblW;
        const barW = Math.max(2, iconW * 0.17);
        const gap = Math.max(1.2, iconW * 0.09);
        const botY = cy + iconH * 0.44;
        for (let b = 0; b < 4; b++) {
          const bh = iconH * (0.28 + b * 0.24);
          const x0 = bx + b * (barW + gap);
          const y0 = botY - bh;
          ctx.beginPath();
          ctx.roundRect(x0, y0, barW, bh, barW * 0.45);
          ctx.fillStyle = b < seg.bars ? seg.barCol : "rgba(255,255,255,0.20)";
          ctx.fill();
        }
        curX += lblW + iconW;
      } else {
        drawHaloText(ctx, seg.text, curX, cy, { color: theme.text, font: `700 ${fontSize}px ${theme.fontMono}`, align: "left", baseline: "middle", halo });
        curX += widths[idx];
      }
    });
    ctx.restore();
  },

  // 21. Experimental Ski Piste Sign (OSM Downhill Pistes + Viterbi HMM Anti-Flicker)
  ski_piste(ctx, w, h, rc) {
    const { t, telemetry, theme, props, halo, snowBoost, lang, pistesLoading } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, Math.min(16, w * 0.045));
    const manual = (props.manualName || "").trim();
    const matched = samplePisteAt(telemetry.pisteTimeline, t);

    let title, diffKey, refNum, subText;
    if (manual) {
      title = manual.toUpperCase();
      diffKey = props.manualDifficulty || "intermediate";
      refNum = null;
      subText = (PISTE_DIFFICULTY[diffKey]?.[lang === "en" ? "label_en" : "label_ca"]) || "PISTA";
    } else if (matched) {
      title = matched.offPiste ? (props.offPisteLabel || "FORA PISTA").toUpperCase() : matched.name.toUpperCase();
      diffKey = matched.difficulty || "intermediate";
      refNum = props.showRef !== false ? matched.ref : null;
      const dInfo = PISTE_DIFFICULTY[diffKey] || PISTE_DIFFICULTY.intermediate;
      subText = dInfo[lang === "en" ? "label_en" : "label_ca"];
    } else if (pistesLoading) {
      title = lang === "en" ? "LOADING PISTES..." : "CERCANT PISTES OSM...";
      diffKey = "easy";
      refNum = null;
      subText = "OPENSTREETMAP";
    } else {
      title = lang === "en" ? "NO PISTE DATA" : "SENSE PISTES A PROP";
      diffKey = "off_piste";
      refNum = null;
      subText = "BETA · OSM";
    }

    const dInfo = PISTE_DIFFICULTY[diffKey] || PISTE_DIFFICULTY.intermediate;
    const badgeR = Math.max(10, Math.min(h * 0.34, w * 0.14));
    const bx = pad + badgeR + 2;
    const by = h * 0.5;

    // Authentic European Alpine Piste Sign Circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
    ctx.fillStyle = dInfo.color;
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, badgeR * 0.13);
    ctx.strokeStyle = dInfo.ring || "rgba(255,255,255,0.88)";
    ctx.stroke();

    const innerTxt = refNum || (diffKey === "expert" ? "◆◆" : diffKey === "advanced" ? "◆" : diffKey === "off_piste" ? "❄" : "●");
    const innerF = fitFontSize(ctx, innerTxt, badgeR * 1.4, badgeR * (refNum ? 0.92 : 0.72), 7, "800", theme.fontDisplay);
    ctx.fillStyle = "#ffffff";
    ctx.font = `800 ${innerF}px ${theme.fontDisplay}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(innerTxt, bx, by + 0.5);
    ctx.restore();

    const textX = bx + badgeR + Math.max(8, w * 0.035);
    const availW = Math.max(24, w - textX - pad);
    const showDiff = props.showDifficulty !== false;

    if (showDiff) {
      const sf = fitFontSize(ctx, subText, availW, h * 0.21, 7, "700", theme.fontUi);
      const tf = fitFontSize(ctx, title, availW, h * 0.36, 9, "800", theme.fontDisplay);
      drawHaloText(ctx, subText, textX, h * 0.30, { color: dInfo.color === "#151922" ? theme.muted : dInfo.color, font: `800 ${sf}px ${theme.fontUi}`, baseline: "middle", halo });
      drawHaloText(ctx, title, textX, h * 0.67, { color: theme.text, font: `800 ${tf}px ${theme.fontDisplay}`, baseline: "middle", halo });
    } else {
      const tf = fitFontSize(ctx, title, availW, h * 0.44, 10, "800", theme.fontDisplay);
      drawHaloText(ctx, title, textX, h * 0.52, { color: theme.text, font: `800 ${tf}px ${theme.fontDisplay}`, baseline: "middle", halo });
    }
    ctx.restore();
  },

      // 18. GPS Real-Time Clock & Custom-Range Stopwatch (Priority modes + Pure White text + Custom label!)
  time_stopwatch(ctx, w, h, rc) {
    const { smp, videoTime, trimStart, trimEnd, segments, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const padL = Math.max(12, w * 0.065);
    const padR = Math.max(10, w * 0.055);
    const availW = Math.max(20, w - padL - padR);
    const rawMode = props.mode || "both_stopwatch";
    const mode = rawMode === "both" ? "both_stopwatch" : rawMode; // both_stopwatch | both_clock | stopwatch | clock
    const useTrim = props.useTrim !== false;

    // Clamped / multi-segment continuous stopwatch
    let runSec = 0;
    let swStatus = "";
    if (useTrim && Array.isArray(segments) && segments.length > 1) {
      const sorted = [...segments].sort((a, b) => a.start - b.start);
      let accum = 0;
      let matched = false;
      for (const seg of sorted) {
        if (videoTime < seg.start) {
          runSec = accum;
          swStatus = accum === 0 ? "READY" : "";
          matched = true;
          break;
        }
        if (videoTime <= seg.end) {
          runSec = accum + (videoTime - seg.start);
          matched = true;
          break;
        }
        accum += Math.max(0, seg.end - seg.start);
      }
      if (!matched) {
        runSec = accum;
        swStatus = "FINISH";
      }
    } else {
      const tStart = useTrim ? trimStart : (Number(props.startSec) || 0);
      const rawStop = useTrim ? trimEnd : (Number(props.stopSec) || 0);
      const tStop = rawStop > tStart ? rawStop : Infinity;
      if (videoTime < tStart) {
        runSec = 0;
        swStatus = "READY";
      } else if (videoTime >= tStop) {
        runSec = tStop - tStart;
        swStatus = "FINISH";
      } else {
        runSec = videoTime - tStart;
      }
    }

    // Real-time GPS UTC clock + timezone offset
    let wallClock = "--:--:--";
    if (smp.utc) {
      const d = new Date(smp.utc);
      if (!isNaN(d.getTime())) {
        const tzMs = (props.tzOffsetHours ?? 2) * 3600 * 1000;
        const ld = new Date(d.getTime() + tzMs);
        const iso = ld.toISOString();
        wallClock = props.showDate !== false ? `${iso.slice(0, 10)}  ${iso.slice(11, 19)}` : iso.slice(11, 19);
      }
    }

    const customPrefix = props.runLabel === undefined ? "RUN" : String(props.runLabel).trim();
    const timeDigits = formatTimeMMSS(runSec, props.showMs !== false);
    const swCore = swStatus ? `${swStatus} ${timeDigits}` : timeDigits;
    const swFull = customPrefix ? `${customPrefix} ${swCore}` : swCore;

    // Pure crisp white regardless of global or widget accent color!
    const primaryWhite = "#FFFFFF";
    const secondaryWhite = "rgba(255, 255, 255, 0.78)";

    if (mode === "clock") {
      const cf = fitFontSize(ctx, wallClock, availW, h * 0.42, 5.5, "800", theme.fontMono);
      drawHaloText(ctx, "GPS REAL-TIME", padL, h * 0.25, { color: secondaryWhite, font: `700 ${Math.max(6, h * 0.16)}px ${theme.fontUi}`, baseline: "middle", halo });
      drawHaloText(ctx, wallClock, padL, h * 0.66, { color: primaryWhite, font: `800 ${cf}px ${theme.fontMono}`, baseline: "middle", halo });
    } else if (mode === "stopwatch") {
      const topLbl = customPrefix || "STOPWATCH";
      const sf = fitFontSize(ctx, swCore, availW, h * 0.46, 6, "800", theme.fontMono);
      drawHaloText(ctx, topLbl, padL, h * 0.25, { color: secondaryWhite, font: `700 ${Math.max(6, h * 0.16)}px ${theme.fontUi}`, baseline: "middle", halo });
      drawHaloText(ctx, swCore, padL, h * 0.66, { color: primaryWhite, font: `800 ${sf}px ${theme.fontMono}`, baseline: "middle", halo });
    } else if (mode === "both_clock") {
      // Prioritize Clock (Large top) + Stopwatch (Secondary bottom)
      const cf = fitFontSize(ctx, wallClock, availW, h * 0.36, 5.5, "800", theme.fontMono);
      const sf = fitFontSize(ctx, swFull, availW, h * 0.23, 5.5, "700", theme.fontMono);
      drawHaloText(ctx, wallClock, padL, h * 0.34, { color: primaryWhite, font: `800 ${cf}px ${theme.fontMono}`, baseline: "middle", halo });
      drawHaloText(ctx, swFull, padL, h * 0.73, { color: secondaryWhite, font: `700 ${sf}px ${theme.fontMono}`, baseline: "middle", halo });
    } else {
      // both_stopwatch: Prioritize Stopwatch (Large bottom) + Clock (Secondary top)
      const cf = fitFontSize(ctx, wallClock, availW, h * 0.23, 5.5, "700", theme.fontMono);
      const sf = fitFontSize(ctx, swFull, availW, h * 0.37, 6, "800", theme.fontMono);
      drawHaloText(ctx, wallClock, padL, h * 0.29, { color: secondaryWhite, font: `700 ${cf}px ${theme.fontMono}`, baseline: "middle", halo });
      drawHaloText(ctx, swFull, padL, h * 0.69, { color: primaryWhite, font: `800 ${sf}px ${theme.fontMono}`, baseline: "middle", halo });
    }
    ctx.restore();
  },

  // 19. Broadcast Lower-Third Ticker Strip
  lower_third(ctx, w, h, rc) {
    const { smp, videoTime, trimStart, theme, units, unitSystem, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const badgeW = Math.min(w * 0.26, Math.max(70, h * 3.2));
    const slant = Math.min(14, h * 0.22);
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(badgeW, 0); ctx.lineTo(badgeW - slant, h); ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = theme.accent;
    ctx.fill();

    const titleStr = (props.title || "GOTELEM").toUpperCase();
    const subStr = (props.subtitle || "TELEMETRY").toUpperCase();
    const tf = fitFontSize(ctx, titleStr, badgeW - slant - 14, h * 0.32, 8.5, "800", theme.fontDisplay);
    const sf = fitFontSize(ctx, subStr, badgeW - slant - 14, h * 0.19, 7, "700", theme.fontUi);
    drawHaloText(ctx, titleStr, 10, h * 0.36, { color: "#050a14", font: `800 ${tf}px ${theme.fontDisplay}`, baseline: "middle", halo: 0 });
    drawHaloText(ctx, subStr, 10, h * 0.73, { color: "rgba(5,10,20,0.78)", font: `700 ${sf}px ${theme.fontUi}`, baseline: "middle", halo: 0 });

    const cells = [];
    if (props.showSpeed !== false) cells.push({ k: "SPEED", v: `${(smp.speed_kmh * units.speedFactor).toFixed(1)} ${units.speedUnit}` });
    if (props.showAlt !== false) cells.push({ k: "ALT", v: `${Math.round(smp.alt * units.altFactor)} ${units.altUnit}` });
    if (props.showSlope !== false) cells.push({ k: "SLOPE", v: `${smp.slope.toFixed(0)}%` });
    if (props.showG !== false) cells.push({ k: "G-FORCE", v: `${smp.g_total.toFixed(2)} G` });
    if (props.showDist !== false) cells.push({ k: "DIST", v: formatDistance(smp.dist, unitSystem) });
    if (props.showTime !== false) cells.push({ k: "TIME", v: formatTimeMMSS(Math.max(0, videoTime - trimStart), false) });
    if (!cells.length) cells.push({ k: "SPEED", v: `${(smp.speed_kmh * units.speedFactor).toFixed(1)} ${units.speedUnit}` });

    const startX = badgeW + 6;
    const cw = Math.max(24, (w - startX - 6) / cells.length);
    cells.forEach((c, i) => {
      const cx = startX + cw * i + cw * 0.5;
      if (i > 0) {
        ctx.strokeStyle = "rgba(255,255,255,0.12)";
        ctx.beginPath(); ctx.moveTo(startX + cw * i, h * 0.2); ctx.lineTo(startX + cw * i, h * 0.8); ctx.stroke();
      }
      const kf = fitFontSize(ctx, c.k, cw - 6, h * 0.18, 7, "700", theme.fontUi);
      const vf = fitFontSize(ctx, c.v, cw - 8, h * 0.30, 8.5, "800", theme.fontMono);
      drawHaloText(ctx, c.k, cx, h * 0.30, { color: theme.muted, font: `700 ${kf}px ${theme.fontUi}`, align: "center", baseline: "middle", halo });
      drawHaloText(ctx, c.v, cx, h * 0.70, { color: theme.text, font: `800 ${vf}px ${theme.fontMono}`, align: "center", baseline: "middle", halo });
    });
    ctx.restore();
  },

  // 20. Custom Title / Location / Live Coordinates + Optional Custom Logo Badge
  title_badge(ctx, w, h, rc) {
    const { smp, theme, props, halo, snowBoost } = rc;
    drawWidgetPlate(ctx, w, h, theme, props, snowBoost);
    ctx.save();
    clipInsidePlate(ctx, w, h, theme, props);

    const pad = Math.max(8, w * 0.05);
    const logoImg = getCustomLogoImage(props.logoDataUrl);
    let leftOff = pad;
    if (logoImg) {
      const lSz = Math.min(h * 0.72, w * 0.28);
      ctx.drawImage(logoImg, pad, (h - lSz) / 2, lSz, lSz);
      leftOff = pad + lSz + 8;
    }

    const align = logoImg ? "left" : (props.align || "left");
    const availW = Math.max(24, w - leftOff - pad);
    const ax = align === "center" ? w * 0.5 : align === "right" ? w - pad : leftOff;
    const titleStr = props.title || "BOÍ TAÜLL";
    const subStr = props.showLiveCoords !== false && (smp.lat || smp.lon)
      ? `${Math.abs(smp.lat).toFixed(4)}° ${smp.lat >= 0 ? "N" : "S"}, ${Math.abs(smp.lon).toFixed(4)}° ${smp.lon >= 0 ? "E" : "W"}`
      : (props.subtitle || "GOPRO HERO 11");

    const tf = fitFontSize(ctx, titleStr, availW, h * 0.34, 9.5, "800", theme.fontDisplay);
    const sf = fitFontSize(ctx, subStr, availW, h * 0.21, 7.5, "700", theme.fontMono);
    drawHaloText(ctx, titleStr, ax, h * 0.34, { color: theme.text, font: `800 ${tf}px ${theme.fontDisplay}`, align, baseline: "middle", halo });
    drawHaloText(ctx, subStr, ax, h * 0.72, { color: theme.accent, font: `700 ${sf}px ${theme.fontMono}`, align, baseline: "middle", halo });
    ctx.restore();
  },
};
