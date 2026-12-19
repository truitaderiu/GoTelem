// GoTelem Studio — Main Application Controller (Local GPU Mode + Standalone GitHub Pages Web Mode)

import { t } from "./i18n.js?v=314";
import { THEMES, FONT_PACKS, BUILTIN_PRESETS, UNIT_SYSTEMS, formatTimeMMSS, formatDistance, sampleTelemetryAt, sampleHorizonAt } from "./themes.js?v=314";
import { WIDGET_CATALOG, getCatalogItem, renderHudFrame, setTileLoadedCallback, setDirectTileMode, prewarmMapTiles } from "./gauges.js?v=314";
import { renderTimeline, formatHoverTooltip, renderGpsDiffLab, hitTestTimelineTrim } from "./timeline.js?v=314";
import { extractGpmfFromBrowserFile, processTelemetryBrowser, buildDataExportBlob, createDemoTelemetryRaw } from "./gpmf-browser.js?v=314";
import { WebGLLensRenderer, LENS_PRESETS, ASPECT_RATIOS, DEFAULT_LENS_CONFIG, isLensPipelineActive } from "./lens-webgl.js?v=314";
import { exportVideoInBrowser, computeWebExportDimensions, probeWebEncoderSupport, computeTargetBitrateBps, detectMp4VideoFps } from "./web-exporter.js?v=316";
import { fetchSkiPistesForBounds, matchTrackToPistes, getDemoPisteTimeline } from "./ski-pistes.js?v=314";
import { initCloudDrive, scheduleCloudPush } from "./cloud-drive.js?v=314";

const DEFAULT_CUSTOM_THEME = {
  bgHex: "#0c121e",
  accent: "#00D2FF",
  accent2: "#FF3B5C",
  text: "#FFFFFF",
  font: "'Barlow Condensed', sans-serif",
  cornerStyle: "rounded",
  accentBar: "left",
};

const DEFAULT_GLOBAL = {
  unitSystem: "metric",
  timeSyncMs: 0,
  snowBoost: 0.55,
  opacity: 1.0,
  accentOverride: "",
  forceGlobalAccent: false,
  fontPack: "theme",
};

const DEFAULT_FILTERS = {
  min_fix: 3,
  max_dop: 6.0,
  max_speed: 250,
  max_jump: 25,
  smooth_gps: 5,
  smooth_imu: 5,
  repair: 1,
};

const DEFAULT_EXPORT_PREFS = {
  resolution: "1080p",
  aspect: "original",
  videoFps: "original",
  overlayFps: "30",
  codec: "h264",
  quality: "high",
};

const PREFS_STORAGE_KEY = "gotelem_prefs_v1";

const state = {
  lang: "ca",
  webMode: false,         // true when hosted statically (e.g. GitHub Pages) without Python backend
  demoPlaying: false,
  demoTimer: null,
  browserLibrary: [],     // Multi-video session clips in Web Mode: [{ id, name, file, url, size_mb, rawGpmf, videoMeta, telemetry, filterSig, pistesRaw, currentTime, trimStart, trimEnd }]
  activeBrowserClipId: "demo",
  browserRawGpmf: null,
  browserVideoFile: null,
  browserVideoUrl: null,
  browserVideoName: "Demo_BoiTaull_Hero11.MP4",

  serverInfo: null,
  videos: [],
  currentVideoPath: null,
  videoMeta: null,
  telemetry: null,
  useProxy: false,
  proxyStatus: { status: "none", progress: 0 },

  themeId: "redbull-alpine",
  customTheme: { ...DEFAULT_CUSTOM_THEME },
  lens: { ...DEFAULT_LENS_CONFIG },
  safeArea: "off",
  snapEnabled: true,
  cleanPreview: false,
  leftTab: "widgets",
  selectedWidgetId: null,
  widgets: [],
  rememberedWidgets: {},
  customPatterns: [],
  activePatternId: null,
  editingTemplateId: null,
  pistesRaw: null,
  pistesLoading: false,

  global: { ...DEFAULT_GLOBAL },
  filters: { ...DEFAULT_FILTERS },
  exportPrefs: { ...DEFAULT_EXPORT_PREFS },
  lanes: { speed: true, alt: true, g: true },

  currentTime: 0,
  trimStart: 0,
  trimEnd: 0,
  segments: [],
  activeSegmentId: null,
  activeTrimHandle: "in", // "in" | "out" for frame-by-frame nudging

  history: [],
  historyIdx: -1,

  exporting: false,
  exportCancelled: false,
  activeExportJobId: null,
  suggestedPresetId: null,
};

let widgetUidCounter = 1;
const $ = (id) => document.getElementById(id);

const videoEl = $("videoEl");
const demoBgCanvas = $("demoBgCanvas");
const lensCanvas = $("lensCanvas");
const lensRenderer = new WebGLLensRenderer(lensCanvas);
const hudCanvas = $("hudCanvas");
const hudCtx = hudCanvas.getContext("2d");
const timelineCanvas = $("timelineCanvas");
const timelineTooltip = $("timelineTooltip");

let toastTimer = null;
function showToast(msg) {
  const el = $("toastEl");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

// ---- 50-Step Undo / Redo ----
function snapshotState() {
  return JSON.stringify({ themeId: state.themeId, widgets: state.widgets, global: state.global, lens: state.lens });
}

function pushHistory() {
  const snap = snapshotState();
  if (state.history[state.historyIdx] === snap) return;
  state.history = state.history.slice(0, state.historyIdx + 1);
  state.history.push(snap);
  if (state.history.length > 50) state.history.shift();
  state.historyIdx = state.history.length - 1;
  updateUndoButtons();
}

function applySnapshot(snapStr) {
  const data = JSON.parse(snapStr);
  state.themeId = data.themeId;
  state.widgets = data.widgets;
  state.global = data.global;
  if (data.lens) state.lens = { ...DEFAULT_LENS_CONFIG, ...data.lens };
  if (state.selectedWidgetId && !state.widgets.some((w) => w.id === state.selectedWidgetId)) {
    state.selectedWidgetId = null;
    $("btnDeselectWidget").style.display = "none";
    $("inspectorTitle").textContent = t(state.lang, "inspectorGlobal");
  }
  $("themeSelect").value = state.themeId;
  layoutStage();
  renderLeftDock();
  renderInspector();
  updateUndoButtons();
  if (state.widgets.some((w) => w.type === "ski_piste")) ensureSkiPistesLoaded();
}

function undo() { if (state.historyIdx > 0) { state.historyIdx--; applySnapshot(state.history[state.historyIdx]); showToast("Desfet"); } }
function redo() { if (state.historyIdx < state.history.length - 1) { state.historyIdx++; applySnapshot(state.history[state.historyIdx]); showToast("Refet"); } }
function updateUndoButtons() {
  $("btnUndo").disabled = state.historyIdx <= 0;
  $("btnRedo").disabled = state.historyIdx >= state.history.length - 1;
}

// ---- Widget Helpers ----
function findFreeSlot(w, h) {
  const candidates = [
    [0.37, 0.22], [0.37, 0.38], [0.03, 0.30], [0.74, 0.34],
    [0.32, 0.52], [0.03, 0.50], [0.74, 0.50], [0.28, 0.16],
  ];
  const overlaps = (ax, ay, aw, ah, b) =>
    ax < b.x + b.w + 0.015 && ax + aw + 0.015 > b.x && ay < b.y + b.h + 0.015 && ay + ah + 0.015 > b.y;
  for (const [cx, cy] of candidates) {
    const x = Math.max(0.02, Math.min(0.98 - w, cx));
    const y = Math.max(0.03, Math.min(0.96 - h, cy));
    if (!state.widgets.some((other) => other.visible !== false && overlaps(x, y, w, h, other))) {
      return { x, y };
    }
  }
  return { x: Math.max(0.02, Math.min(0.96 - w, 0.35)), y: Math.max(0.04, Math.min(0.95 - h, 0.35)) };
}

function rememberWidgetLayout(w) {
  if (!w || !w.type) return;
  state.rememberedWidgets[w.type] = {
    x: w.x,
    y: w.y,
    w: w.w,
    h: w.h,
    opacity: w.opacity ?? 1.0,
    props: JSON.parse(JSON.stringify(w.props || {})),
  };
  try { localStorage.setItem("gotelem_remembered_widgets", JSON.stringify(state.rememberedWidgets)); } catch {}
  persistLocalPrefs(true);
}

// ---- Persistent User Prefs & Google Drive Sync Helpers ----
function ensurePatternShape(raw, idx = 0) {
  const p = raw && typeof raw === "object" ? raw : {};
  return {
    id: String(p.id || `tpl_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(p.name || "Plantilla").trim() || "Plantilla",
    description: String(p.description || "").trim(),
    theme: p.theme || "redbull-alpine",
    customTheme: p.customTheme ? { ...DEFAULT_CUSTOM_THEME, ...p.customTheme } : null,
    global: p.global ? { ...DEFAULT_GLOBAL, ...p.global } : null,
    lens: p.lens ? { ...DEFAULT_LENS_CONFIG, ...p.lens } : null,
    includeGlobal: p.includeGlobal !== false && Boolean(p.global),
    includeLens: Boolean(p.includeLens && p.lens),
    widgets: Array.isArray(p.widgets) ? JSON.parse(JSON.stringify(p.widgets)) : [],
    isDefault: Boolean(p.isDefault),
    updatedAt: p.updatedAt || new Date().toISOString(),
  };
}

function persistLocalPrefs(triggerCloud = true) {
  try {
    localStorage.setItem("gotelem_custom_theme", JSON.stringify(state.customTheme));
    localStorage.setItem("gotelem_remembered_widgets", JSON.stringify(state.rememberedWidgets));
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({
      global: state.global,
      filters: state.filters,
      exportPrefs: state.exportPrefs,
      lang: state.lang,
    }));
  } catch {}
  if (triggerCloud) scheduleCloudPush();
}

function loadLocalPrefs() {
  try {
    const savedCt = JSON.parse(localStorage.getItem("gotelem_custom_theme") || "null");
    if (savedCt && typeof savedCt === "object") state.customTheme = { ...DEFAULT_CUSTOM_THEME, ...savedCt };
    const savedRem = JSON.parse(localStorage.getItem("gotelem_remembered_widgets") || "null");
    if (savedRem && typeof savedRem === "object") state.rememberedWidgets = savedRem;
    const savedPrefs = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || "null");
    if (savedPrefs && typeof savedPrefs === "object") {
      if (savedPrefs.global) state.global = { ...DEFAULT_GLOBAL, ...savedPrefs.global };
      if (savedPrefs.filters) state.filters = { ...DEFAULT_FILTERS, ...savedPrefs.filters };
      if (savedPrefs.exportPrefs) state.exportPrefs = { ...DEFAULT_EXPORT_PREFS, ...savedPrefs.exportPrefs };
      if (savedPrefs.lang === "ca" || savedPrefs.lang === "en") state.lang = savedPrefs.lang;
    }
  } catch {}
}

async function persistCustomPatterns(triggerCloud = true) {
  state.customPatterns = state.customPatterns.map((p, i) => ensurePatternShape(p, i));
  try { localStorage.setItem("gotelem_patterns", JSON.stringify(state.customPatterns)); } catch {}
  if (!state.webMode) {
    try {
      await fetch("/api/patterns/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patterns: state.customPatterns }),
      });
    } catch {}
  }
  if (triggerCloud) scheduleCloudPush();
}

function buildCloudSnapshot() {
  return {
    kind: "gotelem_sync",
    version: 1,
    savedAt: new Date().toISOString(),
    customPatterns: state.customPatterns.map((p, i) => ensurePatternShape(p, i)),
    customTheme: { ...state.customTheme },
    rememberedWidgets: JSON.parse(JSON.stringify(state.rememberedWidgets || {})),
    global: { ...state.global },
    filters: { ...state.filters },
    exportPrefs: { ...state.exportPrefs },
    lang: state.lang,
  };
}

function computeSyncFingerprint(snap = null) {
  const s = snap || buildCloudSnapshot();
  const patterns = (Array.isArray(s.customPatterns) ? s.customPatterns : []).map((p) => {
    const norm = ensurePatternShape(p);
    return {
      id: norm.id,
      name: norm.name,
      description: norm.description,
      theme: norm.theme,
      customTheme: norm.customTheme,
      global: norm.global,
      lens: norm.lens,
      includeGlobal: norm.includeGlobal,
      includeLens: norm.includeLens,
      widgets: norm.widgets,
      isDefault: norm.isDefault,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify({
    patterns,
    customTheme: { ...DEFAULT_CUSTOM_THEME, ...(s.customTheme || {}) },
    rememberedWidgets: s.rememberedWidgets || {},
    global: { ...DEFAULT_GLOBAL, ...(s.global || {}) },
    filters: { ...DEFAULT_FILTERS, ...(s.filters || {}) },
    exportPrefs: { ...DEFAULT_EXPORT_PREFS, ...(s.exportPrefs || {}) },
    lang: s.lang || "ca",
  });
}

function isUntouchedDefaultSyncState() {
  return (
    state.customPatterns.length === 0 &&
    Object.keys(state.rememberedWidgets || {}).length === 0 &&
    JSON.stringify(state.global) === JSON.stringify(DEFAULT_GLOBAL) &&
    JSON.stringify(state.filters) === JSON.stringify(DEFAULT_FILTERS) &&
    JSON.stringify(state.customTheme) === JSON.stringify(DEFAULT_CUSTOM_THEME)
  );
}

async function applyCloudSnapshot(cloudData, mode = "replace") {
  if (!cloudData || typeof cloudData !== "object") return;
  const remotePatterns = (Array.isArray(cloudData.customPatterns) ? cloudData.customPatterns : []).map((p, i) => ensurePatternShape(p, i));

  if (mode === "merge") {
    const byId = new Map();
    const byName = new Map();
    for (const lp of state.customPatterns.map((p, i) => ensurePatternShape(p, i))) {
      byId.set(lp.id, lp);
      byName.set(lp.name.toLowerCase(), lp.id);
    }
    for (const rp of remotePatterns) {
      const existingId = byId.has(rp.id) ? rp.id : byName.get(rp.name.toLowerCase());
      if (existingId && byId.has(existingId)) {
        const cur = byId.get(existingId);
        const curTs = Date.parse(cur.updatedAt || 0) || 0;
        const remTs = Date.parse(rp.updatedAt || 0) || 0;
        if (remTs > curTs) byId.set(existingId, { ...rp, id: existingId });
      } else {
        byId.set(rp.id, rp);
        byName.set(rp.name.toLowerCase(), rp.id);
      }
    }
    state.customPatterns = [...byId.values()];
    if (cloudData.rememberedWidgets && typeof cloudData.rememberedWidgets === "object") {
      state.rememberedWidgets = { ...cloudData.rememberedWidgets, ...state.rememberedWidgets };
    }
    if (JSON.stringify(state.global) === JSON.stringify(DEFAULT_GLOBAL) && cloudData.global) {
      state.global = { ...DEFAULT_GLOBAL, ...cloudData.global };
    }
    if (JSON.stringify(state.customTheme) === JSON.stringify(DEFAULT_CUSTOM_THEME) && cloudData.customTheme) {
      state.customTheme = { ...DEFAULT_CUSTOM_THEME, ...cloudData.customTheme };
    }
  } else {
    state.customPatterns = remotePatterns;
    if (cloudData.customTheme) state.customTheme = { ...DEFAULT_CUSTOM_THEME, ...cloudData.customTheme };
    if (cloudData.rememberedWidgets && typeof cloudData.rememberedWidgets === "object") {
      state.rememberedWidgets = JSON.parse(JSON.stringify(cloudData.rememberedWidgets));
    }
    if (cloudData.global) state.global = { ...DEFAULT_GLOBAL, ...cloudData.global };
    if (cloudData.filters) state.filters = { ...DEFAULT_FILTERS, ...cloudData.filters };
    if (cloudData.exportPrefs) state.exportPrefs = { ...DEFAULT_EXPORT_PREFS, ...cloudData.exportPrefs };
    if (cloudData.lang === "ca" || cloudData.lang === "en") state.lang = cloudData.lang;
  }

  // Ensure at most one default template
  let foundDef = false;
  for (const p of state.customPatterns) {
    if (p.isDefault) {
      if (foundDef) p.isDefault = false;
      else foundDef = true;
    }
  }

  await persistCustomPatterns(false);
  persistLocalPrefs(false);
  applyLanguage();
  drawCurrentHud();
  renderLeftDock();
  renderInspector();
}

async function resetLocalSyncedData() {
  state.customPatterns = [];
  state.activePatternId = null;
  state.rememberedWidgets = {};
  state.customTheme = { ...DEFAULT_CUSTOM_THEME };
  state.global = { ...DEFAULT_GLOBAL };
  state.filters = { ...DEFAULT_FILTERS };
  state.exportPrefs = { ...DEFAULT_EXPORT_PREFS };
  try {
    localStorage.removeItem("gotelem_patterns");
    localStorage.removeItem("gotelem_custom_theme");
    localStorage.removeItem("gotelem_remembered_widgets");
    localStorage.removeItem(PREFS_STORAGE_KEY);
  } catch {}
  if (!state.webMode) {
    await persistCustomPatterns(false);
  }
  renderLeftDock();
  renderInspector();
  drawCurrentHud();
}

async function ensureSkiPistesLoaded(forceRecompute = false) {
  if (!state.telemetry) return;
  const pisteW = state.widgets.find((w) => w.type === "ski_piste");
  const minHoldSec = Number(pisteW?.props?.minHoldSec ?? 4.0);

  if (state.webMode && !state.browserVideoUrl) {
    state.telemetry.pisteTimeline = getDemoPisteTimeline(state.telemetry.duration_s || 60);
    drawCurrentHud();
    return;
  }
  if (!state.telemetry.bounds) return;

  if (state.pistesRaw?.length && !forceRecompute && state.telemetry.pisteTimeline?.length) return;
  if (state.pistesRaw?.length && forceRecompute) {
    state.telemetry.pisteTimeline = matchTrackToPistes(state.telemetry, state.pistesRaw, { minHoldSec });
    drawCurrentHud();
    return;
  }

  state.pistesLoading = true;
  state.pistesError = null;
  drawCurrentHud();
  try {
    const pistes = await fetchSkiPistesForBounds(state.telemetry.bounds, state.webMode);
    state.pistesRaw = pistes;
    state.telemetry.pisteTimeline = matchTrackToPistes(state.telemetry, pistes, { minHoldSec });
    const count = new Set(state.telemetry.pisteTimeline.filter((r) => !r.offPiste).map((r) => r.name)).size;
    if (count > 0) showToast(`🎿 ${count} pistes detectades`);
  } catch (err) {
    state.pistesError = String(err?.message || err);
    console.warn("Ski pistes fetch error:", err);
  } finally {
    state.pistesLoading = false;
    drawCurrentHud();
    if (state.widgets.find((w) => w.id === state.selectedWidgetId)?.type === "ski_piste") {
      renderInspector();
    }
  }
}

function createWidget(type, overrides = {}) {
  const cat = getCatalogItem(type);
  const id = `w_${widgetUidCounter++}_${Date.now().toString(36)}`;
  const w = overrides.w ?? (cat?.defW || 0.20);
  const h = overrides.h ?? (cat?.defH || 0.16);
  const pos = (overrides.x === undefined || overrides.y === undefined) ? findFreeSlot(w, h) : { x: overrides.x, y: overrides.y };
  return {
    id,
    type,
    x: overrides.x ?? pos.x,
    y: overrides.y ?? pos.y,
    w,
    h,
    opacity: overrides.opacity ?? 1.0,
    visible: overrides.visible ?? true,
    props: { ...(cat?.defProps || {}), ...(overrides.props || {}) },
  };
}

function applyPreset(presetObj, silent = false) {
  if (!presetObj) return;
  state.themeId = presetObj.theme || state.themeId;
  $("themeSelect").value = state.themeId;
  if (presetObj.customTheme) {
    state.customTheme = { ...DEFAULT_CUSTOM_THEME, ...presetObj.customTheme };
  }
  if (presetObj.includeGlobal !== false && presetObj.global) {
    state.global = { ...DEFAULT_GLOBAL, ...presetObj.global };
  }
  if (presetObj.includeLens && presetObj.lens) {
    state.lens = { ...DEFAULT_LENS_CONFIG, ...presetObj.lens };
  }
  state.widgets = (presetObj.widgets || []).map((w) => createWidget(w.type, w));
  state.activePatternId = presetObj.id || null;
  state.selectedWidgetId = null;
  if (presetObj.id === "vertical_reels") {
    state.safeArea = "9:16";
    $("safeAreaSelect").value = "9:16";
    renderSafeAreaGuides();
  }
  pushHistory();
  layoutStage();
  renderLeftDock();
  renderInspector();
  drawCurrentHud();
  if (state.widgets.some((w) => w.type === "ski_piste")) ensureSkiPistesLoaded();
  if (!silent) showToast(`Plantilla aplicada: ${presetObj.name_ca || presetObj.name}`);
}

// ---- Animated Alpine Backdrop (for GitHub Pages Demo Mode without private video!) ----
function drawDemoBackdrop(w, h, tSec, targetCanvas = demoBgCanvas) {
  const isStage = targetCanvas === demoBgCanvas;
  if (isStage) {
    if (!state.webMode || state.browserVideoUrl) {
      demoBgCanvas.style.display = "none";
      videoEl.style.display = "block";
      return;
    }
    demoBgCanvas.style.display = "block";
    videoEl.style.display = "none";
  }
  if (targetCanvas.width !== w || targetCanvas.height !== h) {
    targetCanvas.width = w;
    targetCanvas.height = h;
  }
  const ctx = targetCanvas.getContext("2d");
  const smp = sampleTelemetryAt(state.telemetry, tSec);
  // Match 1:1 physical GoPro camera roll so Linear + Horizon Lock cancels tilt to 0.00 deg!
  const rollRad = ((smp?.roll || 0) * Math.PI) / 180;

  ctx.save();
  // Sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, h * 0.55);
  sky.addColorStop(0, "#10284e");
  sky.addColorStop(0.55, "#3a78b5");
  sky.addColorStop(1, "#bcd8ee");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  ctx.translate(w * 0.5, h * 0.42);
  ctx.rotate(-rollRad);

  // Oversized sky backdrop inside rotated frame so steep rolls never reveal unrotated corners
  ctx.fillStyle = sky;
  ctx.fillRect(-w * 1.5, -h * 1.5, w * 3, h * 1.6);

  // Pyrenees mountain peaks
  ctx.fillStyle = "#5f7a98";
  ctx.beginPath();
  ctx.moveTo(-w * 1.5, h * 0.2);
  ctx.lineTo(-w * 0.85, -h * 0.14);
  ctx.lineTo(-w * 0.55, -h * 0.16);
  ctx.lineTo(-w * 0.25, -h * 0.04);
  ctx.lineTo(w * 0.08, -h * 0.22);
  ctx.lineTo(w * 0.38, -h * 0.06);
  ctx.lineTo(w * 0.65, -h * 0.18);
  ctx.lineTo(w * 1.1, -h * 0.10);
  ctx.lineTo(w * 1.5, h * 0.2);
  ctx.closePath();
  ctx.fill();

  // Bright snowy ski piste (great for testing Snow Contrast slider!)
  const snow = ctx.createLinearGradient(0, -h * 0.02, 0, h * 0.72);
  snow.addColorStop(0, "#eef5fc");
  snow.addColorStop(0.5, "#dde8f3");
  snow.addColorStop(1, "#c4d4e4");
  ctx.fillStyle = snow;
  ctx.fillRect(-w * 1.5, 0, w * 3, h * 1.6);

  // Moving perspective corduroy lines approaching the skier (driven by monotonic distance!)
  const distM = smp?.dist ?? (tSec * 14);
  const phase = (distM * 0.18) % 1;
  ctx.strokeStyle = "rgba(120, 148, 180, 0.30)";
  ctx.lineWidth = Math.max(1.2, h * 0.0022);
  for (let i = 0; i < 14; i++) {
    const f = Math.pow((i + phase) / 14, 2.2);
    const y = f * h * 0.78;
    ctx.beginPath();
    ctx.moveTo(-w * 1.5, y);
    ctx.lineTo(w * 1.5, y);
    ctx.stroke();
  }
  ctx.restore();

  // Subtle demo watermark (only on interactive stage preview, not exported MP4)
  if (isStage) {
    ctx.fillStyle = "rgba(12, 22, 40, 0.58)";
    ctx.font = `700 ${Math.max(10, Math.min(12, w * 0.02))}px 'JetBrains Mono', monospace`;
    ctx.textAlign = "center";
    ctx.fillText("DEMO WEB · Clica 'Obrir vídeo...' per carregar el teu MP4 GoPro (100% privat)", w * 0.5, h * 0.44);
  }
}

// ---- Stage Sizing, WebGL2 Digital Lenses & HUD Drawing ----
function getEffectiveStageAspect() {
  const srcAr = state.videoMeta ? state.videoMeta.width / state.videoMeta.height : 8 / 7;
  if (state.lens?.aspect && state.lens.aspect !== "original") {
    return ASPECT_RATIOS[state.lens.aspect]?.ratio || srcAr;
  }
  return srcAr;
}

function isStageFullscreen() {
  const area = $("stageArea");
  return Boolean(area && (document.fullscreenElement === area || document.webkitFullscreenElement === area));
}

let fsIdleTimer = null;
function scheduleFsBarAutoHide() {
  const area = $("stageArea");
  if (!area) return;
  clearTimeout(fsIdleTimer);
  area.classList.remove("fs-idle-hide");
  if (!isStageFullscreen()) return;
  const isPlaying = (state.webMode && !state.browserVideoUrl) ? state.demoPlaying : !videoEl.paused;
  if (!isPlaying) return;
  fsIdleTimer = setTimeout(() => {
    const stillPlaying = (state.webMode && !state.browserVideoUrl) ? state.demoPlaying : !videoEl.paused;
    if (isStageFullscreen() && stillPlaying) area.classList.add("fs-idle-hide");
  }, 2400);
}

async function toggleStageFullscreen() {
  const area = $("stageArea");
  if (!area) return;
  try {
    if (isStageFullscreen()) {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } else {
      if (area.requestFullscreen) await area.requestFullscreen();
      else if (area.webkitRequestFullscreen) area.webkitRequestFullscreen();
    }
  } catch (err) {
    showToast(`Pantalla completa no disponible: ${err.message || err}`);
  }
}

function layoutStage() {
  const area = $("stageArea");
  const frame = $("stageFrame");
  const isFs = isStageFullscreen();
  const banner = $("smartBanner");
  const bannerH = !isFs && banner && !banner.classList.contains("hidden") ? banner.offsetHeight + 8 : 0;
  const ar = getEffectiveStageAspect();
  const maxW = isFs ? Math.max(320, area.clientWidth) : Math.max(240, area.clientWidth - 28);
  const maxH = isFs ? Math.max(200, area.clientHeight) : Math.max(160, area.clientHeight - 74 - bannerH);

  let fw = maxW, fh = fw / ar;
  if (fh > maxH) { fh = maxH; fw = fh * ar; }
  fw = Math.round(fw);
  fh = Math.round(fh);
  frame.style.width = `${fw}px`;
  frame.style.height = `${fh}px`;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  hudCanvas.width = Math.round(fw * dpr);
  hudCanvas.height = Math.round(fh * dpr);

  renderSafeAreaGuides();
  renderWidgetHandles();
  drawCurrentHud();
  renderTimeline(timelineCanvas, state);
}

function drawCurrentHud() {
  if (!hudCanvas.width || !hudCanvas.height) return;
  const dpr = hudCanvas.width / Math.max(1, hudCanvas.clientWidth || 1);
  const lw = hudCanvas.width / dpr;
  const lh = hudCanvas.height / dpr;
  const isDemo = state.webMode && !state.browserVideoUrl;
  const lensActive = isLensPipelineActive(state.lens) && lensRenderer.ready;

  if (isDemo) {
    const srcW = state.videoMeta?.width || 1440;
    const srcH = state.videoMeta?.height || 1260;
    drawDemoBackdrop(lensActive ? Math.min(960, srcW) : Math.round(lw), lensActive ? Math.min(840, srcH) : Math.round(lh), state.currentTime);
  } else {
    demoBgCanvas.style.display = "none";
    videoEl.style.display = "block";
  }

  if (lensActive) {
    const srcEl = isDemo ? demoBgCanvas : videoEl;
    const srcW = isDemo ? demoBgCanvas.width : (videoEl.videoWidth || state.videoMeta?.width || 3840);
    const srcH = isDemo ? demoBgCanvas.height : (videoEl.videoHeight || state.videoMeta?.height || 3360);
    const hz = sampleHorizonAt(state.telemetry, state.currentTime + (state.global.timeSyncMs || 0) / 1000);
    const frameReady = isDemo || (videoEl.readyState >= 2 && videoEl.videoWidth > 0);
    if (frameReady) {
      const ok = lensRenderer.render(srcEl, Math.round(lw * dpr), Math.round(lh * dpr), srcW, srcH, state.lens, hz.roll, false, hz.zoomRoll);
      if (ok) {
        lensCanvas.style.display = "block";
        videoEl.style.opacity = "0";
        if (isDemo) demoBgCanvas.style.opacity = "0";
      }
    } else {
      // Mid-seek: keep the last warped WebGL2 frame visible so raw pillarboxed 8:7 video NEVER flashes black bars!
      lensCanvas.style.display = "block";
      videoEl.style.opacity = "0";
      if (isDemo) demoBgCanvas.style.opacity = "0";
    }
  } else {
    lensCanvas.style.display = "none";
    videoEl.style.opacity = "1";
    demoBgCanvas.style.opacity = "1";
  }

  hudCtx.save();
  hudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  renderHudFrame(hudCtx, lw, lh, state, state.currentTime);
  hudCtx.restore();
}

function getAspectCropRect(aspect) {
  if (!aspect || aspect === "off" || aspect === "original" || !state.videoMeta) {
    return { x: 0, y: 0, w: 1, h: 1 };
  }
  const ratios = { "16:9": 16 / 9, "9:16": 9 / 16, "4:3": 4 / 3, "1:1": 1.0 };
  const target = ratios[aspect];
  if (!target) return { x: 0, y: 0, w: 1, h: 1 };
  const srcAr = state.videoMeta.width / Math.max(1, state.videoMeta.height);
  if (srcAr > target + 0.005) { const w = target / srcAr; return { x: (1 - w) / 2, y: 0, w, h: 1 }; }
  if (srcAr < target - 0.005) { const h = srcAr / target; return { x: 0, y: (1 - h) / 2, w: 1, h }; }
  return { x: 0, y: 0, w: 1, h: 1 };
}

function syncSafeAreaControlAvailability() {
  const sel = $("safeAreaSelect");
  if (!sel) return;
  const isOriginal = !state.lens?.aspect || state.lens.aspect === "original";
  sel.disabled = !isOriginal;
  if (!isOriginal) {
    state.safeArea = "off";
    sel.value = "off";
    sel.title = "Les guies de retall només tenen sentit en format Original (8:7)";
  } else {
    sel.title = "Guies de retall i zona segura (format Original 8:7)";
  }
}

function renderSafeAreaGuides() {
  syncSafeAreaControlAvailability();
  const layer = $("safeMaskLayer");
  layer.innerHTML = "";
  if (state.safeArea === "off" || (state.lens?.aspect && state.lens.aspect !== "original")) return;
  const r = getAspectCropRect(state.safeArea);
  if (r.w >= 0.996 && r.h >= 0.996 && state.safeArea !== "9:16") return;
  const box = document.createElement("div");
  box.className = "safe-mask-crop";
  box.style.left = `${r.x * 100}%`;
  box.style.top = `${r.y * 100}%`;
  box.style.width = `${r.w * 100}%`;
  box.style.height = `${r.h * 100}%`;
  box.innerHTML = `<div class="safe-mask-tag">ZONA ${state.safeArea}</div>`;
  if (state.safeArea === "9:16") {
    box.innerHTML += `
      <div class="tiktok-deadzone" style="top:0;left:0;right:0;height:9%;">TOP UI</div>
      <div class="tiktok-deadzone" style="right:0;top:38%;width:17%;height:38%;">BOTONS</div>
      <div class="tiktok-deadzone" style="bottom:0;left:0;right:0;height:21%;">TEXT / ÀUDIO REELS</div>
    `;
  }
  layer.appendChild(box);
}

// ---- Drag, Resize & Magnetic Snap ----
function computeSnap(movingId, rect) {
  if (!state.snapEnabled) return { rect, lines: [] };
  const thresh = 0.012;
  const lines = [];
  const xTargets = [0.0, 0.015, 0.5, 0.985, 1.0, 1 / 3, 2 / 3];
  const yTargets = [0.0, 0.015, 0.5, 0.985, 1.0, 1 / 3, 2 / 3];

  if (state.safeArea !== "off") {
    const c = getAspectCropRect(state.safeArea);
    xTargets.push(c.x + 0.015, c.x + c.w - 0.015);
    yTargets.push(c.y + 0.02, c.y + c.h - 0.02);
  }
  for (const w of state.widgets) {
    if (w.id === movingId || w.visible === false) continue;
    xTargets.push(w.x, w.x + w.w / 2, w.x + w.w);
    yTargets.push(w.y, w.y + w.h / 2, w.y + w.h);
  }

  let { x, y, w, h } = rect;
  let bestDx = thresh + 1, snapX = null;
  for (const tx of xTargets) {
    for (const anchor of [x, x + w / 2, x + w]) {
      const d = tx - anchor;
      if (Math.abs(d) < Math.abs(bestDx)) { bestDx = d; snapX = tx; }
    }
  }
  if (Math.abs(bestDx) <= thresh && snapX !== null) {
    x += bestDx;
    lines.push({ orient: "vertical", pos: snapX, isCenter: Math.abs(snapX - 0.5) < 0.002 });
  }

  let bestDy = thresh + 1, snapY = null;
  for (const ty of yTargets) {
    for (const anchor of [y, y + h / 2, y + h]) {
      const d = ty - anchor;
      if (Math.abs(d) < Math.abs(bestDy)) { bestDy = d; snapY = ty; }
    }
  }
  if (Math.abs(bestDy) <= thresh && snapY !== null) {
    y += bestDy;
    lines.push({ orient: "horizontal", pos: snapY, isCenter: Math.abs(snapY - 0.5) < 0.002 });
  }
  return { rect: { x, y, w, h }, lines };
}

function showSnapLines(lines) {
  const layer = $("snapLinesLayer");
  layer.innerHTML = "";
  for (const l of lines) {
    const el = document.createElement("div");
    el.className = `snap-line ${l.orient}${l.isCenter ? " center" : ""}`;
    if (l.orient === "vertical") el.style.left = `${l.pos * 100}%`;
    else el.style.top = `${l.pos * 100}%`;
    layer.appendChild(el);
  }
}

function renderWidgetHandles() {
  const layer = $("widgetHandlesLayer");
  layer.innerHTML = "";
  const frame = $("stageFrame");

  for (const w of state.widgets) {
    if (w.visible === false) continue;
    const cat = getCatalogItem(w.type);
    const box = document.createElement("div");
    box.className = `widget-box${w.id === state.selectedWidgetId ? " selected" : ""}${w.props?.locked ? " locked" : ""}`;
    box.style.left = `${w.x * 100}%`;
    box.style.top = `${w.y * 100}%`;
    box.style.width = `${w.w * 100}%`;
    box.style.height = `${w.h * 100}%`;
    box.dataset.wid = w.id;

    const label = state.lang === "ca" ? (cat?.name_ca || w.type) : (cat?.name_en || w.type);
    box.innerHTML = `
      <div class="wb-label">${w.props?.locked ? "🔒 " : ""}${cat?.icon || ""} ${label}</div>
      ${w.props?.locked ? "" : `
      <div class="resize-handle nw" data-handle="nw"></div>
      <div class="resize-handle ne" data-handle="ne"></div>
      <div class="resize-handle sw" data-handle="sw"></div>
      <div class="resize-handle se" data-handle="se"></div>`}
    `;

    box.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      const handle = e.target.dataset.handle;
      selectWidget(w.id);
      if (w.props?.locked) return;

      const fRect = frame.getBoundingClientRect();
      const startMx = e.clientX, startMy = e.clientY;
      const orig = { x: w.x, y: w.y, w: w.w, h: w.h };
      let moved = false;

      const onMove = (ev) => {
        const dx = (ev.clientX - startMx) / fRect.width;
        const dy = (ev.clientY - startMy) / fRect.height;
        if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) moved = true;

        let next = { ...orig };
        if (!handle) {
          next.x = Math.max(0, Math.min(1 - orig.w, orig.x + dx));
          next.y = Math.max(0, Math.min(1 - orig.h, orig.y + dy));
          if (!ev.altKey) {
            const snapped = computeSnap(w.id, next);
            next = snapped.rect;
            next.x = Math.max(0, Math.min(1 - orig.w, next.x));
            next.y = Math.max(0, Math.min(1 - orig.h, next.y));
            showSnapLines(snapped.lines);
          } else showSnapLines([]);
        } else {
          if (handle.includes("e")) next.w = Math.max(0.03, Math.min(1 - orig.x, orig.w + dx));
          if (handle.includes("s")) next.h = Math.max(0.018, Math.min(1 - orig.y, orig.h + dy));
          if (handle.includes("w")) { const nw = Math.max(0.03, Math.min(orig.x + orig.w, orig.w - dx)); next.x = orig.x + (orig.w - nw); next.w = nw; }
          if (handle.includes("n")) { const nh = Math.max(0.018, Math.min(orig.y + orig.h, orig.h - dy)); next.y = orig.y + (orig.h - nh); next.h = nh; }
        }

        w.x = next.x; w.y = next.y; w.w = next.w; w.h = next.h;
        box.style.left = `${w.x * 100}%`;
        box.style.top = `${w.y * 100}%`;
        box.style.width = `${w.w * 100}%`;
        box.style.height = `${w.h * 100}%`;
        drawCurrentHud();
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        showSnapLines([]);
        if (moved) { pushHistory(); renderInspector(); }
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    layer.appendChild(box);
  }
}

function selectWidget(id) {
  state.selectedWidgetId = id;
  $("btnDeselectWidget").style.display = id ? "inline-flex" : "none";
  $("inspectorTitle").textContent = id ? t(state.lang, "inspectorWidget") : t(state.lang, "inspectorGlobal");
  document.querySelectorAll(".widget-box").forEach((el) => el.classList.toggle("selected", el.dataset.wid === id));
  renderInspector();
}

// ---- Left Dock (Click to Toggle Widget ON/OFF!) ----
function renderLeftDock() {
  const container = $("leftDockContent");
  container.innerHTML = "";

  if (state.leftTab === "widgets") {
    const cats = ["catSpeed", "catNav", "catDynamics", "catGraphs", "catBroadcast"];
    for (const catKey of cats) {
      const lbl = document.createElement("div");
      lbl.className = "section-label";
      lbl.textContent = t(state.lang, catKey);
      container.appendChild(lbl);

      const grid = document.createElement("div");
      grid.className = "widget-grid";
      for (const item of WIDGET_CATALOG.filter((c) => c.cat === catKey)) {
        const existing = state.widgets.filter((w) => w.type === item.type);
        const isActive = existing.length > 0;
        const btn = document.createElement("button");
        btn.className = `widget-tile${isActive ? " on-stage" : ""}`;
        const name = state.lang === "ca" ? item.name_ca : item.name_en;
        btn.title = isActive ? "Clica per treure aquest widget" : "Clica per afegir aquest widget";
        btn.innerHTML = `
          <div class="wt-head">
            <span>${item.icon}</span>
            ${isActive ? `<span class="wt-count">✓</span>` : `<span style="color:var(--text-muted);font-size:13px;">+</span>`}
          </div>
          <div class="wt-name">${name}</div>
        `;
        btn.onclick = () => {
          if (isActive) {
            // Toggle OFF: remember exact position, size & settings before removing!
            rememberWidgetLayout(existing[existing.length - 1]);
            const removedIds = new Set(existing.map((w) => w.id));
            state.widgets = state.widgets.filter((w) => w.type !== item.type);
            if (removedIds.has(state.selectedWidgetId)) state.selectedWidgetId = null;
            pushHistory();
            renderWidgetHandles();
            selectWidget(state.selectedWidgetId);
            renderLeftDock();
            drawCurrentHud();
            showToast(`− ${name}`);
          } else {
            const saved = state.rememberedWidgets[item.type];
            const nw = createWidget(item.type, saved ? { ...saved, props: { ...(saved.props || {}) } } : {});
            state.widgets.push(nw);
            pushHistory();
            renderWidgetHandles();
            selectWidget(nw.id);
            renderLeftDock();
            drawCurrentHud();
            if (item.type === "ski_piste") ensureSkiPistesLoaded();
            showToast(`+ ${name}`);
          }
        };
        grid.appendChild(btn);
      }
      container.appendChild(grid);
    }
    return;
  }

  if (state.leftTab === "lens") {
    const L = state.lens;
    container.innerHTML = `
      <div class="section-label">
        <span>📐 Format de Sortida (8:7 Open-Gate)</span>
        <button id="btnResetLens" class="btn-reset-mini" title="Restablir lent i format originals">↺ Original</button>
      </div>
      <div class="aspect-pills" id="lensAspectPills">
        ${Object.values(ASPECT_RATIOS).map((a) => `
          <button class="aspect-pill${L.aspect === a.id ? " active" : ""}" data-aspect="${a.id}">${a.label}</button>
        `).join("")}
      </div>

      <div class="section-label">🔭 Lent Digital GoPro (WebGL2 60fps)</div>
      <div id="lensCardsList">
        ${Object.values(LENS_PRESETS).map((lp) => `
          <div class="lens-card${L.lens === lp.id ? " active" : ""}" data-lens="${lp.id}">
            <div class="lc-title">
              <span>${state.lang === "ca" ? lp.name_ca : lp.name_en}</span>
              ${L.lens === lp.id ? `<span style="color:var(--accent);font-size:11px;">●</span>` : ""}
            </div>
            <div class="lc-desc">${lp.desc_ca}</div>
          </div>
        `).join("")}
      </div>

      <div class="section-label">🎯 Re-enquadrament</div>
      <div class="prop-group">
        ${renderRangeRow("lnZoom", "Zoom digital", L.zoom, 1.0, 2.5, 0.05, `${L.zoom.toFixed(2)}×`, "l:zoom", "Apropa l'enquadrament aprofitant la sobreresolució del sensor 8:7.")}
        ${renderRangeRow("lnPanY", "Inclinació vertical (Tilt)", L.panY, -1, 1, 0.02, `${Math.round(L.panY * 100)}%`, "l:panY", "Desplaça l'enquadrament amunt/avall dins l'alçada extra del sensor 8:7.")}
        ${renderRangeRow("lnPanX", "Desplaçament lateral (Pan)", L.panX, -1, 1, 0.02, `${Math.round(L.panX * 100)}%`, "l:panX", "Desplaça l'enquadrament esquerra/dreta (molt útil en 9:16 vertical).")}

        <details class="adv-details">
          <summary>Ajustos òptics avançats</summary>
          ${(L.lens === "superview" || L.lens === "hyperview")
            ? renderRangeRow("lnStretch", "Intensitat estirament (α)", L.stretchAlpha, 0.0, 1.0, 0.02, `${Math.round(L.stretchAlpha * 100)}%`, "l:stretchAlpha", "Controla la corba hiperbòlica calibrada sobre GoPro Quik (0% lineal uniforme, 85% rèplica exacta de Quik amb centre 1:1).")
            : ""}
          ${(L.lens === "linear" || L.lens === "linear_horizon")
            ? renderRangeRow("lnFishK", "Correcció Fisheye", L.fisheyeK, 0, 1.3, 0.05, `${Math.round(L.fisheyeK * 100)}%`, "l:fisheyeK", "Intensitat de la desdistorsió òptica equidistant GoPro Hero 11.")
            : ""}
          ${L.lens === "linear_horizon" ? `
            <div class="prop-row">
              <label class="prop-label">Rang Horizon Lock</label>
              <select id="lnHLock">
                <option value="360" ${L.horizonLockMode === "360" ? "selected" : ""}>360° Horizon Lock complet</option>
                <option value="45" ${L.horizonLockMode === "45" ? "selected" : ""}>Horizon Leveling (±45°)</option>
                <option value="25" ${L.horizonLockMode === "25" ? "selected" : ""}>Horizon Suau (±25°)</option>
              </select>
            </div>
            ${renderBoolRow("lnAutoZoom", "Auto-Zoom anti-vores negres", L.autoZoom !== false)}
          ` : ""}
          ${renderRangeRow("lnRollOff", "Rotació manual horitzó", L.rollOffsetDeg, -45, 45, 0.5, `${L.rollOffsetDeg.toFixed(1)}°`, "l:rollOffsetDeg", "Corregeix un suport de casc o pit lleugerament tort.")}
        </details>
      </div>
    `;

    container.querySelectorAll("[data-aspect]").forEach((btn) => {
      btn.onclick = () => {
        state.lens.aspect = btn.dataset.aspect;
        if (state.lens.aspect !== "original") {
          state.safeArea = "off";
          $("safeAreaSelect").value = "off";
        }
        pushHistory(); layoutStage(); renderLeftDock();
      };
    });
    container.querySelectorAll("[data-lens]").forEach((card) => {
      card.onclick = () => {
        const lid = card.dataset.lens;
        state.lens.lens = lid;
        const preset = LENS_PRESETS[lid];
        if (lid === "superview" || lid === "hyperview") {
          state.lens.stretchAlpha = preset.stretch;
          if (state.lens.aspect === "original") state.lens.aspect = "16:9";
        } else if (lid === "linear" || lid === "linear_horizon") {
          state.lens.fisheyeK = preset.fisheyeK;
        }
        pushHistory(); layoutStage(); renderLeftDock();
        showToast(`Lent: ${preset.name_ca}`);
      };
    });
    $("btnResetLens").onclick = () => {
      state.lens = { ...DEFAULT_LENS_CONFIG };
      pushHistory(); layoutStage(); renderLeftDock();
      showToast("Lent i format restablerts a 8:7 Wide original");
    };
    const bindLn = (id, key, fmt) => {
      const node = $(id);
      if (!node) return;
      node.oninput = (e) => {
        state.lens[key] = Number(e.target.value);
        const vs = $(`${id}_val`);
        if (vs) vs.textContent = fmt(state.lens[key]);
        drawCurrentHud();
      };
    };
    bindLn("lnZoom", "zoom", (v) => `${v.toFixed(2)}×`);
    bindLn("lnPanY", "panY", (v) => `${Math.round(v * 100)}%`);
    bindLn("lnPanX", "panX", (v) => `${Math.round(v * 100)}%`);
    bindLn("lnStretch", "stretchAlpha", (v) => `${Math.round(v * 100)}%`);
    bindLn("lnFishK", "fisheyeK", (v) => `${Math.round(v * 100)}%`);
    bindLn("lnRollOff", "rollOffsetDeg", (v) => `${v.toFixed(1)}°`);
    if ($("lnHLock")) $("lnHLock").onchange = (e) => { state.lens.horizonLockMode = e.target.value; drawCurrentHud(); };
    if ($("lnAutoZoom")) $("lnAutoZoom").onchange = (e) => { state.lens.autoZoom = e.target.checked; drawCurrentHud(); };
    container.querySelectorAll("[data-reset]").forEach((btn) => {
      btn.onclick = () => {
        const [, key] = btn.dataset.reset.split(":");
        const activePreset = LENS_PRESETS[state.lens.lens];
        if (key === "stretchAlpha" && activePreset && (state.lens.lens === "superview" || state.lens.lens === "hyperview")) {
          state.lens[key] = activePreset.stretch;
        } else if (key === "fisheyeK" && activePreset && (state.lens.lens === "linear" || state.lens.lens === "linear_horizon")) {
          state.lens[key] = activePreset.fisheyeK;
        } else {
          state.lens[key] = DEFAULT_LENS_CONFIG[key];
        }
        renderLeftDock(); drawCurrentHud();
      };
    });
    return;
  }

  if (state.leftTab === "presets") {
    const bar = document.createElement("div");
    bar.className = "tpl-toolbar";
    bar.innerHTML = `
      <button class="btn btn-primary btn-sm" id="btnNewTemplate">💾 Nova plantilla</button>
      <button class="btn btn-sm btn-icon" id="btnImportTemplates" title="Importar plantilles (.json)">📥</button>
      <button class="btn btn-sm btn-icon" id="btnExportTemplates" title="Exportar les meves plantilles (.json)">📤</button>
    `;
    container.appendChild(bar);
    bar.querySelector("#btnNewTemplate").onclick = () => openTemplateModal(null);
    bar.querySelector("#btnImportTemplates").onclick = () => $("templateImportInput")?.click();
    bar.querySelector("#btnExportTemplates").onclick = exportTemplatesJson;

    // 1. User Custom Templates FIRST (with full CRUD!)
    const clbl = document.createElement("div");
    clbl.className = "section-label";
    clbl.innerHTML = `<span>⭐ ${t(state.lang, "customPatterns")} (${state.customPatterns.length})</span>`;
    container.appendChild(clbl);

    if (!state.customPatterns.length) {
      const emptyBox = document.createElement("div");
      emptyBox.style.cssText = "font-size:11px;color:var(--text-muted);background:var(--bg-elevated);border:1px dashed var(--border-strong);border-radius:8px;padding:10px;line-height:1.45;margin-bottom:8px;";
      emptyBox.textContent = "Encara no tens plantilles pròpies. Configura els teus widgets, estil i lent i clica «Nova plantilla» per desar-la (i sincronitzar-la a Drive!).";
      container.appendChild(emptyBox);
    } else {
      const clist = document.createElement("div");
      clist.className = "card-list";
      const sortedCustom = [...state.customPatterns].sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
      for (const p of sortedCustom) {
        const card = document.createElement("div");
        card.className = `preset-card${state.activePatternId === p.id ? " is-active" : ""}`;
        const lensTag = p.includeLens && p.lens ? `<span class="pc-tag accent">${esc(LENS_PRESETS[p.lens.lens]?.name_ca || p.lens.lens)}</span>` : "";
        const aspectTag = p.includeLens && p.lens?.aspect && p.lens.aspect !== "original" ? `<span class="pc-tag">${esc(p.lens.aspect)}</span>` : "";
        card.innerHTML = `
          <div class="pc-title">
            <span style="display:flex;align-items:center;gap:2px;min-width:0;overflow:hidden;text-overflow:ellipsis;">
              <button type="button" class="pc-star-btn${p.isDefault ? " is-default" : ""}" data-act="default" title="${p.isDefault ? "Plantilla per defecte activa" : "Marcar com a plantilla per defecte en obrir"}">${p.isDefault ? "★" : "☆"}</button>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(p.name)}</span>
            </span>
            <span class="pc-tag">${p.widgets?.length || 0} w</span>
          </div>
          ${p.description ? `<div class="pc-desc">${esc(p.description)}</div>` : ""}
          <div class="pc-meta">
            <span class="pc-tag">${esc(THEMES[p.theme]?.name || p.theme || "Tema")}</span>
            ${lensTag}${aspectTag}
          </div>
          <div class="pc-actions">
            <button type="button" class="pc-action-btn" data-act="update" title="Actualitzar aquesta plantilla amb els widgets i estil actuals">💾 Desar</button>
            <button type="button" class="pc-action-btn" data-act="edit" title="Reanomenar i editar opcions">✏️ Editar</button>
            <button type="button" class="pc-action-btn" data-act="dup" title="Duplicar plantilla">⧉</button>
            <button type="button" class="pc-action-btn danger" data-act="del" title="Eliminar plantilla">🗑️</button>
          </div>
        `;
        card.onclick = (ev) => {
          if (ev.target.closest("button")) return;
          applyPreset(p);
        };
        card.querySelector('[data-act="default"]').onclick = (ev) => { ev.stopPropagation(); toggleDefaultTemplate(p.id); };
        card.querySelector('[data-act="update"]').onclick = (ev) => { ev.stopPropagation(); updateCustomTemplateFromStage(p.id); };
        card.querySelector('[data-act="edit"]').onclick = (ev) => { ev.stopPropagation(); openTemplateModal(p.id); };
        card.querySelector('[data-act="dup"]').onclick = (ev) => { ev.stopPropagation(); duplicateTemplateToCustom(p); };
        card.querySelector('[data-act="del"]').onclick = (ev) => { ev.stopPropagation(); deleteCustomTemplate(p.id); };
        clist.appendChild(card);
      }
      container.appendChild(clist);
    }

    // 2. Built-in Professional Presets (with 1-click Clone to Custom!)
    const lbl = document.createElement("div");
    lbl.className = "section-label";
    lbl.textContent = t(state.lang, "builtinPresets");
    container.appendChild(lbl);

    const list = document.createElement("div");
    list.className = "card-list";
    for (const p of Object.values(BUILTIN_PRESETS)) {
      const card = document.createElement("div");
      card.className = `preset-card${state.activePatternId === p.id ? " is-active" : ""}`;
      const isSug = state.suggestedPresetId === p.id;
      card.innerHTML = `
        <div class="pc-title">
          <span>${state.lang === "ca" ? p.name_ca : p.name_en}</span>
          <span style="display:flex;align-items:center;gap:4px;">
            ${isSug ? `<span style="font-size:9px;color:#04101f;background:var(--accent);padding:1px 5px;border-radius:99px;">REC.</span>` : ""}
            <button type="button" class="btn-reset-mini" data-act="clone" title="Copiar a «Les meves plantilles» per personalitzar-la">⧉ Copiar</button>
          </span>
        </div>
        <div class="pc-desc">${state.lang === "ca" ? p.desc_ca : p.desc_en}</div>
      `;
      card.onclick = (ev) => {
        if (ev.target.closest("button")) return;
        applyPreset(p);
      };
      card.querySelector('[data-act="clone"]').onclick = (ev) => {
        ev.stopPropagation();
        duplicateTemplateToCustom({
          name: state.lang === "ca" ? p.name_ca : p.name_en,
          description: state.lang === "ca" ? p.desc_ca : p.desc_en,
          theme: p.theme,
          widgets: p.widgets,
        });
      };
      list.appendChild(card);
    }
    container.appendChild(list);
    return;
  }

  // Moments Tab
  if (!state.telemetry) {
    container.innerHTML = `<div style="color:var(--text-muted);padding:12px;">${t(state.lang, "noMoments")}</div>`;
    return;
  }
  const hl = state.telemetry.highlights || { events: [], jumps: [], glitch_zones: [] };
  const u = UNIT_SYSTEMS[state.global.unitSystem] || UNIT_SYSTEMS.metric;

  const lbl1 = document.createElement("div");
  lbl1.className = "section-label";
  lbl1.textContent = "⚡ Rècords i Moments Clau";
  container.appendChild(lbl1);

  const list = document.createElement("div");
  list.className = "card-list";
  const metaMap = {
    top_speed: { icon: "⚡", title: "Velocitat Màxima", fmt: (e) => `${(e.value * u.speedFactor).toFixed(1)} ${u.speedUnit}` },
    max_g: { icon: "🔥", title: "Força G Màxima", fmt: (e) => `${e.value.toFixed(2)} G` },
    steepest_slope: { icon: "⛰️", title: "Pendent Més Fort", fmt: (e) => `${e.value.toFixed(1)}%` },
    max_lean: { icon: "⛷️", title: "Carving / Inclinació Màx.", fmt: (e) => `${e.value.toFixed(0)}°` },
    biggest_jump: { icon: "🚀", title: "Salt Més Llarg (Airtime)", fmt: (e) => `${e.value.toFixed(2)}s (${e.landing_g}G)` },
  };
  for (const ev of hl.events) {
    const m = metaMap[ev.type] || { icon: "★", title: ev.type, fmt: (e) => String(e.value) };
    const card = document.createElement("div");
    card.className = `moment-card type-${ev.type}`;
    card.innerHTML = `
      <div class="moment-head"><span>${m.icon} ${m.title}</span><span class="moment-val">${m.fmt(ev)}</span></div>
      <div style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);">t = ${formatTimeMMSS(ev.t, true)}</div>
      <div class="moment-actions">
        <button class="btn btn-sm" data-act="jump">▶ ${t(state.lang, "jumpTo")}</button>
        <button class="btn btn-sm" data-act="trim">✂️ ${t(state.lang, "frameClip")}</button>
      </div>
    `;
    card.querySelector('[data-act="jump"]').onclick = () => seekTo(ev.t);
    card.querySelector('[data-act="trim"]').onclick = () => {
      const dur = getClipDuration();
      const s = Math.max(0, ev.t - 5);
      const e = Math.min(dur, ev.t + 5);
      state.segments = [{ id: "seg_1", start: s, end: Math.max(s + 0.2, e) }];
      state.activeSegmentId = "seg_1";
      state.activeTrimHandle = "in";
      ensureValidSegments();
      renderSegmentPills();
      seekTo(state.trimStart);
      showToast(`Retallat: ${formatTimeMMSS(state.trimStart)} – ${formatTimeMMSS(state.trimEnd)}`);
    };
    list.appendChild(card);
  }
  container.appendChild(list);

  if (hl.jumps?.length) {
    const jLbl = document.createElement("div");
    jLbl.className = "section-label";
    jLbl.textContent = `🚀 Salts Detectats (${hl.jumps.length})`;
    container.appendChild(jLbl);
    const jList = document.createElement("div");
    jList.className = "card-list";
    hl.jumps.forEach((j, idx) => {
      const card = document.createElement("div");
      card.className = "moment-card type-jump";
      card.innerHTML = `
        <div class="moment-head"><span>Salt #${idx + 1}</span><span class="moment-val">${j.airtime_s.toFixed(2)}s · ${j.landing_g.toFixed(1)}G</span></div>
        <div class="moment-actions">
          <button class="btn btn-sm" data-act="jump">▶ ${formatTimeMMSS(j.t_start, true)}</button>
          <button class="btn btn-sm" data-act="trim">✂️ ±4s</button>
        </div>
      `;
      card.querySelector('[data-act="jump"]').onclick = () => seekTo(Math.max(0, j.t_start - 0.5));
      card.querySelector('[data-act="trim"]').onclick = () => {
        const dur = getClipDuration();
        const s = Math.max(0, j.t_start - 3.5);
        const e = Math.min(dur, j.t_end + 3.5);
        state.segments = [{ id: "seg_1", start: s, end: Math.max(s + 0.2, e) }];
        state.activeSegmentId = "seg_1";
        state.activeTrimHandle = "in";
        ensureValidSegments();
        renderSegmentPills();
        seekTo(state.trimStart);
        showToast(`Retallat: ${formatTimeMMSS(state.trimStart)} – ${formatTimeMMSS(state.trimEnd)}`);
      };
      jList.appendChild(card);
    });
    container.appendChild(jList);
  }

  if (hl.glitch_zones?.length) {
    const gLbl = document.createElement("div");
    gLbl.className = "section-label";
    gLbl.textContent = `⚠️ Zones GPS Reparades (${hl.glitch_zones.length})`;
    container.appendChild(gLbl);
    const gList = document.createElement("div");
    gList.className = "card-list";
    hl.glitch_zones.slice(0, 8).forEach((gz) => {
      const card = document.createElement("div");
      card.className = "moment-card type-glitch";
      card.innerHTML = `
        <div class="moment-head"><span>Glitch GPS interpolat</span><span class="moment-val">${(gz.t_end - gz.t_start).toFixed(1)}s</span></div>
        <div class="moment-actions">
          <button class="btn btn-sm" data-act="jump">▶ ${formatTimeMMSS(gz.t_start)}–${formatTimeMMSS(gz.t_end)}</button>
          <button class="btn btn-sm" data-act="lab">🛰️ Diff Lab</button>
        </div>
      `;
      card.querySelector('[data-act="jump"]').onclick = () => seekTo(gz.t_start);
      card.querySelector('[data-act="lab"]').onclick = openGpsDiffLab;
      gList.appendChild(card);
    });
    container.appendChild(gList);
  }
}

// ---- Inspector Builder Helpers ----
function renderBoolRow(id, label, checked, tip = "") {
  return `<div class="prop-row-inline">
    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;min-width:0;">
      <input type="checkbox" id="${id}" ${checked ? "checked" : ""} />
      <span style="overflow:hidden;text-overflow:ellipsis;">${label}</span>
    </label>
    ${tip ? `<span class="help-tip" title="${tip}">?</span>` : ""}
  </div>`;
}

function renderRangeRow(id, label, val, min, max, step, displayVal, resetKey = "", tip = "") {
  return `<div class="prop-row">
    <div class="prop-label">
      <span style="display:inline-flex;align-items:center;gap:5px;">${label}${tip ? `<span class="help-tip" title="${tip}">?</span>` : ""}</span>
      <span class="val"><span id="${id}_val">${displayVal}</span>${resetKey ? `<button class="btn-reset-mini" data-reset="${resetKey}" title="Tornar al valor per defecte">↺</button>` : ""}</span>
    </div>
    <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${val}" />
  </div>`;
}

// ---- Right Contextual Inspector (Global + ALL 20 Widgets!) ----
function renderInspector() {
  const el = $("inspectorContent");
  const w = state.widgets.find((item) => item.id === state.selectedWidgetId);

  if (!w) {
    const st = state.telemetry?.stats;
    const dg = state.telemetry?.diagnostics;
    const u = UNIT_SYSTEMS[state.global.unitSystem] || UNIT_SYSTEMS.metric;

    el.innerHTML = `
      ${st ? `
      <div class="stats-mini">
        <div class="stat-box"><div class="sb-k">Vel. Màx</div><div class="sb-v">${(st.max_speed_kmh * u.speedFactor).toFixed(1)} ${u.speedUnit}</div></div>
        <div class="stat-box"><div class="sb-k">Desnivell ↓</div><div class="sb-v">${Math.round(st.alt_drop_m * u.altFactor)} ${u.altUnit}</div></div>
        <div class="stat-box"><div class="sb-k">Distància</div><div class="sb-v">${formatDistance(st.total_dist_m, state.global.unitSystem)}</div></div>
        <div class="stat-box"><div class="sb-k">Força G Màx</div><div class="sb-v">${st.max_g.toFixed(2)} G</div></div>
      </div>` : ""}

      <div class="prop-group">
        <div class="prop-row">
          <label class="prop-label">${t(state.lang, "units")}</label>
          <select id="inpUnits">
            <option value="metric" ${state.global.unitSystem === "metric" ? "selected" : ""}>${t(state.lang, "unitMetric")}</option>
            <option value="imperial" ${state.global.unitSystem === "imperial" ? "selected" : ""}>${t(state.lang, "unitImperial")}</option>
            <option value="nautical" ${state.global.unitSystem === "nautical" ? "selected" : ""}>${t(state.lang, "unitNautical")}</option>
          </select>
        </div>
        ${renderRangeRow("inpTimeSync", t(state.lang, "timeSync"), state.global.timeSyncMs, -3000, 3000, 50, `${state.global.timeSyncMs} ms`, "g:timeSyncMs", "Desplaça la telemetria endavant o enrere si notes un petit retard respecte la imatge.")}
        ${renderRangeRow("inpSnowBoost", t(state.lang, "snowBoost"), state.global.snowBoost, 0, 1, 0.05, `${Math.round(state.global.snowBoost * 100)}%`, "g:snowBoost", "0% = vidre ultranet sense contorn; 100% = fons fosc i contorn gruixut per neu molt brillant.")}
        ${renderRangeRow("inpGlobalOp", t(state.lang, "globalOpacity"), state.global.opacity, 0.2, 1, 0.05, `${Math.round(state.global.opacity * 100)}%`, "g:opacity", "Transparència general de tots els widgets.")}

        <div class="prop-row" style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08);">
          <div class="prop-label">
            <span>Color d'accent global</span>
            <span class="val">${state.global.accentOverride || "Tema"} <button class="btn-reset-mini" data-reset="g:accentOverride" title="Usar color del tema">↺</button></span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;">
            <input type="color" id="inpGlobalAccent" value="${state.global.accentOverride || (THEMES[state.themeId]?.accent || "#00d2ff")}" title="Canvia el color d'accent de tots els widgets alhora" />
            ${["#00D2FF", "#FFCC00", "#FF2A54", "#00E676", "#FF6D00", "#FFFFFF"].map((hex) => `
              <button type="button" class="swatch-btn" data-global-swatch="${hex}" title="${hex}" style="width:20px;height:20px;border-radius:50%;border:2px solid ${state.global.accentOverride === hex ? "#fff" : "rgba(255,255,255,0.22)"};background:${hex};cursor:pointer;padding:0;"></button>
            `).join("")}
          </div>
          ${renderBoolRow("inpForceGlobalAccent", "Prioritzar sobre colors individuals", Boolean(state.global.forceGlobalAccent), "Si està actiu, el color global mana sobre tots els widgets sense esborrar el seu color individual.")}
          ${(() => {
            const customCnt = state.widgets.filter((x) => Boolean(x.props?.accentColor)).length;
            return customCnt > 0
              ? `<div style="display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:var(--text-muted);margin-top:4px;">
                   <span>${customCnt} widget${customCnt > 1 ? "s" : ""} amb color propi</span>
                   <button type="button" id="btnUnifyAccents" class="btn-reset-mini" title="Esborra els colors individuals perquè tots segueixin el color global">Unificar tots</button>
                 </div>`
              : "";
          })()}
        </div>

        <div class="prop-row" style="margin-top:8px;">
          <div class="prop-label">
            <span>Paquet de tipografies</span>
            <span class="val"><button class="btn-reset-mini" data-reset="g:fontPack" title="Usar font del tema">↺</button></span>
          </div>
          <select id="inpFontPack">
            ${Object.values(FONT_PACKS).map((fp) => `<option value="${fp.id}" ${(state.global.fontPack || "theme") === fp.id ? "selected" : ""}>${fp.name}</option>`).join("")}
          </select>
        </div>
      </div>

      ${state.themeId === "custom" ? `
      <div class="section-label">
        <span>🎨 Editor de Tema Personalitzat</span>
        <button id="btnResetCustomTheme" class="btn-reset-mini">↺ Reset</button>
      </div>
      <div class="prop-group">
        <div class="prop-grid-2">
          <div class="prop-row-inline"><span>Accent 1</span><input type="color" id="ctAcc1" value="${state.customTheme.accent}" /></div>
          <div class="prop-row-inline"><span>Accent 2</span><input type="color" id="ctAcc2" value="${state.customTheme.accent2}" /></div>
          <div class="prop-row-inline"><span>Text</span><input type="color" id="ctText" value="${state.customTheme.text}" /></div>
          <div class="prop-row-inline"><span>Fons</span><input type="color" id="ctBg" value="${state.customTheme.bgHex}" /></div>
        </div>
        <div class="prop-row" style="margin-top:6px;">
          <label class="prop-label">Tipografia HUD</label>
          <select id="ctFont">
            <option value="'Barlow Condensed', sans-serif" ${state.customTheme.font.includes("Barlow") ? "selected" : ""}>Barlow Condensed (Esportiu)</option>
            <option value="'Inter', sans-serif" ${state.customTheme.font.includes("Inter") ? "selected" : ""}>Inter (Minimal Glass)</option>
            <option value="'JetBrains Mono', monospace" ${state.customTheme.font.includes("JetBrains") ? "selected" : ""}>JetBrains Mono (Tàctic)</option>
            <option value="'Space Grotesk', sans-serif" ${state.customTheme.font.includes("Space") ? "selected" : ""}>Space Grotesk (Modern)</option>
            <option value="'Orbitron', sans-serif" ${state.customTheme.font.includes("Orbitron") ? "selected" : ""}>Orbitron (Futurista)</option>
          </select>
        </div>
        <div class="prop-row">
          <label class="prop-label">Estil de cantonades</label>
          <select id="ctCorner">
            <option value="rounded" ${state.customTheme.cornerStyle === "rounded" ? "selected" : ""}>Arrodonides</option>
            <option value="chamfer" ${state.customTheme.cornerStyle === "chamfer" ? "selected" : ""}>Xamfrà F1</option>
            <option value="reticle" ${state.customTheme.cornerStyle === "reticle" ? "selected" : ""}>Retícula Tàctica</option>
          </select>
        </div>
      </div>` : ""}

      <div class="section-label">
        <span>${t(state.lang, "gpsRepairTitle")}</span>
        <button id="btnResetAllTech" class="btn-reset-mini" title="Restablir tots els filtres GPS als valors recomanats">↺ Per defecte</button>
      </div>
      <div class="prop-group">
        ${dg ? `<div style="font-size:11px;margin-bottom:8px;color:var(--text-muted);line-height:1.45;">
          Font: <b style="color:var(--accent)">${state.telemetry.gps_source}</b> · ${state.telemetry.camera_model}<br/>
          Salut GPS: <b style="color:var(--text)">${dg.health_pct}%</b> (${dg.valid_gps_points}/${dg.raw_gps_points}) · Reparats: <b>${dg.repaired_points}</b><br/>
          DOP: <b>${dg.dop_min ?? "-"} – ${dg.dop_max ?? "-"}</b> · Teleports GPS: <b>${dg.jump_spike_count}</b>${dg.raw_max_jump_m > 25 ? ` (màx ${Math.round(dg.raw_max_jump_m)}m)` : ""}
        </div>` : ""}
        <div class="prop-row">
          <div class="prop-label">
            <span style="display:inline-flex;align-items:center;gap:5px;">${t(state.lang, "minFix")}<span class="help-tip" title="3D exigeix senyal de 4+ satèl·lits (lat, lon i altitud fiables). 2D només dona posició plana.">?</span></span>
            <span class="val">${state.filters.min_fix}D <button class="btn-reset-mini" data-reset="f:min_fix">↺</button></span>
          </div>
          <select id="inpMinFix">
            <option value="0" ${state.filters.min_fix === 0 ? "selected" : ""}>0 (Tots)</option>
            <option value="2" ${state.filters.min_fix === 2 ? "selected" : ""}>2 (2D + 3D)</option>
            <option value="3" ${state.filters.min_fix === 3 ? "selected" : ""}>3 (Només 3D recomanat)</option>
          </select>
        </div>
        ${renderRangeRow("inpMaxDop", t(state.lang, "maxDop"), state.filters.max_dop, 2, 25, 0.5, state.filters.max_dop, "f:max_dop", "Dilution of Precision: com més baix, més precís. Recomanat: 6.0 (valors >10 solen ser errors de rebot en muntanya).")}
        ${renderRangeRow("inpSmoothGps", t(state.lang, "smoothGps"), state.filters.smooth_gps, 1, 21, 2, state.filters.smooth_gps, "f:smooth_gps", "Finestra de mitjana mòbil per eliminar vibracions del GPS. Recomanat: 5.")}
        ${renderRangeRow("inpSmoothImu", t(state.lang, "smoothImu"), state.filters.smooth_imu, 1, 21, 2, state.filters.smooth_imu, "f:smooth_imu", "Suavitzat de l'acceleròmetre (forces G) i inclinació (GRAV). Recomanat: 5.")}
        ${renderBoolRow("inpRepair", t(state.lang, "repairSpikes"), Boolean(state.filters.repair), "Interpola suaument els trams corruptes o amb DOP alt en lloc de deixar salts.")}
        <button id="btnOpenLabFromInsp" class="btn btn-sm" style="width:100%;margin-top:8px;">🛰️ ${t(state.lang, "openDiffLab")}</button>
      </div>

      ${state.videoMeta ? `
      <div class="prop-group" style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);line-height:1.5;">
        ${state.videoMeta.width}×${state.videoMeta.height} @ ${state.videoMeta.fps}fps<br/>
        ${(state.videoMeta.video_codec || "VIDEO").toUpperCase()}${state.videoMeta.bitrate_mbps ? ` · ${state.videoMeta.bitrate_mbps} Mbps` : ""}${state.videoMeta.size_bytes ? ` · ${(state.videoMeta.size_bytes / 1048576).toFixed(0)} MB` : ""}<br/>
        Streams: ${(state.telemetry?.streams_found || []).join(", ")}
      </div>` : ""}
    `;

    $("inpUnits").onchange = (e) => { state.global.unitSystem = e.target.value; persistLocalPrefs(true); drawCurrentHud(); renderInspector(); renderLeftDock(); };
    $("inpTimeSync").oninput = (e) => { state.global.timeSyncMs = Number(e.target.value); $("inpTimeSync_val").textContent = `${state.global.timeSyncMs} ms`; drawCurrentHud(); };
    $("inpTimeSync").onchange = () => persistLocalPrefs(true);
    $("inpSnowBoost").oninput = (e) => { state.global.snowBoost = Number(e.target.value); $("inpSnowBoost_val").textContent = `${Math.round(state.global.snowBoost * 100)}%`; drawCurrentHud(); };
    $("inpSnowBoost").onchange = () => persistLocalPrefs(true);
    $("inpGlobalOp").oninput = (e) => { state.global.opacity = Number(e.target.value); $("inpGlobalOp_val").textContent = `${Math.round(state.global.opacity * 100)}%`; drawCurrentHud(); };
    $("inpGlobalOp").onchange = () => persistLocalPrefs(true);
    $("inpGlobalAccent").oninput = (e) => { state.global.accentOverride = e.target.value; drawCurrentHud(); };
    $("inpGlobalAccent").onchange = () => { pushHistory(); persistLocalPrefs(true); renderInspector(); };
    $("inpForceGlobalAccent").onchange = (e) => { state.global.forceGlobalAccent = e.target.checked; pushHistory(); persistLocalPrefs(true); renderInspector(); drawCurrentHud(); };
    if ($("btnUnifyAccents")) $("btnUnifyAccents").onclick = () => {
      state.widgets.forEach((item) => { if (item.props) delete item.props.accentColor; });
      pushHistory(); renderInspector(); drawCurrentHud();
      showToast("Tots els widgets ara segueixen el color global!");
    };
    el.querySelectorAll("[data-global-swatch]").forEach((btn) => {
      btn.onclick = () => { state.global.accentOverride = btn.dataset.globalSwatch; pushHistory(); persistLocalPrefs(true); renderInspector(); drawCurrentHud(); };
    });
    $("inpFontPack").onchange = (e) => { state.global.fontPack = e.target.value; pushHistory(); persistLocalPrefs(true); drawCurrentHud(); };

    const saveCt = () => {
      persistLocalPrefs(true);
      drawCurrentHud();
    };
    if ($("ctAcc1")) $("ctAcc1").oninput = (e) => { state.customTheme.accent = e.target.value; saveCt(); };
    if ($("ctAcc2")) $("ctAcc2").oninput = (e) => { state.customTheme.accent2 = e.target.value; saveCt(); };
    if ($("ctText")) $("ctText").oninput = (e) => { state.customTheme.text = e.target.value; saveCt(); };
    if ($("ctBg")) $("ctBg").oninput = (e) => { state.customTheme.bgHex = e.target.value; saveCt(); };
    if ($("ctFont")) $("ctFont").onchange = (e) => { state.customTheme.font = e.target.value; saveCt(); };
    if ($("ctCorner")) $("ctCorner").onchange = (e) => { state.customTheme.cornerStyle = e.target.value; saveCt(); };
    if ($("btnResetCustomTheme")) $("btnResetCustomTheme").onclick = () => { state.customTheme = { ...DEFAULT_CUSTOM_THEME }; saveCt(); renderInspector(); };

    const onFilterChange = debounce(() => reloadTelemetryWithFilters(), 140);
    $("inpMinFix").onchange = (e) => { state.filters.min_fix = Number(e.target.value); reloadTelemetryWithFilters(); };
    $("inpMaxDop").oninput = (e) => { state.filters.max_dop = Number(e.target.value); $("inpMaxDop_val").textContent = state.filters.max_dop; onFilterChange(); };
    $("inpSmoothGps").oninput = (e) => { state.filters.smooth_gps = Number(e.target.value); $("inpSmoothGps_val").textContent = state.filters.smooth_gps; onFilterChange(); };
    $("inpSmoothImu").oninput = (e) => { state.filters.smooth_imu = Number(e.target.value); $("inpSmoothImu_val").textContent = state.filters.smooth_imu; onFilterChange(); };
    $("inpRepair").onchange = (e) => { state.filters.repair = e.target.checked ? 1 : 0; reloadTelemetryWithFilters(); };
    $("btnOpenLabFromInsp").onclick = openGpsDiffLab;

    $("btnResetAllTech").onclick = () => {
      state.filters = { ...DEFAULT_FILTERS };
      reloadTelemetryWithFilters();
      showToast("Filtres GPS restablerts als valors recomanats");
    };

    el.querySelectorAll("[data-reset]").forEach((btn) => {
      btn.onclick = () => {
        const [scope, key] = btn.dataset.reset.split(":");
        if (scope === "g") {
          state.global[key] = DEFAULT_GLOBAL[key];
          persistLocalPrefs(true);
          renderInspector();
          drawCurrentHud();
        } else if (scope === "f") {
          state.filters[key] = DEFAULT_FILTERS[key];
          persistLocalPrefs(true);
          reloadTelemetryWithFilters();
        }
        showToast("Valor restablert per defecte");
      };
    });
    return;
  }

  // ---- SELECTED WIDGET INSPECTOR (ALL 20 WIDGETS!) ----
  const cat = getCatalogItem(w.type);
  const wName = state.lang === "ca" ? (cat?.name_ca || w.type) : (cat?.name_en || w.type);
  const p = w.props || (w.props = {});
  const theme = THEMES[state.themeId] || THEMES["redbull-alpine"];

  // Build widget-specific Basic & Advanced controls cleanly (Golden Rule: simple upfront, extra inside collapsible <details>)
  let basicHtml = "";
  let advHtml = "";

  switch (w.type) {
    case "speed_arc":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Estil Arc</label>
          <select id="wpStyle"><option value="segmented" ${p.style !== "smooth" ? "selected" : ""}>Segmentat F1</option><option value="smooth" ${p.style === "smooth" ? "selected" : ""}>Arc Suau Gradient</option></select>
        </div>
        ${renderBoolRow("wpShowPeak", "Mostrar marcador de vel. màxima", p.showPeak !== false)}`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Escala Màx. (0 = automàtica)</label><input type="number" id="wpMaxScale" min="0" max="400" step="10" value="${p.maxScale || 0}" /></div>
        ${renderRangeRow("wpRedline", "Zona vermella (%)", p.redlinePct ?? 82, 55, 95, 5, `${p.redlinePct ?? 82}%`)}
        ${renderBoolRow("wpShowTicks", "Mostrar números d'escala", p.showTicks !== false)}`;
      break;

    case "speed_bar":
      basicHtml = `
        ${renderRangeRow("wpSegments", "Nombre de barres LED", p.segments || 26, 10, 40, 2, p.segments || 26)}
        ${renderBoolRow("wpShowMax", "Mostrar velocitat màxima", p.showMax !== false)}`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Escala Màx. (0 = auto)</label><input type="number" id="wpMaxScale" min="0" max="400" step="10" value="${p.maxScale || 0}" /></div>
        ${renderBoolRow("wpSkew", "Barres inclinades estil esportiu", p.skewBars !== false)}`;
      break;

    case "speed_digital":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Etiqueta</label><input type="text" id="wpLabel" value="${esc(p.label || "SPEED")}" /></div>
        <div class="prop-row"><label class="prop-label">Decimals</label>
          <select id="wpDecimals"><option value="0" ${p.decimals === 0 ? "selected" : ""}>0 (92)</option><option value="1" ${p.decimals !== 0 ? "selected" : ""}>1 (92.5)</option></select>
        </div>`;
      advHtml = `
        ${renderBoolRow("wpShowPeakAvg", "Mostrar MAX / AVG", p.showPeakAvg !== false)}
        ${renderBoolRow("wpShowDelta", "Fletxa d'acceleració ▲/▼", p.showDeltaArrow !== false)}`;
      break;

    case "gps_minimap":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Estil de Mapa (sense API key)</label>
          <select id="wpMapStyle">
            <option value="satellite" ${p.mapStyle === "satellite" ? "selected" : ""}>🛰️ Satèl·lit (Esri)</option>
            <option value="topo" ${p.mapStyle === "topo" ? "selected" : ""}>⛰️ Topogràfic (Esri Topo)</option>
            <option value="opentopo" ${p.mapStyle === "opentopo" ? "selected" : ""}>🏔️ Corbes muntanya (OpenTopo)</option>
            <option value="dark" ${p.mapStyle === "dark" ? "selected" : ""}>🌑 Fosc (Esri Dark Gray)</option>
            <option value="light" ${p.mapStyle === "light" || p.mapStyle === "voyager" ? "selected" : ""}>☀️ Clar (Esri Light Gray)</option>
            <option value="osm" ${p.mapStyle === "osm" ? "selected" : ""}>🛣️ Carrers (OpenStreetMap)</option>
            <option value="none" ${p.mapStyle === "none" ? "selected" : ""}>✨ Vector Transparent</option>
          </select>
        </div>
        <div class="prop-grid-2">
          <div class="prop-row"><label class="prop-label">Color Traça</label>
            <select id="wpColorBy"><option value="speed" ${p.colorBy === "speed" ? "selected" : ""}>Velocitat</option><option value="altitude" ${p.colorBy === "altitude" ? "selected" : ""}>Altitud</option><option value="solid" ${p.colorBy === "solid" ? "selected" : ""}>Fix</option></select>
          </div>
          <div class="prop-row"><label class="prop-label">Forma</label>
            <select id="wpShape"><option value="rounded" ${p.shape !== "circle" ? "selected" : ""}>Rectangle</option><option value="circle" ${p.shape === "circle" ? "selected" : ""}>Circular</option></select>
          </div>
        </div>`;
      advHtml = `
        ${renderRangeRow("wpLineWidth", "Gruix de la traça", p.lineWidth ?? 3.5, 1.5, 7, 0.5, `${p.lineWidth ?? 3.5}px`)}
        ${renderBoolRow("wpStartEnd", "Punts d'inici (verd) i final (vermell)", p.showStartEnd !== false)}
        ${renderBoolRow("wpShowNorth", "Indicador Nord (N)", p.showNorth !== false)}`;
      break;

    case "elevation_profile":
      basicHtml = `
        ${renderBoolRow("wpColorGrade", "Acolorir corba segons pendent", p.colorByGrade !== false)}
        ${renderBoolRow("wpShowMinMax", "Mostrar rang mínim–màxim", p.showMinMax !== false)}`;
      advHtml = `
        ${renderRangeRow("wpFillOp", "Opacitat del farcit", p.fillOpacity ?? 0.36, 0.05, 0.75, 0.05, `${Math.round((p.fillOpacity ?? 0.36) * 100)}%`)}
        ${renderBoolRow("wpShowGrid", "Mostrar línies de quadrícula", p.showGrid !== false)}`;
      break;

    case "altimeter":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Visualització</label>
          <select id="wpAltVar"><option value="tape" ${p.variant !== "dial" ? "selected" : ""}>Cinta vertical d'aviació</option><option value="dial" ${p.variant === "dial" ? "selected" : ""}>Dial circular clàssic</option></select>
        </div>
        <div class="prop-row"><label class="prop-label">Referència d'altitud</label>
          <select id="wpAltRef"><option value="asl" ${p.reference !== "agl" ? "selected" : ""}>Sobre el nivell del mar (ASL)</option><option value="agl" ${p.reference === "agl" ? "selected" : ""}>Relativa a l'inici del clip (Δ)</option></select>
        </div>`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Salt entre marques</label>
          <select id="wpAltStep"><option value="20" ${p.stepUnit === 20 ? "selected" : ""}>Cada 20</option><option value="50" ${(p.stepUnit || 50) === 50 ? "selected" : ""}>Cada 50</option><option value="100" ${p.stepUnit === 100 ? "selected" : ""}>Cada 100</option></select>
        </div>`;
      break;

    case "vsi_gauge":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Unitat Velocitat Vertical</label>
          <select id="wpVsiUnit"><option value="ms" ${p.unitMode !== "mh" ? "selected" : ""}>m/s (Esquí / Parapent)</option><option value="mh" ${p.unitMode === "mh" ? "selected" : ""}>m/h VAM (Ciclisme / Muntanya)</option></select>
        </div>`;
      advHtml = renderRangeRow("wpMaxVsi", "Rang màxim barra", p.maxVsi || 15, 5, 35, 1, `${p.maxVsi || 15}`);
      break;

    case "odometer":
      basicHtml = `
        ${renderBoolRow("wpOdDist", "Mostrar Distància", p.showDist !== false)}
        ${renderBoolRow("wpOdDrop", "Mostrar Desnivell (Δ ALT)", p.showDeltaAlt !== false)}
        ${renderBoolRow("wpOdAlt", "Mostrar Altitud actual", p.showAlt !== false)}`;
      break;

    case "compass_tape":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Camp visual (FOV)</label>
          <select id="wpFov"><option value="90" ${p.fovDegrees === 90 ? "selected" : ""}>90° (Precís)</option><option value="120" ${(p.fovDegrees || 120) === 120 ? "selected" : ""}>120° (Estàndard)</option><option value="180" ${p.fovDegrees === 180 ? "selected" : ""}>180° (Ampli)</option></select>
        </div>`;
      advHtml = `
        ${renderBoolRow("wpShowDeg", "Mostrar graus numèrics", p.showDegrees !== false)}
        ${renderBoolRow("wpShowCard", "Mostrar punts cardinals (N/E/S/W)", p.showCardinals !== false)}`;
      break;

    case "gforce_ball":
      basicHtml = renderRangeRow("wpMaxG", "Escala Màxima G", p.maxG || 2.0, 1, 4, 0.5, `${p.maxG || 2.0} G`);
      advHtml = `
        ${renderRangeRow("wpTrail", "Estela de moviment", p.trailSec ?? 1.2, 0, 3, 0.2, `${(p.trailSec ?? 1.2).toFixed(1)} s`)}
        ${renderBoolRow("wpShowPeak", "Mostrar rècord MAX G", p.showPeak !== false)}
        ${renderBoolRow("wpCross", "Mostrar creu central", p.showCrosshair !== false)}`;
      break;

    case "gforce_bars":
      basicHtml = `
        ${renderRangeRow("wpMaxG", "Escala Màxima G", p.maxG || 2.0, 1, 4, 0.5, `${p.maxG || 2.0} G`)}
        ${renderBoolRow("wpShowVert", "Afegir barra Vertical (salts/impactes)", Boolean(p.showVertical))}`;
      advHtml = renderBoolRow("wpShowNum", "Mostrar valors numèrics G", p.showNumeric !== false);
      break;

    case "lean_horizon":
      basicHtml = `
        <div class="prop-row">
          <div class="prop-label"><span>Calibratge 0° (muntatge càmera)</span><span class="val">${(p.zeroOffsetDeg || 0).toFixed(1)}°</span></div>
          <div class="prop-grid-2">
            <button id="btnZeroLean" class="btn btn-sm">⚖️ Calibrar 0° ara</button>
            <button id="btnResetLean" class="btn btn-sm">↺ 0° natiu</button>
          </div>
        </div>`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Angle màxim arc</label>
          <select id="wpMaxAngle"><option value="45" ${p.maxAngle === 45 ? "selected" : ""}>±45°</option><option value="60" ${(p.maxAngle || 60) === 60 ? "selected" : ""}>±60°</option><option value="90" ${p.maxAngle === 90 ? "selected" : ""}>±90°</option></select>
        </div>
        ${renderBoolRow("wpPeakAng", "Mostrar màxims esquerra/dreta (L/R)", p.showPeakAngles !== false)}`;
      break;

    case "slope_ramp":
      basicHtml = `
        ${renderBoolRow("wpSkiDot", "Punt de dificultat de pista (esquí)", p.skiDifficultyDot !== false)}
        ${renderBoolRow("wpSlopeDeg", "Mostrar graus (°)", p.showDegrees !== false)}`;
      advHtml = renderBoolRow("wpSlopeLbl", "Mostrar etiqueta color pista (VERDA/BLAVA/VERMELLA/NEGRA)", Boolean(p.showLabel));
      break;

    case "sparkline_hud":
      basicHtml = `
        <div class="prop-grid-2">
          <div class="prop-row"><label class="prop-label">Canal 1</label>
            <select id="wpCh1"><option value="speed" ${p.channel1 === "speed" ? "selected" : ""}>Velocitat</option><option value="alt" ${p.channel1 === "alt" ? "selected" : ""}>Altitud</option><option value="g" ${p.channel1 === "g" ? "selected" : ""}>Força G</option><option value="slope" ${p.channel1 === "slope" ? "selected" : ""}>Pendent</option></select>
          </div>
          <div class="prop-row"><label class="prop-label">Canal 2</label>
            <select id="wpCh2"><option value="none" ${p.channel2 === "none" ? "selected" : ""}>Cap</option><option value="g" ${(p.channel2 || "g") === "g" ? "selected" : ""}>Força G</option><option value="speed" ${p.channel2 === "speed" ? "selected" : ""}>Velocitat</option><option value="alt" ${p.channel2 === "alt" ? "selected" : ""}>Altitud</option><option value="slope" ${p.channel2 === "slope" ? "selected" : ""}>Pendent</option></select>
          </div>
        </div>`;
      advHtml = `
        ${renderRangeRow("wpWinSec", "Finestra temporal", p.windowSec || 15, 5, 30, 5, `${p.windowSec || 15} s`)}
        ${renderBoolRow("wpShowGrid", "Mostrar quadrícula", p.showGrid !== false)}`;
      break;

    case "jump_airtime":
      basicHtml = `
        ${renderBoolRow("wpAutoHide", "Amagar automàticament si no hi ha salt", Boolean(p.autoHideWhenIdle))}
        ${renderBoolRow("wpLandG", "Mostrar força G d'aterratge", p.showLandingG !== false)}`;
      advHtml = renderRangeRow("wpHoldSec", "Durada avís després d'aterrar", p.holdSec ?? 4, 1, 8, 0.5, `${p.holdSec ?? 4} s`);
      break;

    case "moment_callout":
      basicHtml = `
        ${renderBoolRow("wpEvSpd", "Avisar Velocitat Màxima", p.showTopSpeed !== false)}
        ${renderBoolRow("wpEvG", "Avisar Força G Màxima", p.showMaxG !== false)}
        ${renderBoolRow("wpEvJump", "Avisar Salt Més Llarg", p.showJump !== false)}
        ${renderBoolRow("wpEvSlope", "Avisar Pendent / Carving Màx.", p.showSlope !== false)}`;
      advHtml = renderRangeRow("wpEvDur", "Durada en pantalla", p.durationSec ?? 3.0, 1.5, 6, 0.5, `${p.durationSec ?? 3.0} s`);
      break;

    case "camera_meta":
      basicHtml = `
        <div class="prop-grid-2">
          ${renderBoolRow("wpCmModel", "Model GoPro", p.showModel !== false)}
          ${renderBoolRow("wpCmIso", "ISO", p.showIso !== false)}
          ${renderBoolRow("wpCmShut", "Obturador", p.showShutter !== false)}
          ${renderBoolRow("wpCmTemp", "Temp. °C", p.showTemp !== false)}
          ${renderBoolRow("wpCmGps", "Senyal GPS", p.showGps !== false)}
          ${renderBoolRow("wpCmScene", "Escena (SNOW)", p.showScene !== false)}
        </div>`;
      break;

    case "time_stopwatch": {
      const swMode = p.mode === "both" ? "both_stopwatch" : (p.mode || "both_stopwatch");
      basicHtml = `
        <div style="font-size:10.5px;color:var(--accent);background:var(--accent-dim);padding:5px 7px;border-radius:5px;margin-bottom:7px;">
          🛰️ Rellotge UTC del GPS9 en temps real · Text sempre en blanc net.
        </div>
        <div class="prop-row"><label class="prop-label">Mode / Prioritat</label>
          <select id="wpSwMode">
            <option value="both_stopwatch" ${swMode === "both_stopwatch" ? "selected" : ""}>Prioritzar Cronòmetre (Crono gran + Rellotge)</option>
            <option value="both_clock" ${swMode === "both_clock" ? "selected" : ""}>Prioritzar Rellotge (Rellotge gran + Crono)</option>
            <option value="stopwatch" ${swMode === "stopwatch" ? "selected" : ""}>Només Cronòmetre</option>
            <option value="clock" ${swMode === "clock" ? "selected" : ""}>Només Rellotge GPS</option>
          </select>
        </div>
        <div class="prop-row"><label class="prop-label">Etiqueta del crono (buit = sense text)</label>
          <input type="text" id="wpSwRunLabel" placeholder="Ex: RUN, BAIXADA, LAP o buit" value="${esc(p.runLabel === undefined ? "RUN" : p.runLabel)}" />
        </div>
        ${renderBoolRow("wpUseTrim", "Cronòmetre sincronitzat amb Retall(s) In/Out", p.useTrim !== false)}
        ${p.useTrim === false ? `
          <div class="prop-grid-2">
            <div class="prop-row">
              <label class="prop-label">Inici (seg)</label>
              <div style="display:flex;gap:3px;">
                <input type="number" id="wpSwStart" step="0.1" min="0" value="${Number(p.startSec || 0).toFixed(1)}" />
                <button id="btnSwStartNow" class="btn btn-sm" title="Posar el temps actual del vídeo">📍</button>
              </div>
            </div>
            <div class="prop-row">
              <label class="prop-label">Final (0=fi)</label>
              <div style="display:flex;gap:3px;">
                <input type="number" id="wpSwStop" step="0.1" min="0" value="${Number(p.stopSec || 0).toFixed(1)}" />
                <button id="btnSwStopNow" class="btn btn-sm" title="Posar el temps actual del vídeo">📍</button>
              </div>
            </div>
          </div>` : ""}`;
      advHtml = `
        ${renderRangeRow("wpTz", "Zona horària (UTC offset)", p.tzOffsetHours ?? 2, -12, 14, 1, `UTC${(p.tzOffsetHours ?? 2) >= 0 ? "+" : ""}${p.tzOffsetHours ?? 2}`)}
        ${renderBoolRow("wpSwDate", "Mostrar data (AAAA-MM-DD)", p.showDate !== false)}
        ${renderBoolRow("wpSwMs", "Mostrar centèsimes (.00)", p.showMs !== false)}`;
      break;
    }

    case "lower_third":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Títol</label><input type="text" id="wpTitle" value="${esc(p.title || "GOTELEM STUDIO")}" /></div>
        <div class="prop-row"><label class="prop-label">Subtítol</label><input type="text" id="wpSubtitle" value="${esc(p.subtitle || "LIVE TELEMETRY")}" /></div>`;
      advHtml = `
        <div class="prop-grid-2">
          ${renderBoolRow("wpLtSpd", "Velocitat", p.showSpeed !== false)}
          ${renderBoolRow("wpLtAlt", "Altitud", p.showAlt !== false)}
          ${renderBoolRow("wpLtSlp", "Pendent", p.showSlope !== false)}
          ${renderBoolRow("wpLtG", "Força G", p.showG !== false)}
          ${renderBoolRow("wpLtDist", "Distància", p.showDist !== false)}
          ${renderBoolRow("wpLtTime", "Temps", p.showTime !== false)}
        </div>`;
      break;

    case "ski_piste": {
      const tl = state.telemetry?.pisteTimeline || [];
      const b = state.telemetry?.bounds;
      const pStatus = state.pistesLoading
        ? "⏳ Cercant pistes a la base del Pirineu / OSM..."
        : state.pistesError
          ? `⚠️ Error: ${esc(state.pistesError)}`
          : !b
            ? "⚠️ Aquest vídeo no té coordenades GPS vàlides (comprova Fix/DOP al panell global)."
            : tl.length
              ? `✅ ${state.pistesRaw?.length || tl.length} pistes a la zona · ${tl.map((r) => r.name).join(" → ")}`
              : `ℹ️ Sense pistes a prop de (${b.min_lat.toFixed(3)}, ${b.min_lon.toFixed(3)})`;
      basicHtml = `
        <div style="font-size:11px;color:var(--text-muted);background:rgba(255,255,255,0.04);padding:6px 8px;border-radius:6px;margin-bottom:8px;line-height:1.4;">${pStatus}</div>
        ${renderRangeRow("wpPisteHold", "Temps mínim en pista (anti-salts)", p.minHoldSec ?? 4.0, 1, 10, 0.5, `${Number(p.minHoldSec ?? 4).toFixed(1)} s`, null, "Histèresi Viterbi: evita que canviï de pista en creuar-ne una altra momentàniament.")}
        ${renderBoolRow("wpPisteDiff", "Mostrar etiqueta de dificultat", p.showDifficulty !== false)}
        ${renderBoolRow("wpPisteRef", "Mostrar número de pista (si existeix)", p.showRef !== false)}
        <button id="btnRefreshPistes" class="btn btn-sm" style="width:100%;margin-top:6px;">🔄 Actualitzar pistes</button>`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Etiqueta Fora Pista</label><input type="text" id="wpOffPisteLbl" value="${esc(p.offPisteLabel || "FORA PISTA")}" /></div>
        <div class="prop-row"><label class="prop-label">Nom manual (opcional, fixa la pista)</label><input type="text" id="wpPisteManual" placeholder="Deixa buit per detecció automàtica" value="${esc(p.manualName || "")}" /></div>`;
      break;
    }

    case "title_badge":
      basicHtml = `
        <div class="prop-row"><label class="prop-label">Títol</label><input type="text" id="wpTitle" value="${esc(p.title || "BOÍ TAÜLL")}" /></div>
        <div class="prop-row"><label class="prop-label">Subtítol</label><input type="text" id="wpSubtitle" value="${esc(p.subtitle || "GOPRO HERO 11 BLACK")}" /></div>
        ${renderBoolRow("wpLiveCoords", "Mostrar coordenades GPS en viu", p.showLiveCoords !== false)}`;
      advHtml = `
        <div class="prop-row"><label class="prop-label">Alineació</label>
          <select id="wpAlign"><option value="left" ${(p.align || "left") === "left" ? "selected" : ""}>Esquerra</option><option value="center" ${p.align === "center" ? "selected" : ""}>Centrat</option><option value="right" ${p.align === "right" ? "selected" : ""}>Dreta</option></select>
        </div>
        <div class="prop-row">
          <label class="prop-label">Logotip personalitzat (PNG/SVG)</label>
          <div class="prop-grid-2">
            <button id="btnUploadLogo" class="btn btn-sm">🖼️ Pujar Logo</button>
            <button id="btnClearLogo" class="btn btn-sm" ${p.logoDataUrl ? "" : "disabled"}>✕ Treure</button>
          </div>
        </div>`;
      break;
  }

  el.innerHTML = `
    <div class="prop-group">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
        <span style="font-weight:800;font-size:12.5px;">${cat?.icon || ""} ${wName}</span>
        <button id="btnResetWidget" class="btn-reset-mini" title="Restablir estil i mida d'aquest widget">↺ Per defecte</button>
      </div>
      <div class="prop-grid-2">
        <div class="prop-row"><label class="prop-label">X (%)</label><input type="number" id="wpX" step="0.5" value="${(w.x * 100).toFixed(1)}" /></div>
        <div class="prop-row"><label class="prop-label">Y (%)</label><input type="number" id="wpY" step="0.5" value="${(w.y * 100).toFixed(1)}" /></div>
        <div class="prop-row"><label class="prop-label">Ample (%)</label><input type="number" id="wpW" step="0.5" min="2" max="100" value="${(w.w * 100).toFixed(1)}" /></div>
        <div class="prop-row"><label class="prop-label">Alt (%)</label><input type="number" id="wpH" step="0.5" min="1.5" max="100" value="${(w.h * 100).toFixed(1)}" /></div>
      </div>
    </div>

    <div class="prop-group">
      ${basicHtml}
      <details class="adv-details">
        <summary>Opcions avançades i estil</summary>
        ${advHtml}
        <div class="prop-row">
          <label class="prop-label">Estil de Fons</label>
          <select id="wpBackdrop">
            <option value="card" ${(p.backdrop || "card") === "card" ? "selected" : ""}>Targeta Fosca</option>
            <option value="compact" ${p.backdrop === "compact" ? "selected" : ""}>Compacte Suau</option>
            <option value="floating" ${p.backdrop === "floating" ? "selected" : ""}>Flotant (Sense caixa)</option>
          </select>
        </div>
        ${renderRangeRow("wpOpacity", "Opacitat widget", w.opacity ?? 1, 0.15, 1, 0.05, `${Math.round((w.opacity ?? 1) * 100)}%`)}
        ${renderRangeRow("wpRot", "Rotació", p.rotationDeg || 0, -45, 45, 1, `${p.rotationDeg || 0}°`)}
        <div class="prop-grid-2">
          ${renderRangeRow("wpRadius", "Cantonades", p.borderRadius ?? theme.radius, 0, 24, 1, `${p.borderRadius ?? theme.radius}px`)}
          ${renderRangeRow("wpBorderW", "Vora", p.borderWidth ?? 1.5, 0, 4, 0.5, `${p.borderWidth ?? 1.5}px`)}
        </div>
        <div class="prop-row-inline">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:11.5px;">
            <input type="checkbox" id="wpUseCustomAccent" ${p.accentColor ? "checked" : ""} />
            <span>Color d'accent propi</span>
          </label>
          <div style="display:flex;gap:5px;align-items:center;">
            <input type="color" id="wpAccent" value="${p.accentColor || state.global.accentOverride || theme.accent}" ${p.accentColor ? "" : "disabled"} />
          </div>
        </div>
        ${p.accentColor && state.global.forceGlobalAccent && state.global.accentOverride ? `<div style="font-size:10px;color:var(--warn);margin:-2px 0 6px;">⚠️ El color global té prioritat (desactiva «Prioritzar sobre colors individuals» al panell global).</div>` : ""}
        <div class="prop-row-inline">
          <span class="prop-label">Text / Fons</span>
          <div style="display:flex;gap:5px;align-items:center;">
            <input type="color" id="wpTextCol" title="Color de text" value="${p.textColor || "#ffffff"}" />
            <input type="color" id="wpBgCol" title="Color de fons" value="${p.bgColor || "#0c121e"}" />
            <button id="btnResetColors" class="btn-reset-mini" title="Restablir colors del tema">↺</button>
          </div>
        </div>
        ${renderBoolRow("wpLocked", "🔒 Bloquejar posició al vídeo", Boolean(p.locked))}
      </details>
    </div>

    <div class="prop-group" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
      <button id="btnWFront" class="btn btn-sm">⬆ ${t(state.lang, "bringFront")}</button>
      <button id="btnWBack" class="btn btn-sm">⬇ ${t(state.lang, "sendBack")}</button>
      <button id="btnWDup" class="btn btn-sm">⧉ ${t(state.lang, "duplicateWidget")}</button>
      <button id="btnWDel" class="btn btn-danger btn-sm">🗑 ${t(state.lang, "deleteWidget")}</button>
    </div>
  `;

  // Wire common & widget-specific handlers
  const syncBox = () => { renderWidgetHandles(); drawCurrentHud(); };
  const bindProp = (id, key, parse = (v) => v, rerenderInsp = false) => {
    const node = $(id);
    if (!node) return;
    const isCheck = node.type === "checkbox";
    const ev = (node.type === "range" || node.type === "text") ? "oninput" : "onchange";
    node[ev] = (e) => {
      const val = isCheck ? e.target.checked : parse(e.target.value);
      if (typeof val === "number" && !Number.isFinite(val)) return;
      p[key] = val;
      const valSpan = $(`${id}_val`);
      if (valSpan) valSpan.textContent = formatRangeLabel(id, val);
      drawCurrentHud();
      if (rerenderInsp) renderInspector();
    };
  };

  const safeNum = (v, fallback = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fallback; };
  $("wpX").onchange = (e) => { w.x = Math.max(-0.05, Math.min(1 - w.w, safeNum(e.target.value, w.x * 100) / 100)); pushHistory(); syncBox(); };
  $("wpY").onchange = (e) => { w.y = Math.max(-0.05, Math.min(1 - w.h, safeNum(e.target.value, w.y * 100) / 100)); pushHistory(); syncBox(); };
  $("wpW").onchange = (e) => { w.w = Math.max(0.03, Math.min(1, safeNum(e.target.value, w.w * 100) / 100)); if (w.x + w.w > 1) w.x = Math.max(0, 1 - w.w); pushHistory(); syncBox(); renderInspector(); };
  $("wpH").onchange = (e) => { w.h = Math.max(0.018, Math.min(1, safeNum(e.target.value, w.h * 100) / 100)); if (w.y + w.h > 1) w.y = Math.max(0, 1 - w.h); pushHistory(); syncBox(); renderInspector(); };
  $("wpBackdrop").onchange = (e) => { p.backdrop = e.target.value; pushHistory(); drawCurrentHud(); };
  $("wpOpacity").oninput = (e) => { w.opacity = Number(e.target.value); $("wpOpacity_val").textContent = `${Math.round(w.opacity * 100)}%`; drawCurrentHud(); };
  $("wpRot").oninput = (e) => { p.rotationDeg = Number(e.target.value); $("wpRot_val").textContent = `${p.rotationDeg}°`; drawCurrentHud(); };
  $("wpRadius").oninput = (e) => { p.borderRadius = Number(e.target.value); $("wpRadius_val").textContent = `${p.borderRadius}px`; drawCurrentHud(); };
  $("wpBorderW").oninput = (e) => { p.borderWidth = Number(e.target.value); $("wpBorderW_val").textContent = `${p.borderWidth}px`; drawCurrentHud(); };
  $("wpUseCustomAccent").onchange = (e) => {
    if (e.target.checked) p.accentColor = $("wpAccent").value || state.global.accentOverride || theme.accent;
    else delete p.accentColor;
    pushHistory(); renderInspector(); drawCurrentHud();
  };
  $("wpAccent").oninput = (e) => { p.accentColor = e.target.value; drawCurrentHud(); };
  $("wpTextCol").oninput = (e) => { p.textColor = e.target.value; drawCurrentHud(); };
  $("wpBgCol").oninput = (e) => { p.bgColor = e.target.value; drawCurrentHud(); };
  $("btnResetColors").onclick = () => { delete p.textColor; delete p.bgColor; pushHistory(); renderInspector(); drawCurrentHud(); };
  $("wpLocked").onchange = (e) => { p.locked = e.target.checked; pushHistory(); renderWidgetHandles(); };
  if ($("btnUploadLogo")) $("btnUploadLogo").onclick = () => {
    const inp = $("logoFileInput");
    inp.onchange = (ev) => {
      const f = ev.target.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => { p.logoDataUrl = reader.result; pushHistory(); renderInspector(); drawCurrentHud(); showToast("Logotip carregat!"); };
      reader.readAsDataURL(f);
      inp.value = "";
    };
    inp.click();
  };
  if ($("btnClearLogo")) $("btnClearLogo").onclick = () => { delete p.logoDataUrl; pushHistory(); renderInspector(); drawCurrentHud(); };
  $("btnResetWidget").onclick = () => {
    w.w = cat?.defW || 0.2; w.h = cat?.defH || 0.16; w.opacity = 1.0;
    w.props = { ...(cat?.defProps || {}) };
    pushHistory(); renderWidgetHandles(); renderInspector(); drawCurrentHud();
    showToast("Widget restablert per defecte");
  };

  bindProp("wpStyle", "style");
  bindProp("wpShowPeak", "showPeak");
  bindProp("wpMaxScale", "maxScale", Number);
  bindProp("wpRedline", "redlinePct", Number);
  bindProp("wpShowTicks", "showTicks");
  bindProp("wpSegments", "segments", Number);
  bindProp("wpShowMax", "showMax");
  bindProp("wpSkew", "skewBars");
  bindProp("wpLabel", "label");
  bindProp("wpDecimals", "decimals", Number);
  bindProp("wpShowPeakAvg", "showPeakAvg");
  bindProp("wpShowDelta", "showDeltaArrow");
  bindProp("wpMapStyle", "mapStyle");
  bindProp("wpColorBy", "colorBy");
  bindProp("wpShape", "shape");
  bindProp("wpLineWidth", "lineWidth", Number);
  bindProp("wpStartEnd", "showStartEnd");
  bindProp("wpShowNorth", "showNorth");
  bindProp("wpColorGrade", "colorByGrade");
  bindProp("wpShowMinMax", "showMinMax");
  bindProp("wpFillOp", "fillOpacity", Number);
  bindProp("wpShowGrid", "showGrid");
  bindProp("wpAltVar", "variant");
  bindProp("wpAltRef", "reference");
  bindProp("wpAltStep", "stepUnit", Number);
  bindProp("wpVsiUnit", "unitMode");
  bindProp("wpMaxVsi", "maxVsi", Number);
  bindProp("wpOdDist", "showDist");
  bindProp("wpOdDrop", "showDeltaAlt");
  bindProp("wpOdAlt", "showAlt");
  bindProp("wpFov", "fovDegrees", Number);
  bindProp("wpShowDeg", "showDegrees");
  bindProp("wpShowCard", "showCardinals");
  bindProp("wpMaxG", "maxG", Number);
  bindProp("wpTrail", "trailSec", Number);
  bindProp("wpCross", "showCrosshair");
  bindProp("wpShowVert", "showVertical");
  bindProp("wpShowNum", "showNumeric");
  bindProp("wpMaxAngle", "maxAngle", Number);
  bindProp("wpPeakAng", "showPeakAngles");
  bindProp("wpSkiDot", "skiDifficultyDot");
  bindProp("wpSlopeDeg", "showDegrees");
  bindProp("wpSlopeLbl", "showLabel");
  bindProp("wpCh1", "channel1");
  bindProp("wpCh2", "channel2");
  bindProp("wpWinSec", "windowSec", Number);
  bindProp("wpAutoHide", "autoHideWhenIdle");
  bindProp("wpLandG", "showLandingG");
  bindProp("wpHoldSec", "holdSec", Number);
  bindProp("wpEvSpd", "showTopSpeed");
  bindProp("wpEvG", "showMaxG");
  bindProp("wpEvJump", "showJump");
  bindProp("wpEvSlope", "showSlope");
  bindProp("wpEvDur", "durationSec", Number);
  bindProp("wpCmModel", "showModel");
  bindProp("wpCmIso", "showIso");
  bindProp("wpCmShut", "showShutter");
  bindProp("wpCmTemp", "showTemp");
  bindProp("wpCmGps", "showGps");
  bindProp("wpCmScene", "showScene");
  bindProp("wpSwMode", "mode");
  bindProp("wpSwRunLabel", "runLabel");
  bindProp("wpUseTrim", "useTrim", Boolean, true);
  bindProp("wpSwStart", "startSec", Number);
  bindProp("wpSwStop", "stopSec", Number);
  bindProp("wpTz", "tzOffsetHours", Number);
  bindProp("wpSwDate", "showDate");
  bindProp("wpSwMs", "showMs");
  bindProp("wpTitle", "title");
  bindProp("wpSubtitle", "subtitle");
  bindProp("wpLiveCoords", "showLiveCoords");
  bindProp("wpAlign", "align");
  bindProp("wpLtSpd", "showSpeed");
  bindProp("wpLtAlt", "showAlt");
  bindProp("wpLtSlp", "showSlope");
  bindProp("wpLtG", "showG");
  bindProp("wpLtDist", "showDist");
  bindProp("wpLtTime", "showTime");

  if ($("btnSwStartNow")) $("btnSwStartNow").onclick = () => {
    p.startSec = +state.currentTime.toFixed(2);
    pushHistory(); renderInspector(); drawCurrentHud();
    showToast(`Cronòmetre inicia a ${formatTimeMMSS(p.startSec, true)}`);
  };
  if ($("btnSwStopNow")) $("btnSwStopNow").onclick = () => {
    p.stopSec = +state.currentTime.toFixed(2);
    pushHistory(); renderInspector(); drawCurrentHud();
    showToast(`Cronòmetre para a ${formatTimeMMSS(p.stopSec, true)}`);
  };
  if ($("btnZeroLean")) $("btnZeroLean").onclick = () => {
    const smp = sampleTelemetryAt(state.telemetry, state.currentTime + state.global.timeSyncMs / 1000);
    if (smp) { p.zeroOffsetDeg = smp.roll; pushHistory(); renderInspector(); drawCurrentHud(); showToast(`Horitzó calibrat a 0°`); }
  };
  if ($("btnResetLean")) $("btnResetLean").onclick = () => {
    p.zeroOffsetDeg = 0; pushHistory(); renderInspector(); drawCurrentHud(); showToast("Calibratge restablert a 0°");
  };
  if ($("wpPisteHold")) $("wpPisteHold").oninput = (e) => {
    p.minHoldSec = Number(e.target.value);
    if ($("wpPisteHold_val")) $("wpPisteHold_val").textContent = `${p.minHoldSec.toFixed(1)} s`;
    ensureSkiPistesLoaded(true);
  };
  bindProp("wpPisteDiff", "showDifficulty");
  bindProp("wpPisteRef", "showRef");
  bindProp("wpOffPisteLbl", "offPisteLabel");
  bindProp("wpPisteManual", "manualName");
  if ($("btnRefreshPistes")) $("btnRefreshPistes").onclick = () => {
    state.pistesRaw = null;
    if (state.telemetry) state.telemetry.pisteTimeline = null;
    ensureSkiPistesLoaded(false);
  };

  $("btnWFront").onclick = () => { const i = state.widgets.indexOf(w); if (i >= 0) { state.widgets.push(state.widgets.splice(i, 1)[0]); pushHistory(); syncBox(); } };
  $("btnWBack").onclick = () => { const i = state.widgets.indexOf(w); if (i >= 0) { state.widgets.unshift(state.widgets.splice(i, 1)[0]); pushHistory(); syncBox(); } };
  $("btnWDup").onclick = () => {
    const copy = createWidget(w.type, { ...w, x: Math.min(0.9, w.x + 0.025), y: Math.min(0.9, w.y + 0.025), props: { ...w.props } });
    state.widgets.push(copy); pushHistory(); renderWidgetHandles(); selectWidget(copy.id); renderLeftDock(); drawCurrentHud();
  };
  $("btnWDel").onclick = () => deleteSelectedWidget();
}

function formatRangeLabel(id, val) {
  if (id === "wpRedline") return `${val}%`;
  if (id === "wpLineWidth") return `${val}px`;
  if (id === "wpFillOp") return `${Math.round(val * 100)}%`;
  if (id === "wpMaxG") return `${val} G`;
  if (id === "wpTrail") return `${Number(val).toFixed(1)} s`;
  if (id === "wpWinSec" || id === "wpHoldSec" || id === "wpEvDur") return `${val} s`;
  if (id === "wpTz") return `UTC${val >= 0 ? "+" : ""}${val}`;
  return String(val);
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function deleteSelectedWidget() {
  if (!state.selectedWidgetId) return;
  const target = state.widgets.find((w) => w.id === state.selectedWidgetId);
  if (target) rememberWidgetLayout(target);
  state.widgets = state.widgets.filter((w) => w.id !== state.selectedWidgetId);
  state.selectedWidgetId = null;
  pushHistory(); renderWidgetHandles(); selectWidget(null); renderLeftDock(); drawCurrentHud();
}

// ---- Telemetry Reload (Local Server OR Browser Mode) ----
function buildFilterQuery() {
  const f = state.filters;
  return new URLSearchParams({
    path: state.currentVideoPath || "",
    min_fix: String(f.min_fix), max_dop: String(f.max_dop),
    max_speed: String(f.max_speed), max_jump: String(f.max_jump),
    smooth_gps: String(f.smooth_gps), smooth_imu: String(f.smooth_imu),
    repair: String(f.repair),
  }).toString();
}

async function reloadTelemetryWithFilters() {
  try {
    if (state.webMode) {
      if (!state.browserRawGpmf) return;
      state.telemetry = processTelemetryBrowser(state.browserRawGpmf, state.filters);
    } else {
      if (!state.currentVideoPath) return;
      const resp = await fetch(`/api/telemetry?${buildFilterQuery()}`);
      const data = await resp.json();
      if (data.error) { showToast(`Error GPS: ${data.error}`); return; }
      state.telemetry = data;
    }
  } catch (err) {
    showToast(`Error recarregant telemetria: ${err.message || err}`);
    return;
  }
  updateGpsHealthBadge();
  persistLocalPrefs(true);
  if (state.widgets.some((w) => w.type === "ski_piste")) ensureSkiPistesLoaded(true);
  renderInspector();
  renderLeftDock();
  drawCurrentHud();
  renderTimeline(timelineCanvas, state);
  if ($("gpsLabModal").classList.contains("open")) refreshGpsLabUI();
}

function updateGpsHealthBadge() {
  const pill = $("btnGpsHealth");
  const txt = $("gpsHealthText");
  const dg = state.telemetry?.diagnostics;
  pill.className = "gps-pill";
  if (!dg) { txt.textContent = "GPS --"; return; }
  pill.classList.add(dg.status);
  if (dg.status === "excellent") txt.textContent = `GPS ${dg.health_pct}%`;
  else if (dg.status === "minor_glitches") txt.textContent = `GPS ${dg.health_pct}% (${dg.repaired_points})`;
  else if (dg.status === "corrupted_repaired") txt.textContent = `GPS ${dg.health_pct}% · ${dg.repaired_points} rep.`;
  else txt.textContent = "Sense GPS";
}

// ---- Proxy Management (Local Server Mode) ----
let proxyPollTimer = null;
function updateProxyButton() {
  const btn = $("btnProxyAction");
  if (state.webMode || !state.videoMeta) { btn.style.display = "none"; return; }
  btn.style.display = "inline-flex";
  const st = state.proxyStatus;
  if (state.videoMeta.lrv_path && st.status !== "ready") {
    btn.disabled = false;
    if (state.useProxy) {
      btn.textContent = "⚡ LRV Actiu";
      btn.classList.add("active");
      btn.onclick = () => switchVideoSource("original");
    } else {
      btn.textContent = "⚡ Usar LRV";
      btn.classList.remove("active");
      btn.onclick = () => switchVideoSource("lrv");
    }
    return;
  }
  if (st.status === "building") {
    btn.textContent = `⏳ Proxy ${st.progress}%`;
    btn.disabled = true;
    return;
  }
  btn.disabled = false;
  if (st.status === "ready") {
    if (state.useProxy) {
      btn.textContent = "⚡ Proxy Actiu";
      btn.classList.add("active");
      btn.onclick = () => switchVideoSource("original");
    } else {
      btn.textContent = "⚡ Usar Proxy";
      btn.classList.remove("active");
      btn.onclick = () => switchVideoSource("proxy");
    }
  } else {
    btn.classList.remove("active");
    btn.textContent = "⚡ Proxy GPU";
    btn.onclick = startProxyBuild;
  }
}

async function startProxyBuild() {
  if (!state.currentVideoPath || state.webMode) return;
  const resp = await fetch("/api/proxy/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: state.currentVideoPath }),
  });
  state.proxyStatus = await resp.json();
  updateProxyButton();
  clearInterval(proxyPollTimer);
  proxyPollTimer = setInterval(async () => {
    const r = await fetch(`/api/proxy/status?path=${encodeURIComponent(state.currentVideoPath)}`);
    state.proxyStatus = await r.json();
    updateProxyButton();
    if (state.proxyStatus.status === "ready") {
      clearInterval(proxyPollTimer);
      switchVideoSource("proxy");
      showToast("Proxy GPU llest!");
    } else if (state.proxyStatus.status === "error") {
      clearInterval(proxyPollTimer);
      showToast("Error generant proxy");
    }
  }, 900);
}

function switchVideoSource(mode) {
  const curT = videoEl.currentTime || 0;
  const wasPlaying = !videoEl.paused;
  state.useProxy = mode !== "original";
  videoEl.src = `/api/video?path=${encodeURIComponent(state.currentVideoPath)}&mode=${mode}`;
  videoEl.addEventListener("loadedmetadata", () => {
    videoEl.currentTime = curT;
    if (wasPlaying) videoEl.play().catch(() => {});
  }, { once: true });
  updateProxyButton();
}

// ---- Load Local Server Video OR Browser MP4 File ----
let _videoLoadSeq = 0;

async function loadVideo(filepath) {
  if (!filepath) return;
  const seq = ++_videoLoadSeq;
  clearInterval(proxyPollTimer);
  state.currentVideoPath = filepath;
  showToast("Extraient telemetria GPMF...");

  let probe, telem;
  try {
    const [probeResp, telemResp] = await Promise.all([
      fetch(`/api/probe?path=${encodeURIComponent(filepath)}`),
      fetch(`/api/telemetry?${buildFilterQuery()}`),
    ]);
    probe = await probeResp.json();
    telem = await telemResp.json();
  } catch (err) {
    if (seq === _videoLoadSeq) showToast(`Error carregant vídeo: ${err.message || err}`);
    return;
  }
  if (seq !== _videoLoadSeq) return;

  state.videoMeta = probe;
  state.telemetry = telem.error ? null : telem;
  state.proxyStatus = probe.proxy || { status: "none", progress: 0 };
  state.trimStart = 0;
  state.trimEnd = probe.duration_s || telem?.duration_s || 0;
  state.segments = [{ id: "seg_1", start: 0, end: state.trimEnd || 1 }];
  state.activeSegmentId = "seg_1";
  state.activeTrimHandle = "in";
  state.currentTime = 0;

  if (state.proxyStatus.status === "ready") {
    state.useProxy = true;
    videoEl.src = `/api/video?path=${encodeURIComponent(filepath)}&mode=proxy`;
  } else if (probe.lrv_path) {
    state.useProxy = true;
    videoEl.src = `/api/video?path=${encodeURIComponent(filepath)}&mode=lrv`;
  } else {
    state.useProxy = false;
    videoEl.src = `/api/video?path=${encodeURIComponent(filepath)}&mode=original`;
  }

  finishVideoSetup(telem);
}

// ---- Multi-Video Session Library (Instant Switching + Lazy GPMF Cache) ----
function getFilterSignature() {
  return JSON.stringify(state.filters);
}

function saveActiveBrowserClipState() {
  if (!state.webMode || !state.activeBrowserClipId || state.activeBrowserClipId === "demo") return;
  const clip = state.browserLibrary.find((c) => c.id === state.activeBrowserClipId);
  if (!clip) return;
  clip.currentTime = state.currentTime || 0;
  clip.trimStart = state.trimStart || 0;
  clip.trimEnd = state.trimEnd || clip.videoMeta?.duration_s || 0;
  clip.segments = JSON.parse(JSON.stringify(state.segments || []));
  clip.activeSegmentId = state.activeSegmentId;
  clip.pistesRaw = state.pistesRaw;
  clip.telemetry = state.telemetry;
  clip.filterSig = getFilterSignature();
}

function refreshBrowserDropdown() {
  const items = state.browserLibrary.map((c, idx) => ({
    path: c.id,
    name: `[${idx + 1}/${state.browserLibrary.length}] ${c.name}`,
    size_mb: c.size_mb,
  }));
  items.push({ path: "demo", name: "Demo Pirineus 8:7 (Sense vídeo privat)", size_mb: "0" });
  populateVideoDropdown(items, state.activeBrowserClipId || "demo");
  updateVideoSwitcherButtons();
}

function updateVideoSwitcherButtons() {
  const prevBtn = $("btnPrevVideo");
  const nextBtn = $("btnNextVideo");
  const remBtn = $("btnRemoveVideo");
  if (!prevBtn || !nextBtn || !remBtn) return;

  const listCount = state.webMode ? state.browserLibrary.length : state.videos.length;
  const showNav = listCount > 1;
  prevBtn.style.display = showNav ? "inline-flex" : "none";
  nextBtn.style.display = showNav ? "inline-flex" : "none";
  remBtn.style.display = (state.webMode && state.activeBrowserClipId && state.activeBrowserClipId !== "demo") ? "inline-flex" : "none";
}

function switchRelativeVideo(delta) {
  if (state.webMode) {
    if (state.browserLibrary.length < 2) return;
    const idx = state.browserLibrary.findIndex((c) => c.id === state.activeBrowserClipId);
    const nextIdx = idx < 0 ? 0 : (idx + delta + state.browserLibrary.length) % state.browserLibrary.length;
    activateBrowserClip(state.browserLibrary[nextIdx].id);
  } else {
    if (state.videos.length < 2) return;
    const idx = state.videos.findIndex((v) => v.path === state.currentVideoPath);
    const nextIdx = idx < 0 ? 0 : (idx + delta + state.videos.length) % state.videos.length;
    const targetPath = state.videos[nextIdx].path;
    $("videoSelect").value = targetPath;
    loadVideo(targetPath);
  }
}

async function addBrowserMp4Files(fileList) {
  const files = [...(fileList || [])].filter((f) => /\.(mp4|mov)$/i.test(f.name) || /^video\//.test(f.type || ""));
  if (!files.length) {
    showToast("Selecciona fitxers MP4 o MOV de GoPro");
    return;
  }
  saveActiveBrowserClipState();

  let firstTargetId = null;
  let addedCount = 0;
  for (const file of files) {
    const existing = state.browserLibrary.find((c) => c.name === file.name && c.file.size === file.size);
    if (existing) {
      if (!firstTargetId) firstTargetId = existing.id;
      continue;
    }
    const id = `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const entry = {
      id,
      name: file.name,
      file,
      url: URL.createObjectURL(file),
      size_mb: (file.size / 1048576).toFixed(1),
      rawGpmf: null,
      videoMeta: null,
      telemetry: null,
      filterSig: null,
      pistesRaw: null,
      currentTime: 0,
      trimStart: 0,
      trimEnd: 0,
    };
    state.browserLibrary.push(entry);
    addedCount++;
    if (!firstTargetId) firstTargetId = id;
  }

  refreshBrowserDropdown();
  if (firstTargetId) {
    await activateBrowserClip(firstTargetId);
    if (addedCount > 1) showToast(`🎞️ ${addedCount} vídeos afegits a la sessió! Canvia-hi amb ◀ / ▶ o [ / ]`);
  }
}

async function activateBrowserClip(clipId) {
  if (clipId === "demo") {
    _videoLoadSeq++;
    saveActiveBrowserClipState();
    loadDemoSession();
    return;
  }
  const clip = state.browserLibrary.find((c) => c.id === clipId);
  if (!clip) return;

  const seq = ++_videoLoadSeq;
  saveActiveBrowserClipState();
  stopDemoPlayback();
  videoEl.pause();

  try {
    const firstParse = !clip.rawGpmf;
    if (firstParse) {
      showToast(`Analitzant ${clip.name} directament al navegador...`);
      const [raw, detectedFps] = await Promise.all([
        extractGpmfFromBrowserFile(clip.file),
        detectMp4VideoFps(clip.file),
      ]);
      clip.rawGpmf = raw;
      clip.detectedFps = detectedFps || 30;
    }
    if (seq !== _videoLoadSeq) return;

    state.activeBrowserClipId = clip.id;
    state.browserRawGpmf = clip.rawGpmf;
    state.browserVideoFile = clip.file;
    state.browserVideoUrl = clip.url;
    state.browserVideoName = clip.name;

    videoEl.src = clip.url;
    await new Promise((res) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        videoEl.removeEventListener("loadedmetadata", done);
        videoEl.removeEventListener("error", done);
        res();
      };
      const timer = setTimeout(done, 2500);
      videoEl.addEventListener("loadedmetadata", done);
      videoEl.addEventListener("error", done);
    });
    if (seq !== _videoLoadSeq) return;

    if (!clip.videoMeta) {
      clip.videoMeta = {
        filename: clip.name,
        width: videoEl.videoWidth || 1920,
        height: videoEl.videoHeight || 1080,
        duration_s: videoEl.duration || clip.rawGpmf.duration_s || 60,
        fps: clip.detectedFps || 30,
        video_codec: "LOCAL MP4",
        size_bytes: clip.file.size,
      };
      clip.trimStart = 0;
      clip.trimEnd = clip.videoMeta.duration_s;
      clip.currentTime = 0;
    }

    const fSig = getFilterSignature();
    if (!clip.telemetry || clip.filterSig !== fSig) {
      clip.telemetry = processTelemetryBrowser(clip.rawGpmf, state.filters);
      clip.filterSig = fSig;
    }

    state.telemetry = clip.telemetry;
    state.videoMeta = clip.videoMeta;
    state.trimStart = clip.trimStart;
    state.trimEnd = clip.trimEnd || clip.videoMeta.duration_s;
    state.segments = (Array.isArray(clip.segments) && clip.segments.length)
      ? JSON.parse(JSON.stringify(clip.segments))
      : [{ id: "seg_1", start: state.trimStart || 0, end: state.trimEnd || clip.videoMeta.duration_s }];
    state.activeSegmentId = clip.activeSegmentId || state.segments[0].id;
    state.activeTrimHandle = "in";
    state.currentTime = clip.currentTime || 0;
    if (state.currentTime > 0 && videoEl.readyState >= 1) {
      videoEl.currentTime = state.currentTime;
    }

    refreshBrowserDropdown();
    finishVideoSetup(clip.telemetry, clip.pistesRaw);
  } catch (err) {
    showToast(`Error llegint MP4: ${err.message}`);
  }
}

function removeBrowserClip(clipId) {
  const idx = state.browserLibrary.findIndex((c) => c.id === clipId);
  if (idx < 0) return;
  const [removed] = state.browserLibrary.splice(idx, 1);
  if (removed.url) URL.revokeObjectURL(removed.url);
  showToast(`Clip tret de la sessió: ${removed.name}`);
  if (state.browserLibrary.length > 0) {
    const nextClip = state.browserLibrary[Math.min(idx, state.browserLibrary.length - 1)];
    activateBrowserClip(nextClip.id);
  } else {
    loadDemoSession();
  }
}

function loadDemoSession() {
  stopDemoPlayback();
  videoEl.pause();
  const raw = createDemoTelemetryRaw();
  state.activeBrowserClipId = "demo";
  state.browserRawGpmf = raw;
  state.browserVideoFile = null;
  state.browserVideoUrl = null;
  state.browserVideoName = "Demo_Pyrenees_Hero11.MP4";
  const telem = processTelemetryBrowser(raw, state.filters);
  state.telemetry = telem;
  state.videoMeta = { filename: "Demo Pirineus (Hero 11)", width: 1440, height: 1260, duration_s: 60, fps: 30, video_codec: "DEMO 8:7" };
  state.trimStart = 0;
  state.trimEnd = 60;
  state.segments = [{ id: "seg_1", start: 0, end: 60 }];
  state.activeSegmentId = "seg_1";
  state.activeTrimHandle = "in";
  state.currentTime = 24.5;
  refreshBrowserDropdown();
  finishVideoSetup(telem);
}

function finishVideoSetup(telem, restoredPistesRaw = null) {
  updateProxyButton();
  updateGpsHealthBadge();
  updateVideoSwitcherButtons();
  state.pistesRaw = restoredPistesRaw || null;
  $("smartBanner")?.classList.add("hidden");
  const sug = telem?.suggested_preset;
  state.suggestedPresetId = sug || null;
  if (!state.widgets.length) {
    const defCustom = state.customPatterns.find((p) => p.isDefault);
    if (defCustom) applyPreset(defCustom, true);
    else if (sug && BUILTIN_PRESETS[sug]) applyPreset(BUILTIN_PRESETS[sug], true);
  }
  if (state.widgets.some((w) => w.type === "ski_piste")) {
    ensureSkiPistesLoaded();
  }
  layoutStage();
  renderLeftDock();
  renderInspector();
  renderSegmentPills();
  updateTimecode();
  if (telem?.diagnostics?.status === "corrupted_repaired") {
    showToast(`⚠️ GPS corrupte reparat (${telem.diagnostics.repaired_points} punts)! Obre GPS Lab.`);
  } else if (telem?.gps_source) {
    showToast(`✅ ${telem.camera_model} · ${telem.gps_source} (${telem.points.length} punts)`);
  }
}

// ---- Multi-Segment Trim & Frame-Accurate Cuts Engine (v3.1) ----
let _segUid = 2;

function getClipDuration() {
  return Math.max(0.2, state.videoMeta?.duration_s || state.telemetry?.duration_s || 60);
}

function getClipFrameStep() {
  return 1 / Math.max(15, Math.min(120, Number(state.videoMeta?.fps) || 30));
}

function ensureValidSegments() {
  const dur = getClipDuration();
  if (!Array.isArray(state.segments) || !state.segments.length) {
    state.segments = [{ id: "seg_1", start: state.trimStart || 0, end: state.trimEnd || dur }];
  }
  state.segments = state.segments
    .map((s) => {
      const start = Math.max(0, Math.min(dur - 0.1, Number(s.start) || 0));
      const end = Math.max(start + 0.1, Math.min(dur, Number(s.end) || dur));
      return { id: s.id || `seg_${_segUid++}`, start, end };
    })
    .sort((a, b) => a.start - b.start);
  if (!state.segments.some((s) => s.id === state.activeSegmentId)) {
    state.activeSegmentId = state.segments[0].id;
  }
  syncTrimFromActiveSegment();
  return state.segments;
}

function getActiveSegment() {
  const segs = ensureValidSegments();
  return segs.find((s) => s.id === state.activeSegmentId) || segs[0];
}

function syncTrimFromActiveSegment() {
  const segs = state.segments || [];
  const act = segs.find((s) => s.id === state.activeSegmentId) || segs[0];
  if (act) {
    state.trimStart = act.start;
    state.trimEnd = act.end;
  }
  const btnIn = $("btnTrimIn");
  const btnOut = $("btnTrimOut");
  if (btnIn) btnIn.classList.toggle("active", state.activeTrimHandle === "in");
  if (btnOut) btnOut.classList.toggle("active", state.activeTrimHandle === "out");
}

function getJoinedExportSegments() {
  const dur = getClipDuration();
  return ensureValidSegments().map((s) => ({
    start: Math.max(0, Math.min(dur - 0.1, s.start)),
    end: Math.max(0.15, Math.min(dur, s.end)),
  }));
}

function renderSegmentPills() {
  const bar = $("segmentPillsBar");
  if (!bar) return;
  const dur = getClipDuration();
  const segs = ensureValidSegments();
  const isFullSingle = segs.length === 1 && segs[0].start <= 0.04 && segs[0].end >= dur - 0.04;
  if (isFullSingle) {
    bar.innerHTML = "";
    return;
  }
  const totalDur = segs.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
  bar.innerHTML = segs.map((s, idx) => `
    <span class="seg-pill${s.id === state.activeSegmentId ? " active" : ""}" data-seg="${s.id}" title="Clica per seleccionar i saltar al retall #${idx + 1}">
      <span>#${idx + 1} ${formatTimeMMSS(s.start)}–${formatTimeMMSS(s.end)}</span>
      ${segs.length > 1 ? `<button type="button" class="seg-pill-del" data-del-seg="${s.id}" title="Eliminar aquest retall">✕</button>` : ""}
    </span>
  `).join("") + `<span class="seg-total-badge" title="Durada total del clip final unit">Σ ${formatTimeMMSS(totalDur, false)}</span>`;

  bar.querySelectorAll("[data-seg]").forEach((el) => {
    el.onclick = (ev) => {
      if (ev.target.closest("[data-del-seg]")) return;
      state.activeSegmentId = el.dataset.seg;
      syncTrimFromActiveSegment();
      const act = getActiveSegment();
      seekTo(act.start);
      renderSegmentPills();
    };
  });
  bar.querySelectorAll("[data-del-seg]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      deleteSegment(btn.dataset.delSeg);
    };
  });
}

function setSegmentBoundary(edge, tSec, silent = false) {
  const dur = getClipDuration();
  const segs = ensureValidSegments();
  const idx = segs.findIndex((s) => s.id === state.activeSegmentId);
  const seg = idx >= 0 ? segs[idx] : segs[0];
  const minLen = Math.max(0.15, getClipFrameStep() * 3);
  const minBound = idx > 0 ? segs[idx - 1].end : 0;
  const maxBound = idx >= 0 && idx + 1 < segs.length ? segs[idx + 1].start : dur;
  state.activeTrimHandle = edge;
  if (edge === "in") {
    seg.start = Math.max(minBound, Math.min(seg.end - minLen, tSec));
  } else {
    seg.end = Math.min(maxBound, Math.max(seg.start + minLen, tSec));
  }
  ensureValidSegments();
  renderSegmentPills();
  renderTimeline(timelineCanvas, state);
  drawCurrentHud();
  if (!silent) showToast(`${edge === "in" ? "Inici [In]" : "Final [Out]"}: ${formatTimeMMSS(edge === "in" ? seg.start : seg.end, true)}`);
}

function nudgeActiveTrimHandle(frameDelta) {
  const seg = getActiveSegment();
  const edge = state.activeTrimHandle === "out" ? "out" : "in";
  const step = getClipFrameStep() * frameDelta;
  const targetT = (edge === "in" ? seg.start : seg.end) + step;
  setSegmentBoundary(edge, targetT, true);
  const updated = getActiveSegment();
  seekTo(edge === "in" ? updated.start : updated.end);
}

function splitSegmentAtPlayhead() {
  const segs = ensureValidSegments();
  const t = state.currentTime || 0;
  const target = segs.find((s) => t > s.start + 0.25 && t < s.end - 0.25);
  if (!target) {
    showToast("Situa el cursor dins d'un retall per dividir-lo (S)");
    return;
  }
  const rightId = `seg_${_segUid++}`;
  const origEnd = target.end;
  target.end = t;
  state.segments.push({ id: rightId, start: t, end: origEnd });
  state.activeSegmentId = rightId;
  state.activeTrimHandle = "in";
  ensureValidSegments();
  renderSegmentPills();
  renderTimeline(timelineCanvas, state);
  drawCurrentHud();
  showToast(`✂️ Retall dividit a ${formatTimeMMSS(t, true)} (${state.segments.length} retalls)`);
}

function addNewSegmentAtPlayhead() {
  const dur = getClipDuration();
  const segs = ensureValidSegments();
  const cur = state.currentTime || 0;
  // Find a clean non-overlapping start point (prefer playhead if outside existing segments, else after last segment)
  let start = cur;
  const inside = segs.find((s) => cur >= s.start - 0.05 && cur <= s.end + 0.05);
  if (inside) {
    const afterLast = segs[segs.length - 1].end;
    if (afterLast < dur - 0.6) start = Math.min(dur - 0.5, afterLast + 0.2);
    else {
      // Find largest gap between segments
      let bestGap = { start: 0, len: segs[0].start };
      for (let i = 1; i < segs.length; i++) {
        const gLen = segs[i].start - segs[i - 1].end;
        if (gLen > bestGap.len) bestGap = { start: segs[i - 1].end, len: gLen };
      }
      if (bestGap.len >= 0.4) start = bestGap.start + 0.1;
      else {
        showToast("Mou el final d'un retall primer per deixar espai, o usa ✂️ Dividir (S)");
        return;
      }
    }
  }
  const nextSeg = segs.find((s) => s.start > start);
  const maxEnd = nextSeg ? Math.max(start + 0.3, nextSeg.start - 0.05) : dur;
  const end = Math.min(maxEnd, start + Math.min(10, Math.max(1.5, (maxEnd - start) * 0.6)));
  const newId = `seg_${_segUid++}`;
  state.segments.push({ id: newId, start, end });
  state.activeSegmentId = newId;
  state.activeTrimHandle = "in";
  ensureValidSegments();
  seekTo(start);
  renderSegmentPills();
  renderTimeline(timelineCanvas, state);
  showToast(`+ Retall #${state.segments.length} afegit (${formatTimeMMSS(start)}–${formatTimeMMSS(end)})`);
}

function deleteSegment(id) {
  if ((state.segments || []).length <= 1) {
    resetSegmentsToFull();
    return;
  }
  state.segments = state.segments.filter((s) => s.id !== id);
  ensureValidSegments();
  renderSegmentPills();
  renderTimeline(timelineCanvas, state);
  drawCurrentHud();
  showToast(`Retall eliminat (${state.segments.length} restants)`);
}

function resetSegmentsToFull() {
  const dur = getClipDuration();
  state.segments = [{ id: "seg_1", start: 0, end: dur }];
  state.activeSegmentId = "seg_1";
  state.activeTrimHandle = "in";
  ensureValidSegments();
  renderSegmentPills();
  renderTimeline(timelineCanvas, state);
  drawCurrentHud();
  showToast("Retalls restablerts a tot el clip");
}

function advancePlaybackAcrossSegments(curT) {
  const segs = ensureValidSegments();
  if (segs.length === 1) {
    const s = segs[0];
    if (s.end > s.start + 0.2 && curT >= s.end) return s.start;
    return null;
  }
  // Find current segment or jump across excluded gap to the next segment!
  for (let i = 0; i < segs.length; i++) {
    if (curT < segs[i].start - 0.03) return segs[i].start;
    if (curT < segs[i].end - 0.02) return null; // inside kept segment i
  }
  return segs[0].start; // past last segment -> loop back to start of cut 1
}

// ---- Playback & Sync ----
function stopDemoPlayback() {
  state.demoPlaying = false;
  cancelAnimationFrame(state.demoTimer);
}

function togglePlayPause() {
  if (state.webMode && !state.browserVideoUrl) {
    if (state.demoPlaying) {
      stopDemoPlayback();
    } else {
      state.demoPlaying = true;
      let lastTs = performance.now();
      const step = (now) => {
        if (!state.demoPlaying) return;
        const dt = ((now - lastTs) / 1000) * Number($("playbackRate").value || 1);
        lastTs = now;
        state.currentTime += dt;
        const jumpT = advancePlaybackAcrossSegments(state.currentTime);
        if (jumpT !== null) state.currentTime = jumpT;
        updateTimecode();
        drawCurrentHud();
        renderTimeline(timelineCanvas, state);
        state.demoTimer = requestAnimationFrame(step);
      };
      state.demoTimer = requestAnimationFrame(step);
    }
    updateTimecode();
    scheduleFsBarAutoHide();
    return;
  }
  if (videoEl.paused) {
    const jumpT = advancePlaybackAcrossSegments(state.currentTime);
    if (jumpT !== null) {
      videoEl.currentTime = jumpT;
      state.currentTime = jumpT;
    }
    videoEl.play().catch(() => {});
  } else {
    videoEl.pause();
  }
}

function seekTo(sec) {
  const dur = state.videoMeta?.duration_s || state.telemetry?.duration_s || 0;
  const clamped = Math.max(0, Math.min(dur, sec));
  state.currentTime = clamped;
  if ((!state.webMode || state.browserVideoUrl) && videoEl.readyState >= 1) {
    videoEl.currentTime = clamped;
  }
  updateTimecode();
  drawCurrentHud();
  renderTimeline(timelineCanvas, state);
}

function updateTimecode() {
  const dur = state.videoMeta?.duration_s || state.telemetry?.duration_s || 0;
  $("timecodeDisplay").textContent = `${formatTimeMMSS(state.currentTime, true)} / ${formatTimeMMSS(dur)}`;
  const isPlaying = (state.webMode && !state.browserVideoUrl) ? state.demoPlaying : !videoEl.paused;
  $("btnPlayPause").textContent = isPlaying ? "⏸ Pausa" : "▶ Play";
  const fsRange = $("fsScrubRange");
  if (fsRange && document.activeElement !== fsRange) {
    fsRange.value = dur > 0 ? String(Math.round((state.currentTime / dur) * 1000)) : "0";
  }
  const fsTitle = $("fsClipTitle");
  if (fsTitle) fsTitle.textContent = state.videoMeta?.filename || state.browserVideoName || "";
}

function setupVideoSyncLoop() {
  const onFrame = (now, meta) => {
    if (!videoEl.paused && !state.exporting) {
      state.currentTime = meta?.mediaTime ?? videoEl.currentTime;
      const jumpT = advancePlaybackAcrossSegments(state.currentTime);
      if (jumpT !== null) {
        videoEl.currentTime = jumpT;
        state.currentTime = jumpT;
      }
      updateTimecode();
      drawCurrentHud();
      renderTimeline(timelineCanvas, state);
    }
    if ("requestVideoFrameCallback" in videoEl) videoEl.requestVideoFrameCallback(onFrame);
  };
  if ("requestVideoFrameCallback" in videoEl) videoEl.requestVideoFrameCallback(onFrame);
  else {
    const raf = () => {
      if (!videoEl.paused && !state.exporting) {
        state.currentTime = videoEl.currentTime;
        const jumpT = advancePlaybackAcrossSegments(state.currentTime);
        if (jumpT !== null) { videoEl.currentTime = jumpT; state.currentTime = jumpT; }
        updateTimecode(); drawCurrentHud(); renderTimeline(timelineCanvas, state);
      }
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
  }
  const onVideoFrameReady = () => {
    if (!state.exporting) {
      state.currentTime = videoEl.currentTime;
      updateTimecode();
      drawCurrentHud();
      renderTimeline(timelineCanvas, state);
    }
  };
  videoEl.addEventListener("seeked", onVideoFrameReady);
  videoEl.addEventListener("loadeddata", onVideoFrameReady);
  videoEl.addEventListener("canplay", onVideoFrameReady);
  videoEl.addEventListener("play", updateTimecode);
  videoEl.addEventListener("pause", updateTimecode);
  videoEl.addEventListener("error", () => {
    if (!state.webMode && !state.useProxy && state.proxyStatus.status === "none") {
      showToast("Generant Proxy GPU per reproducció fluida...");
      startProxyBuild();
    }
  });
}

// ---- GPS Repair Lab Modal ----
function openGpsDiffLab() {
  if (!state.telemetry) return;
  $("gpsLabModal").classList.add("open");
  refreshGpsLabUI();
}

function refreshGpsLabUI() {
  const dg = state.telemetry?.diagnostics;
  if (!dg) return;
  $("gpsLabSummary").innerHTML = `
    <div><b>Salut GPS:</b> <span style="color:${dg.health_pct > 90 ? "var(--ok)" : dg.health_pct > 65 ? "var(--warn)" : "var(--hot)"};font-family:var(--font-mono);">${dg.health_pct}%</span> (${dg.valid_gps_points}/${dg.raw_gps_points})</div>
    <div><b>Reparats:</b> <span style="font-family:var(--font-mono);color:#c77dff">${dg.repaired_points}</span></div>
    <div><b>Teleports GPS:</b> <span style="font-family:var(--font-mono);color:var(--hot)">${dg.jump_spike_count}</span>${dg.raw_max_jump_m > 25 ? ` (màx ${Math.round(dg.raw_max_jump_m)}m)` : ""}</div>
    <div><b>Pics Altitud:</b> <span style="font-family:var(--font-mono);color:var(--warn)">${dg.alt_spike_count}</span></div>
    <div><b>DOP:</b> <span style="font-family:var(--font-mono)">${dg.dop_min ?? "-"} – ${dg.dop_max ?? "-"}</span></div>
  `;
  $("labMinFix").value = String(state.filters.min_fix);
  $("labMaxDop").value = String(state.filters.max_dop);
  $("labMaxJump").value = String(state.filters.max_jump);
  $("labSmoothGps").value = String(state.filters.smooth_gps);
  $("labValFix").textContent = `${state.filters.min_fix}D`;
  $("labValDop").textContent = String(state.filters.max_dop);
  $("labValJump").textContent = `${state.filters.max_jump} m`;
  $("labValSmooth").textContent = String(state.filters.smooth_gps);
  requestAnimationFrame(() => renderGpsDiffLab($("diffMapCanvas"), $("diffAltCanvas"), state.telemetry));
}

// ---- Export Video (GPU FFmpeg in Local Mode | Hardware WebCodecs MP4 in Static Web Mode) ----
let _summaryProbeSeq = 0;
let _lastExportBlobUrl = null;

function updateExportModalModeUI() {
  const titleEl = $("exportModalTitle");
  if (titleEl) {
    titleEl.textContent = t(state.lang, state.webMode ? "exportTitleWeb" : "exportTitleLocal");
  }
  const modeSel = $("expMode");
  if (modeSel) {
    const localOnly = new Set(["alpha_webm", "alpha_mov", "chroma_green"]);
    for (const opt of modeSel.options) {
      if (localOnly.has(opt.value)) {
        opt.disabled = state.webMode;
        const base = opt.dataset.baseLabel || opt.textContent.replace(/ \(Només Mode Local\)$/, "");
        opt.dataset.baseLabel = base;
        opt.textContent = state.webMode ? `${base} (Només Mode Local)` : base;
      }
    }
    if (state.webMode) modeSel.value = "mp4";
  }
  const qualSel = $("expQuality");
  if (qualSel) {
    const qLabels = state.webMode
      ? { ultra: "Ultra (Màxima nitidesa · Cel/Neu nets)", high: "Alta (Recomanat · Equilibrat)", medium: "Mitjana (Més compacte)" }
      : { ultra: "Ultra (CQ 16)", high: "Alta (CQ 20)", medium: "Mitjana (CQ 25)" };
    for (const opt of qualSel.options) {
      if (qLabels[opt.value]) opt.textContent = qLabels[opt.value];
    }
    qualSel.title = state.webMode
      ? "Controla el quantitzador (QP) / bitrate VBR del codificador GPU WebCodecs del navegador"
      : "Controla la qualitat constant (CQ) del codificador GPU FFmpeg";
  }
}

function updateExportSummary() {
  if (!state.videoMeta) return;
  const segs = getJoinedExportSegments();
  const dur = Math.max(0.2, segs.reduce((acc, s) => acc + Math.max(0.1, s.end - s.start), 0));
  const rangeLabel = segs.length > 1
    ? `${segs.length} retalls units (${dur.toFixed(1)}s)`
    : `${formatTimeMMSS(segs[0].start)} → ${formatTimeMMSS(segs[0].end)} (${dur.toFixed(1)}s)`;
  const res = $("expRes").value;
  const aspect = $("expAspect").value;
  const vidFpsChoice = $("expVideoFps")?.value || "original";
  const quality = $("expQuality").value;
  const dims = computeWebExportDimensions(state.videoMeta.width, state.videoMeta.height, res, aspect);
  const lensTag = LENS_PRESETS[state.lens.lens]?.name_ca || "Wide";
  const srcFps = Number(state.videoMeta.fps) || 30;
  const outFps = vidFpsChoice === "original" ? Math.min(60, Math.max(24, srcFps)) : Number(vidFpsChoice);
  const estBps = computeTargetBitrateBps(dims.width, dims.height, outFps, quality);
  const estMb = (estBps * dur) / 8 / 1048576;
  const estSizeStr = estMb >= 1024 ? `~${(estMb / 1024).toFixed(2)} GB` : `~${Math.round(estMb)} MB`;

  if (!state.webMode) {
    const fpsLbl = vidFpsChoice === "original" ? `${srcFps}fps` : `${vidFpsChoice}fps`;
    const enc = `${state.serverInfo?.encoder?.label || "FFmpeg"} · ${dims.width}×${dims.height} @ ${fpsLbl} · ${lensTag}`;
    $("expSummaryInfo").textContent = `${rangeLabel} · ${enc}`;
    return;
  }
  const baseTxt = `${rangeLabel} · MP4 ${dims.width}×${dims.height} @ ${outFps}fps (${Math.round(estBps / 1e6)} Mbps · ${estSizeStr}) · ${lensTag}`;
  $("expSummaryInfo").textContent = baseTxt;
  const seq = ++_summaryProbeSeq;
  probeWebEncoderSupport(dims.width, dims.height, outFps, quality, $("expCodec").value).then((info) => {
    if (seq !== _summaryProbeSeq || !info) return;
    const codecTag = info.codec.startsWith("hvc1") ? "HEVC" : "H.264";
    const rateTag = info.bitrateMode === "quantizer" && info.quantizer != null
      ? `QP ${info.quantizer}`
      : info.bitrateMode === "constant"
        ? "CBR"
        : "VBR";
    const modeTag = info.latencyMode === "realtime" ? " · realtime" : "";
    const detail = `${codecTag} · ${rateTag}${modeTag}`;
    const sizeInfo = info.bitrateMode === "quantizer"
      ? `${rangeLabel} · MP4 ${dims.width}×${dims.height} @ ${outFps}fps · ${lensTag}`
      : baseTxt;
    if (info.hwMode === "prefer-hardware") {
      $("expSummaryInfo").textContent = `${sizeInfo} · ⚡ GPU (${detail})`;
    } else {
      $("expSummaryInfo").textContent = `${sizeInfo} · ⚠️ CPU (${detail} · per NVENC 3× ràpid usa start_gotelem.bat)`;
    }
  }).catch(() => {});
}

function openExportModal() {
  if (!state.videoMeta) return;
  updateExportModalModeUI();
  if (state.exporting) {
    $("exportModal").classList.add("open");
    return;
  }
  if (state.lens.aspect !== "original") $("expAspect").value = state.lens.aspect;
  else if (state.safeArea !== "off") $("expAspect").value = state.safeArea;
  const origOpt = $("expVideoFps")?.querySelector('option[value="original"]');
  if (origOpt) origOpt.textContent = `Original (${state.videoMeta.fps || 30} fps)`;
  const origResOpt = $("expRes")?.querySelector('option[value="original"]');
  if (origResOpt) origResOpt.textContent = `Original del vídeo (${state.videoMeta.width}×${state.videoMeta.height})`;
  updateExportSummary();
  $("exportProgressBox").style.display = "none";
  $("exportDoneBox").style.display = "none";
  $("btnStartExport").disabled = false;
  $("btnCancelExport").style.display = "none";
  $("exportModal").classList.add("open");
}

function buildRollKeyframes(trimStart, trimEnd) {
  if (state.lens.lens !== "linear_horizon" || !state.telemetry?.points?.length) return null;
  const maxAbs = state.lens.horizonLockMode === "45" ? 45 : state.lens.horizonLockMode === "25" ? 25 : 360;
  const offsetDeg = state.lens.rollOffsetDeg || 0;
  const syncS = (state.global.timeSyncMs || 0) / 1000;
  const dur = Math.max(0.2, trimEnd - trimStart);
  const step = Math.max(0.25, dur / 80); // up to ~80 compact smooth keyframes
  const kfs = [];
  for (let rel = 0; rel <= dur + 0.01; rel += step) {
    const tAbs = Math.min(trimEnd, trimStart + rel);
    const hz = sampleHorizonAt(state.telemetry, tAbs + syncS);
    const clamped = Math.max(-maxAbs, Math.min(maxAbs, hz.roll || 0));
    kfs.push([Number(rel.toFixed(3)), Number((offsetDeg + clamped).toFixed(2))]);
  }
  return kfs;
}

async function runBrowserMp4Export() {
  // Pure client-side WebCodecs Hardware MP4 Exporter (NEVER plays the visible stage video!)
  state.exporting = true;
  state.exportCancelled = false;
  stopDemoPlayback();
  videoEl.pause();
  updateTimecode();
  $("btnStartExport").disabled = true;
  $("btnCancelExport").style.display = "inline-flex";
  $("exportProgressBox").style.display = "block";
  $("exportDoneBox").style.display = "none";
  $("expPctText").textContent = "0%";
  $("expProgressFill").style.width = "0%";
  $("expStatusText").textContent = "Inicialitzant motor WebCodecs GPU MP4...";
  $("expSubText").textContent = "";

  try {
    const res = await exportVideoInBrowser({
      state,
      file: state.browserVideoFile,
      videoUrl: state.browserVideoUrl,
      resolution: $("expRes").value,
      aspect: $("expAspect").value,
      videoFps: $("expVideoFps")?.value || "original",
      overlayFps: Number($("expFps").value) || 15,
      quality: $("expQuality").value,
      codec: $("expCodec").value,
      muteAudio: $("expMute").checked,
      trimStart: state.trimStart || 0,
      trimEnd: state.trimEnd || state.videoMeta.duration_s,
      segments: getJoinedExportSegments(),
      drawDemoFn: (cvs, dw, dh, ft) => drawDemoBackdrop(dw, dh, ft, cvs),
      isCancelled: () => state.exportCancelled,
      onProgress: ({ pct, status, sub }) => {
        $("expPctText").textContent = `${pct}%`;
        $("expProgressFill").style.width = `${pct}%`;
        if (status) $("expStatusText").textContent = status;
        if (sub !== undefined) $("expSubText").textContent = sub;
      },
    });

    if (res && !state.exportCancelled) {
      if (_lastExportBlobUrl) {
        URL.revokeObjectURL(_lastExportBlobUrl);
        _lastExportBlobUrl = null;
      }
      const url = URL.createObjectURL(res.blob);
      _lastExportBlobUrl = url;
      const fname = `${state.browserVideoName.replace(/\.[^.]+$/, "")}_gotelem_${res.width}x${res.height}.mp4`;
      $("expPctText").textContent = "100%";
      $("expProgressFill").style.width = "100%";
      const rateInfo = res.bitrateMode === "quantizer" && res.quantizer != null
        ? ` · QP ${res.quantizer}`
        : res.bitrateMode === "variable"
          ? " · VBR"
          : "";
      $("expStatusText").textContent = `MP4 generat en ${res.elapsedS}s (${res.width}×${res.height}${rateInfo}${res.hasAudio ? " + àudio original" : ""})!`;
      $("exportDoneBox").style.display = "block";
      $("expDonePath").textContent = `${fname} (${(res.blob.size / 1048576).toFixed(1)} MB)`;
      $("expDownloadLink").href = url;
      $("expDownloadLink").download = fname;
      $("btnOpenExportsFolder").style.display = "none";
      showToast(`✅ MP4 ${res.width}×${res.height} llest!`);
    } else if (state.exportCancelled) {
      $("expStatusText").textContent = "Exportació cancel·lada.";
    }
  } catch (err) {
    $("expStatusText").textContent = `❌ Error: ${err.message}`;
    showToast(`Error exportant: ${err.message}`);
  } finally {
    state.exporting = false;
    $("btnStartExport").disabled = false;
    $("btnCancelExport").style.display = "none";
  }
}

async function runVideoExport() {
  if (state.webMode) { return runBrowserMp4Export(); }
  if (state.exporting || !state.currentVideoPath) return;
  state.exporting = true;
  state.exportCancelled = false;
  videoEl.pause();
  updateTimecode();

  $("btnStartExport").disabled = true;
  $("btnCancelExport").style.display = "inline-flex";
  $("exportProgressBox").style.display = "block";
  $("exportDoneBox").style.display = "none";
  $("btnOpenExportsFolder").style.display = "inline-flex";
  $("expStatusText").textContent = "Carregant tessel·les de mapa i iniciant FFmpeg GPU...";
  $("expPctText").textContent = "0%";
  $("expProgressFill").style.width = "0%";
  $("expSubText").textContent = "";

  try {
    await prewarmMapTiles(state.widgets, state.telemetry);
    const aspect = $("expAspect").value;
    const resolution = $("expRes").value;
    const segs = getJoinedExportSegments();
    const mode = $("expMode").value;
    const estDims = computeWebExportDimensions(state.videoMeta.width, state.videoMeta.height, resolution, aspect);
    const useRawRgba = (mode === "mp4") || ((estDims.width * estDims.height) <= (1920 * 1200));
    const frameCodec = useRawRgba ? "raw_rgba" : "webp";

    // Only remap widget coords if stage was still in 8:7 original while exporting cropped aspect
    const crop = state.lens.aspect === "original" ? getAspectCropRect(aspect) : { x: 0, y: 0, w: 1, h: 1 };
    const remappedWidgets = state.widgets.map((w) => ({
      ...w,
      x: (w.x - crop.x) / crop.w,
      y: (w.y - crop.y) / crop.h,
      w: w.w / crop.w,
      h: w.h / crop.h,
    }));
    const exportState = { ...state, widgets: remappedWidgets };
    const t0All = performance.now();
    const partFilenames = [];
    let finalRes = null;

    for (let sIdx = 0; sIdx < segs.length; sIdx++) {
      const seg = segs[sIdx];
      const segPrefix = segs.length > 1 ? `[Retall ${sIdx + 1}/${segs.length}] ` : "";
      const payload = {
        path: state.currentVideoPath,
        mode,
        resolution,
        aspect,
        video_fps: $("expVideoFps")?.value || "original",
        overlay_fps: Number($("expFps").value),
        trim_start: seg.start,
        trim_end: seg.end,
        mute_audio: $("expMute").checked,
        quality: $("expQuality").value,
        codec: $("expCodec").value,
        frame_codec: frameCodec,
        lens_cfg: state.lens,
        roll_keyframes: buildRollKeyframes(seg.start, seg.end),
      };
      const startResp = await fetch("/api/export/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const session = await startResp.json();
      if (session.error) throw new Error(session.error);
      state.activeExportJobId = session.job_id;

      const ovW = session.overlay_width || session.width;
      const ovH = session.overlay_height || session.height;
      const expCanvas = document.createElement("canvas");
      expCanvas.width = ovW; expCanvas.height = ovH;
      const expCtx = expCanvas.getContext("2d", { willReadFrequently: useRawRgba });

      const total = session.total_frames;
      const fps = session.overlay_fps;
      const t0 = performance.now();
      let pendingUpload = null;
      const uploadFrame = async (body, contentType) => {
        const r = await fetch(`/api/export/frame?job_id=${session.job_id}`, {
          method: "POST",
          headers: { "Content-Type": contentType },
          body,
        });
        if (!r.ok) { const err = await r.json().catch(() => ({})); throw new Error(err.error || "Error enviant frame"); }
      };

      for (let i = 0; i < total; i++) {
        if (state.exportCancelled) {
          if (pendingUpload) await pendingUpload.catch(() => {});
          await fetch("/api/export/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: session.job_id }) });
          $("expStatusText").textContent = "Exportació cancel·lada.";
          return;
        }
        renderHudFrame(expCtx, ovW, ovH, exportState, session.trim_start + i / fps);

        let frameBody, contentType;
        if (useRawRgba) {
          frameBody = expCtx.getImageData(0, 0, ovW, ovH).data.buffer;
          contentType = "application/octet-stream";
        } else {
          frameBody = await new Promise((res) => expCanvas.toBlob(res, "image/webp", 0.90));
          contentType = "image/webp";
        }

        if (pendingUpload) await pendingUpload;
        pendingUpload = uploadFrame(frameBody, contentType);

        if (i % 4 === 0 || i === total - 1) {
          const segFrac = (i + 1) / Math.max(1, total);
          const pct = Math.min(98, Math.round(((sIdx + segFrac) / segs.length) * 100));
          const elapsed = (performance.now() - t0) / 1000;
          const speedFps = (i + 1) / Math.max(0.1, elapsed);
          const eta = Math.max(0, (total - i - 1) / Math.max(0.1, speedFps));
          $("expPctText").textContent = `${pct}%`;
          $("expProgressFill").style.width = `${pct}%`;
          $("expStatusText").textContent = `${segPrefix}Renderitzant overlay (${session.width}×${session.height}) · ${session.encoder}`;
          $("expSubText").textContent = `Frame ${i + 1}/${total} · ${speedFps.toFixed(1)} fps · Restant: ~${eta.toFixed(0)}s`;
        }
      }
      if (pendingUpload) await pendingUpload;

      $("expStatusText").textContent = `${segPrefix}Finalitzant muxing amb FFmpeg GPU...`;
      const finResp = await fetch("/api/export/finish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: session.job_id }) });
      const fin = await finResp.json();
      if (fin.status !== "done") throw new Error(fin.error || "Error finalitzant vídeo");
      partFilenames.push(fin.output_filename);
      finalRes = fin;
    }

    if (partFilenames.length > 1) {
      $("expStatusText").textContent = `Unint ${partFilenames.length} retalls sense pèrdua amb FFmpeg...`;
      const catResp = await fetch("/api/export/concat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filenames: partFilenames }),
      });
      const catFin = await catResp.json();
      if (catFin.status !== "done") throw new Error(catFin.error || "Error unint retalls");
      finalRes = { ...catFin, elapsed_s: ((performance.now() - t0All) / 1000).toFixed(1) };
    }

    $("expPctText").textContent = "100%";
    $("expProgressFill").style.width = "100%";
    $("expStatusText").textContent = `Completat en ${finalRes.elapsed_s}s!`;
    $("exportDoneBox").style.display = "block";
    $("expDonePath").textContent = `${finalRes.output_path} (${(finalRes.size_bytes / 1048576).toFixed(1)} MB)`;
    $("expDownloadLink").href = `/api/exports/download/${encodeURIComponent(finalRes.output_filename)}`;
    $("expDownloadLink").download = finalRes.output_filename;
    showToast("✅ Vídeo exportat correctament!");
  } catch (err) {
    $("expStatusText").textContent = `❌ Error: ${err.message}`;
    showToast(`Error exportant: ${err.message}`);
  } finally {
    state.exporting = false;
    state.activeExportJobId = null;
    $("btnStartExport").disabled = false;
    $("btnCancelExport").style.display = "none";
  }
}

// ---- Custom Templates Pro Manager (Create, Update, Edit/Rename, Duplicate, Default, Delete, JSON I/O) ----
function snapshotStageForTemplate(includeGlobal = true, includeLens = true) {
  return {
    theme: state.themeId,
    customTheme: state.themeId === "custom" ? { ...state.customTheme } : null,
    global: includeGlobal ? { ...state.global } : null,
    lens: includeLens ? { ...state.lens } : null,
    includeGlobal: Boolean(includeGlobal),
    includeLens: Boolean(includeLens),
    widgets: state.widgets.map(({ type, x, y, w, h, opacity, props }) => ({
      type, x, y, w, h, opacity, props: JSON.parse(JSON.stringify(props || {})),
    })),
    updatedAt: new Date().toISOString(),
  };
}

function openTemplateModal(existingId = null) {
  state.editingTemplateId = existingId;
  const existing = existingId ? state.customPatterns.find((p) => p.id === existingId) : null;
  $("tplModalTitle").textContent = existing ? "✏️ Editar Plantilla" : "💾 Nova Plantilla Personalitzada";
  $("tplInputName").value = existing ? existing.name : `El meu estil ${state.customPatterns.length + 1}`;
  $("tplInputDesc").value = existing ? (existing.description || "") : "";
  $("tplIncludeGlobal").checked = existing ? existing.includeGlobal !== false : true;
  $("tplIncludeLens").checked = existing ? Boolean(existing.includeLens) : true;
  $("tplIsDefault").checked = existing ? Boolean(existing.isDefault) : false;
  $("tplCaptureLayoutRow").style.display = existing ? "flex" : "none";
  $("tplCaptureLayout").checked = false;
  $("btnSaveTemplateModal").textContent = existing ? "Guardar canvis" : "Crear plantilla";
  $("templateModal").classList.add("open");
  setTimeout(() => { $("tplInputName").focus(); $("tplInputName").select(); }, 30);
}

async function saveTemplateFromModal() {
  const name = ($("tplInputName").value || "").trim();
  if (!name) { showToast("Posa un nom a la plantilla"); $("tplInputName").focus(); return; }
  const description = ($("tplInputDesc").value || "").trim();
  const includeGlobal = $("tplIncludeGlobal").checked;
  const includeLens = $("tplIncludeLens").checked;
  const isDefault = $("tplIsDefault").checked;

  if (isDefault) {
    state.customPatterns.forEach((p) => { p.isDefault = false; });
  }

  if (state.editingTemplateId) {
    const target = state.customPatterns.find((p) => p.id === state.editingTemplateId);
    if (target) {
      target.name = name;
      target.description = description;
      target.includeGlobal = includeGlobal;
      target.includeLens = includeLens;
      target.isDefault = isDefault;
      if ($("tplCaptureLayout").checked) {
        Object.assign(target, snapshotStageForTemplate(includeGlobal, includeLens));
      } else {
        if (includeGlobal && !target.global) target.global = { ...state.global };
        if (includeLens && !target.lens) target.lens = { ...state.lens };
        target.updatedAt = new Date().toISOString();
      }
      state.activePatternId = target.id;
    }
    showToast(`✅ Plantilla «${name}» actualitzada`);
  } else {
    const newTpl = ensurePatternShape({
      id: `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      description,
      isDefault,
      ...snapshotStageForTemplate(includeGlobal, includeLens),
    });
    state.customPatterns.push(newTpl);
    state.activePatternId = newTpl.id;
    showToast(`💾 Plantilla «${name}» creada!`);
  }

  $("templateModal").classList.remove("open");
  state.editingTemplateId = null;
  await persistCustomPatterns(true);
  renderLeftDock();
}

async function updateCustomTemplateFromStage(id) {
  const target = state.customPatterns.find((p) => p.id === id);
  if (!target) return;
  Object.assign(target, snapshotStageForTemplate(target.includeGlobal !== false, Boolean(target.includeLens)));
  state.activePatternId = target.id;
  await persistCustomPatterns(true);
  renderLeftDock();
  showToast(`💾 Disseny actual guardat a «${target.name}»`);
}

async function duplicateTemplateToCustom(src) {
  const copy = ensurePatternShape({
    ...JSON.parse(JSON.stringify(src)),
    id: `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: `${src.name || "Plantilla"} (còpia)`,
    isDefault: false,
    updatedAt: new Date().toISOString(),
  });
  state.customPatterns.push(copy);
  await persistCustomPatterns(true);
  renderLeftDock();
  showToast(`⧉ Plantilla «${copy.name}» creada`);
}

async function toggleDefaultTemplate(id) {
  const target = state.customPatterns.find((p) => p.id === id);
  if (!target) return;
  const nextVal = !target.isDefault;
  state.customPatterns.forEach((p) => { p.isDefault = false; });
  target.isDefault = nextVal;
  target.updatedAt = new Date().toISOString();
  await persistCustomPatterns(true);
  renderLeftDock();
  showToast(nextVal ? `★ «${target.name}» serà la plantilla per defecte en obrir` : "Plantilla per defecte desactivada");
}

async function deleteCustomTemplate(id) {
  const target = state.customPatterns.find((p) => p.id === id);
  if (!target) return;
  if (!confirm(`Segur que vols eliminar la plantilla «${target.name}»?`)) return;
  state.customPatterns = state.customPatterns.filter((p) => p.id !== id);
  if (state.activePatternId === id) state.activePatternId = null;
  await persistCustomPatterns(true);
  renderLeftDock();
  showToast(`🗑️ Plantilla «${target.name}» eliminada`);
}

function exportTemplatesJson() {
  if (!state.customPatterns.length) {
    showToast("No tens cap plantilla personalitzada per exportar");
    return;
  }
  const payload = {
    kind: "gotelem_templates",
    version: 1,
    exportedAt: new Date().toISOString(),
    patterns: state.customPatterns,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "gotelem_plantilles.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  showToast(`📤 ${state.customPatterns.length} plantilla/es exportades`);
}

async function importTemplatesJson(file) {
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const incoming = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.patterns)
        ? parsed.patterns
        : Array.isArray(parsed?.customPatterns)
          ? parsed.customPatterns
          : parsed?.widgets
            ? [parsed]
            : [];
    if (!incoming.length) throw new Error("El fitxer no conté plantilles vàlides de GoTelem");
    let added = 0;
    for (const raw of incoming) {
      const norm = ensurePatternShape(raw);
      norm.id = `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      norm.isDefault = false;
      state.customPatterns.push(norm);
      added++;
    }
    await persistCustomPatterns(true);
    renderLeftDock();
    showToast(`📥 ${added} plantilla/es importades!`);
  } catch (err) {
    showToast(`Error important plantilles: ${err.message}`);
  }
}

function applyLanguage() {
  $("btnLang").textContent = state.lang.toUpperCase();
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(state.lang, el.dataset.i18n); });
  updateExportModalModeUI();
  renderLeftDock(); renderInspector(); renderWidgetHandles();
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

function bindEvents() {
  $("videoSelect").onchange = (e) => {
    if (state.webMode) activateBrowserClip(e.target.value);
    else loadVideo(e.target.value);
  };

  $("btnPrevVideo").onclick = () => switchRelativeVideo(-1);
  $("btnNextVideo").onclick = () => switchRelativeVideo(1);
  $("btnRemoveVideo").onclick = () => {
    if (state.webMode && state.activeBrowserClipId && state.activeBrowserClipId !== "demo") {
      removeBrowserClip(state.activeBrowserClipId);
    }
  };

  $("btnBrowseVideo").onclick = async () => {
    if (state.webMode) { $("browserFileInput").click(); return; }
    const resp = await fetch("/api/videos/browse", { method: "POST" });
    const data = await resp.json();
    if (!data.cancelled && data.path) {
      populateVideoDropdown(data.videos, data.path);
      updateVideoSwitcherButtons();
      loadVideo(data.path);
      if (data.paths?.length > 1) showToast(`🎞️ ${data.paths.length} vídeos afegits a la llista!`);
    }
  };

  $("browserFileInput").onchange = (e) => {
    if (e.target.files?.length) addBrowserMp4Files(e.target.files);
    e.target.value = "";
  };

  $("templateImportInput").onchange = (e) => {
    const f = e.target.files?.[0];
    if (f) importTemplatesJson(f);
    e.target.value = "";
  };

  $("btnSaveTemplateModal").onclick = saveTemplateFromModal;
  $("tplInputName").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); saveTemplateFromModal(); }
  });

  // Drag & Drop multi-video files straight onto the Stage!
  const stageAreaEl = $("stageArea");
  let dragDepth = 0;
  stageAreaEl.addEventListener("dragenter", (e) => {
    if (!state.webMode || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    stageAreaEl.classList.add("drag-over");
  });
  stageAreaEl.addEventListener("dragover", (e) => {
    if (!state.webMode || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
  });
  stageAreaEl.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) stageAreaEl.classList.remove("drag-over");
  });
  stageAreaEl.addEventListener("drop", (e) => {
    dragDepth = 0;
    stageAreaEl.classList.remove("drag-over");
    if (!state.webMode || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    addBrowserMp4Files(e.dataTransfer.files);
  });

  // Fullscreen Preview + Auto-hiding transport bar + Scrub slider
  $("btnFullscreen").onclick = toggleStageFullscreen;
  const onFsChange = () => {
    const fs = isStageFullscreen();
    $("btnFullscreen").classList.toggle("active", fs);
    $("btnFullscreen").title = fs ? "Sortir de pantalla completa (Esc / F)" : "Previsualització a pantalla completa (F)";
    if (!fs) {
      clearTimeout(fsIdleTimer);
      stageAreaEl.classList.remove("fs-idle-hide");
    } else {
      scheduleFsBarAutoHide();
    }
    layoutStage();
    setTimeout(layoutStage, 80);
  };
  document.addEventListener("fullscreenchange", onFsChange);
  document.addEventListener("webkitfullscreenchange", onFsChange);
  stageAreaEl.addEventListener("mousemove", () => { if (isStageFullscreen()) scheduleFsBarAutoHide(); });
  videoEl.addEventListener("play", () => { updateTimecode(); scheduleFsBarAutoHide(); });
  videoEl.addEventListener("pause", () => { updateTimecode(); scheduleFsBarAutoHide(); });

  $("fsScrubRange").addEventListener("input", (e) => {
    const dur = state.videoMeta?.duration_s || state.telemetry?.duration_s || 0;
    seekTo((Number(e.target.value) / 1000) * dur);
    scheduleFsBarAutoHide();
  });

  const themeSel = $("themeSelect");
  for (const th of Object.values(THEMES)) {
    const opt = document.createElement("option");
    opt.value = th.id; opt.textContent = `🎨 ${th.name}`;
    themeSel.appendChild(opt);
  }
  themeSel.value = state.themeId;
  themeSel.onchange = (e) => { state.themeId = e.target.value; pushHistory(); drawCurrentHud(); renderInspector(); };

  $("safeAreaSelect").onchange = (e) => { state.safeArea = e.target.value; renderSafeAreaGuides(); };
  $("btnUndo").onclick = undo;
  $("btnRedo").onclick = redo;
  $("btnGpsHealth").onclick = openGpsDiffLab;
  if ($("btnVersionHistory")) $("btnVersionHistory").onclick = () => $("versionModal").classList.add("open");

  // Data Export Dropdown (works in BOTH Local Server & GitHub Pages Web Mode!)
  const dd = $("dataExportDropdown");
  $("btnDataExport").onclick = (e) => { e.stopPropagation(); dd.classList.toggle("open"); };
  window.addEventListener("click", () => dd.classList.remove("open"));
  dd.querySelectorAll("[data-export-fmt]").forEach((btn) => {
    btn.onclick = () => {
      if (!state.telemetry) return;
      const fmt = btn.dataset.exportFmt;
      if (state.webMode) {
        const stem = (state.browserVideoName || "gotelem").replace(/\.[^.]+$/, "");
        const { blob, ext } = buildDataExportBlob(state.telemetry, fmt, stem);
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${stem}.${ext}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } else {
        window.location.href = `/api/export-data?${buildFilterQuery()}&format=${fmt}`;
      }
      showToast(`Descarregant telemetria .${fmt.toUpperCase()}...`);
    };
  });

  $("btnLang").onclick = () => { state.lang = state.lang === "ca" ? "en" : "ca"; persistLocalPrefs(true); applyLanguage(); };

  $("btnApplySuggested").onclick = () => {
    if (state.suggestedPresetId && BUILTIN_PRESETS[state.suggestedPresetId]) applyPreset(BUILTIN_PRESETS[state.suggestedPresetId]);
    $("smartBanner").classList.add("hidden"); layoutStage();
  };
  $("btnCloseBanner").onclick = () => { $("smartBanner").classList.add("hidden"); layoutStage(); };

  document.querySelectorAll(".dock-tab").forEach((tab) => {
    tab.onclick = () => {
      state.leftTab = tab.dataset.tab;
      document.querySelectorAll(".dock-tab").forEach((el) => el.classList.toggle("active", el === tab));
      renderLeftDock();
    };
  });

  $("editorChrome").addEventListener("mousedown", (e) => {
    if (e.target === $("editorChrome") || e.target === $("widgetHandlesLayer")) selectWidget(null);
  });
  $("btnDeselectWidget").onclick = () => selectWidget(null);

  $("btnPlayPause").onclick = togglePlayPause;
  $("btnStepBack").onclick = () => { stopDemoPlayback(); videoEl.pause(); seekTo(state.currentTime - getClipFrameStep()); };
  $("btnStepFwd").onclick = () => { stopDemoPlayback(); videoEl.pause(); seekTo(state.currentTime + getClipFrameStep()); };
  $("playbackRate").onchange = (e) => { videoEl.playbackRate = Number(e.target.value); };

  $("btnTrimIn").onclick = () => setSegmentBoundary("in", state.currentTime);
  $("btnTrimOut").onclick = () => setSegmentBoundary("out", state.currentTime);
  if ($("btnTrimNudgeBack")) $("btnTrimNudgeBack").onclick = () => nudgeActiveTrimHandle(-1);
  if ($("btnTrimNudgeFwd")) $("btnTrimNudgeFwd").onclick = () => nudgeActiveTrimHandle(1);
  if ($("btnSplitSegment")) $("btnSplitSegment").onclick = splitSegmentAtPlayhead;
  if ($("btnAddSegment")) $("btnAddSegment").onclick = addNewSegmentAtPlayhead;
  $("btnTrimReset").onclick = resetSegmentsToFull;
  if ($("btnShortcutsHelp")) $("btnShortcutsHelp").onclick = () => $("shortcutsModal").classList.add("open");

  $("btnSnapToggle").onclick = () => { state.snapEnabled = !state.snapEnabled; $("btnSnapToggle").classList.toggle("active", state.snapEnabled); };
  $("btnCleanToggle").onclick = () => { state.cleanPreview = !state.cleanPreview; $("btnCleanToggle").classList.toggle("active", state.cleanPreview); $("editorChrome").classList.toggle("hidden-chrome", state.cleanPreview); };

  const tlWrap = $("timelineWrap");
  let tlDragMode = null; // null | "scrub" | "in" | "out"
  const clientXToTime = (cx) => {
    const r = timelineCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (cx - r.left) / Math.max(1, r.width)));
    return frac * getClipDuration();
  };
  const applyTlDrag = (cx) => {
    const t = clientXToTime(cx);
    if (tlDragMode === "in" || tlDragMode === "out") {
      setSegmentBoundary(tlDragMode, t, true);
      seekTo(tlDragMode === "in" ? getActiveSegment().start : getActiveSegment().end);
    } else if (tlDragMode === "scrub") {
      seekTo(t);
    }
  };
  tlWrap.addEventListener("mousedown", (e) => {
    const ht = hitTestTimelineTrim(timelineCanvas, state, e.clientX);
    if (ht.hit === "in" || ht.hit === "out") {
      state.activeSegmentId = ht.segId;
      state.activeTrimHandle = ht.hit;
      syncTrimFromActiveSegment();
      renderSegmentPills();
      tlDragMode = ht.hit;
      applyTlDrag(e.clientX);
    } else {
      if (ht.hit === "segment" && ht.segId && ht.segId !== state.activeSegmentId) {
        state.activeSegmentId = ht.segId;
        syncTrimFromActiveSegment();
        renderSegmentPills();
      }
      tlDragMode = "scrub";
      applyTlDrag(e.clientX);
    }
  });
  window.addEventListener("mousemove", (e) => { if (tlDragMode) applyTlDrag(e.clientX); });
  window.addEventListener("mouseup", () => { tlDragMode = null; });
  tlWrap.addEventListener("mousemove", (e) => {
    const r = timelineCanvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const frac = Math.max(0, Math.min(1, x / Math.max(1, r.width)));
    const dur = getClipDuration();
    const ht = hitTestTimelineTrim(timelineCanvas, state, e.clientX);
    tlWrap.style.cursor = (ht.hit === "in" || ht.hit === "out") ? "ew-resize" : "crosshair";
    renderTimeline(timelineCanvas, state, x);
    if (state.telemetry) {
      timelineTooltip.textContent = formatHoverTooltip(state.telemetry, frac * dur, state.global.unitSystem);
      timelineTooltip.style.display = "block";
      timelineTooltip.style.left = `${Math.min(r.width - 310, Math.max(6, x + 12))}px`;
    }
  });
  tlWrap.addEventListener("mouseleave", () => { timelineTooltip.style.display = "none"; renderTimeline(timelineCanvas, state, null); });

  $("chkLaneSpeed").onchange = (e) => { state.lanes.speed = e.target.checked; renderTimeline(timelineCanvas, state); };
  $("chkLaneAlt").onchange = (e) => { state.lanes.alt = e.target.checked; renderTimeline(timelineCanvas, state); };
  $("chkLaneG").onchange = (e) => { state.lanes.g = e.target.checked; renderTimeline(timelineCanvas, state); };

  const onLabFilter = debounce(() => reloadTelemetryWithFilters(), 140);
  $("labMinFix").onchange = (e) => { state.filters.min_fix = Number(e.target.value); reloadTelemetryWithFilters(); };
  $("labMaxDop").oninput = (e) => { state.filters.max_dop = Number(e.target.value); $("labValDop").textContent = e.target.value; onLabFilter(); };
  $("labMaxJump").oninput = (e) => { state.filters.max_jump = Number(e.target.value); $("labValJump").textContent = `${e.target.value} m`; onLabFilter(); };
  $("labSmoothGps").oninput = (e) => { state.filters.smooth_gps = Number(e.target.value); $("labValSmooth").textContent = e.target.value; onLabFilter(); };
  $("btnLabReset").onclick = () => { state.filters = { ...DEFAULT_FILTERS }; reloadTelemetryWithFilters(); showToast("Filtres GPS restablerts"); };

  $("btnOpenExport").onclick = () => {
    if ($("expRes") && state.exportPrefs.resolution) $("expRes").value = state.exportPrefs.resolution;
    if ($("expVideoFps") && state.exportPrefs.videoFps) $("expVideoFps").value = state.exportPrefs.videoFps;
    if ($("expFps") && state.exportPrefs.overlayFps) $("expFps").value = state.exportPrefs.overlayFps;
    if ($("expCodec") && state.exportPrefs.codec) $("expCodec").value = state.exportPrefs.codec;
    if ($("expQuality") && state.exportPrefs.quality) $("expQuality").value = state.exportPrefs.quality;
    openExportModal();
  };
  ["expRes", "expAspect", "expMode", "expVideoFps", "expFps", "expCodec", "expQuality"].forEach((id) => {
    if ($(id)) $(id).onchange = () => {
      state.exportPrefs = {
        resolution: $("expRes")?.value || "1080p",
        aspect: $("expAspect")?.value || "original",
        videoFps: $("expVideoFps")?.value || "original",
        overlayFps: $("expFps")?.value || "30",
        codec: $("expCodec")?.value || "h264",
        quality: $("expQuality")?.value || "high",
      };
      persistLocalPrefs(true);
      updateExportSummary();
    };
  });
  $("btnStartExport").onclick = runVideoExport;
  $("btnCancelExport").onclick = () => { state.exportCancelled = true; };
  $("btnOpenExportsFolder").onclick = () => fetch("/api/exports/open-folder", { method: "POST" }).catch(() => {});

  window.addEventListener("beforeunload", () => {
    if (_lastExportBlobUrl) {
      URL.revokeObjectURL(_lastExportBlobUrl);
      _lastExportBlobUrl = null;
    }
    for (const clip of state.browserLibrary) {
      if (clip.url) URL.revokeObjectURL(clip.url);
    }
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => { btn.onclick = () => $(btn.dataset.closeModal).classList.remove("open"); });
  window.addEventListener("resize", debounce(layoutStage, 80));

  window.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    const openModal = document.querySelector(".modal-backdrop.open");
    if (openModal) {
      if (e.key === "Escape") openModal.classList.remove("open");
      return;
    }
    const frameStep = getClipFrameStep();
    if (e.code === "Space") { e.preventDefault(); togglePlayPause(); }
    else if (e.key === "k" || e.key === "K") { stopDemoPlayback(); videoEl.pause(); updateTimecode(); }
    else if (e.key === "l" || e.key === "L") {
      const rates = [0.25, 0.5, 1, 1.5, 2];
      const curRate = Number($("playbackRate").value) || 1;
      const nextRate = rates.find((r) => r > curRate + 0.01) ?? 2;
      $("playbackRate").value = String(nextRate);
      videoEl.playbackRate = nextRate;
      if (state.webMode && !state.browserVideoUrl) {
        if (!state.demoPlaying) togglePlayPause();
      } else {
        videoEl.play().catch(() => {});
      }
    }
    else if (e.key === "j" || e.key === "J") { seekTo(state.currentTime - 2); }
    else if (e.key === "ArrowLeft" && e.altKey) { e.preventDefault(); nudgeActiveTrimHandle(e.shiftKey ? -10 : -1); }
    else if (e.key === "ArrowRight" && e.altKey) { e.preventDefault(); nudgeActiveTrimHandle(e.shiftKey ? 10 : 1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); seekTo(state.currentTime - (e.shiftKey ? 1 : frameStep)); }
    else if (e.key === "ArrowRight") { e.preventDefault(); seekTo(state.currentTime + (e.shiftKey ? 1 : frameStep)); }
    else if (e.key === "Home") { e.preventDefault(); seekTo(getActiveSegment().start); }
    else if (e.key === "End") { e.preventDefault(); seekTo(getActiveSegment().end); }
    else if (e.key === "i" || e.key === "I") { setSegmentBoundary("in", state.currentTime); }
    else if (e.key === "o" || e.key === "O") { setSegmentBoundary("out", state.currentTime); }
    else if ((e.key === "s" || e.key === "S") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); splitSegmentAtPlayhead(); }
    else if ((e.key === "n" || e.key === "N") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); addNewSegmentAtPlayhead(); }
    else if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); resetSegmentsToFull(); }
    else if (e.key === "g" || e.key === "G") { $("btnSnapToggle").click(); }
    else if (e.key === "h" || e.key === "H") { $("btnCleanToggle").click(); }
    else if (e.key === "f" || e.key === "F") { e.preventDefault(); toggleStageFullscreen(); }
    else if (e.key === "[") { switchRelativeVideo(-1); }
    else if (e.key === "]") { switchRelativeVideo(1); }
    else if ((e.key === "e" || e.key === "E") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $("btnOpenExport").click(); }
    else if (e.key === "?") { e.preventDefault(); $("shortcutsModal").classList.toggle("open"); }
    else if (["1", "2", "3", "4"].includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tabs = ["widgets", "lens", "presets", "moments"];
      const tabId = tabs[Number(e.key) - 1];
      document.querySelector(`.dock-tab[data-tab="${tabId}"]`)?.click();
    }
    else if (e.key === "Escape") {
      if (state.selectedWidgetId) selectWidget(null);
    }
    else if (e.key === "Delete" || e.key === "Backspace") { if (state.selectedWidgetId) { e.preventDefault(); deleteSelectedWidget(); } }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") { if (state.selectedWidgetId) { e.preventDefault(); $("btnWDup")?.click(); } }
  });
}

function populateVideoDropdown(videos, selectedPath = null) {
  state.videos = videos;
  const sel = $("videoSelect");
  sel.innerHTML = "";
  if (!videos.length) {
    const opt = document.createElement("option");
    opt.textContent = t(state.lang, "noVideos");
    sel.appendChild(opt);
    return;
  }
  for (const v of videos) {
    const opt = document.createElement("option");
    opt.value = v.path;
    opt.textContent = v.size_mb && v.size_mb !== "0" ? `🎥 ${v.name} (${v.size_mb} MB)` : `🎿 ${v.name}`;
    sel.appendChild(opt);
  }
  if (selectedPath) sel.value = selectedPath;
}

// ---- Boot Studio (Auto-detect Local Python Server vs Static GitHub Pages Web Mode!) ----
async function init() {
  loadLocalPrefs();
  bindEvents();
  setupVideoSyncLoop();
  setTileLoadedCallback(() => drawCurrentHud());

  let serverOk = false;
  try {
    const infoResp = await fetch("/api/info");
    if (infoResp.ok) {
      state.serverInfo = await infoResp.json();
      serverOk = true;
    }
  } catch {
    serverOk = false;
  }

  if (serverOk) {
    state.webMode = false;
    setDirectTileMode(false);
    const [vidResp, patResp] = await Promise.all([fetch("/api/videos"), fetch("/api/patterns")]);
    const vidData = await vidResp.json();
    const patData = await patResp.json();
    state.customPatterns = (patData.patterns || []).map((p, i) => ensurePatternShape(p, i));
    populateVideoDropdown(vidData.videos || []);
    updateVideoSwitcherButtons();
    applyLanguage();
    renderLeftDock();
    renderInspector();
    if (vidData.videos?.length) await loadVideo(vidData.videos[0].path);
    else layoutStage();
  } else {
    // Standalone Web Mode (GitHub Pages)
    state.webMode = true;
    setDirectTileMode(true);
    try {
      const rawPats = JSON.parse(localStorage.getItem("gotelem_patterns") || "[]");
      state.customPatterns = (Array.isArray(rawPats) ? rawPats : []).map((p, i) => ensurePatternShape(p, i));
    } catch {
      state.customPatterns = [];
    }
    applyLanguage();
    loadDemoSession();
  }

  // Optional Zero-Knowledge Google Drive Sync (same proven appDataFolder protocol as Aritmètic!)
  initCloudDrive({
    getCloudSnapshot: buildCloudSnapshot,
    getSyncFingerprint: computeSyncFingerprint,
    isUntouchedDefaultState: isUntouchedDefaultSyncState,
    applyCloudSnapshot,
    resetLocalSyncedData,
    showToast,
  });
}

init();
