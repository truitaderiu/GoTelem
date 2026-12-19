// 5 Pro Broadcast HUD Visual Themes, Built-in Templates ("Patterns"),
// Unit Converters, Telemetry Interpolation, and Shared Canvas2D Drawing Primitives.

export const THEMES = {
  "redbull-alpine": {
    id: "redbull-alpine",
    name: "Red Bull Alpine",
    bg: "rgba(9, 17, 34, 0.78)",
    bgAlt: "rgba(18, 30, 56, 0.65)",
    border: "rgba(255, 255, 255, 0.18)",
    accent: "#FFCC00",
    accent2: "#E10A3A",
    accent3: "#00D4FF",
    text: "#F8FAFF",
    muted: "rgba(218, 228, 245, 0.72)",
    good: "#00E676",
    warn: "#FFB300",
    danger: "#FF2A54",
    fontDisplay: "'Barlow Condensed', 'Segoe UI', sans-serif",
    fontMono: "'JetBrains Mono', 'Consolas', monospace",
    fontUi: "'Space Grotesk', 'Inter', 'Segoe UI', sans-serif",
    radius: 10,
    chamfer: 0,
    reticle: false,
    accentBar: "left",
    glow: 0,
    haloStrength: 0.75,
  },
  "f1-broadcast": {
    id: "f1-broadcast",
    name: "F1 Broadcast",
    bg: "rgba(12, 14, 20, 0.86)",
    bgAlt: "rgba(26, 30, 42, 0.75)",
    border: "rgba(255, 255, 255, 0.20)",
    accent: "#FF1E2D",
    accent2: "#00E5FF",
    accent3: "#FFD600",
    text: "#FFFFFF",
    muted: "rgba(205, 212, 224, 0.72)",
    good: "#00E676",
    warn: "#FFC400",
    danger: "#FF1E2D",
    fontDisplay: "'Barlow Condensed', 'Impact', sans-serif",
    fontMono: "'JetBrains Mono', monospace",
    fontUi: "'Inter', 'Segoe UI', sans-serif",
    radius: 2,
    chamfer: 12,
    reticle: false,
    accentBar: "top",
    glow: 0,
    haloStrength: 0.5,
  },
  "garmin-tactical": {
    id: "garmin-tactical",
    name: "Garmin Tactical",
    bg: "rgba(12, 17, 14, 0.86)",
    bgAlt: "rgba(24, 34, 26, 0.70)",
    border: "rgba(180, 255, 160, 0.22)",
    accent: "#FFB000",
    accent2: "#39FF14",
    accent3: "#00E5A0",
    text: "#ECF5EC",
    muted: "rgba(176, 206, 180, 0.70)",
    good: "#39FF14",
    warn: "#FFB000",
    danger: "#FF4433",
    fontDisplay: "'JetBrains Mono', monospace",
    fontMono: "'JetBrains Mono', monospace",
    fontUi: "'JetBrains Mono', monospace",
    radius: 0,
    chamfer: 0,
    reticle: true,
    accentBar: "none",
    glow: 4,
    haloStrength: 0.45,
  },
  "apple-glass": {
    id: "apple-glass",
    name: "Minimal Glass",
    bg: "rgba(18, 22, 30, 0.56)",
    bgAlt: "rgba(255, 255, 255, 0.10)",
    border: "rgba(255, 255, 255, 0.24)",
    accent: "#0A84FF",
    accent2: "#30D158",
    accent3: "#FF453A",
    text: "#FFFFFF",
    muted: "rgba(235, 238, 245, 0.72)",
    good: "#30D158",
    warn: "#FFD60A",
    danger: "#FF453A",
    fontDisplay: "'Inter', 'Segoe UI', sans-serif",
    fontMono: "'JetBrains Mono', monospace",
    fontUi: "'Inter', 'Segoe UI', sans-serif",
    radius: 16,
    chamfer: 0,
    reticle: false,
    accentBar: "none",
    glow: 0,
    haloStrength: 0.65,
  },
  "cyber-neon": {
    id: "cyber-neon",
    name: "Cyber Neon",
    bg: "rgba(10, 6, 24, 0.84)",
    bgAlt: "rgba(28, 14, 54, 0.68)",
    border: "rgba(0, 240, 255, 0.42)",
    accent: "#00F0FF",
    accent2: "#FF2A85",
    accent3: "#FFE600",
    text: "#F4FBFF",
    muted: "rgba(186, 224, 245, 0.76)",
    good: "#00FFA8",
    warn: "#FFE600",
    danger: "#FF2A85",
    fontDisplay: "'Orbitron', 'Barlow Condensed', sans-serif",
    fontMono: "'JetBrains Mono', monospace",
    fontUi: "'Space Grotesk', sans-serif",
    radius: 6,
    chamfer: 10,
    reticle: false,
    accentBar: "left",
    glow: 10,
    haloStrength: 0.55,
  },
  custom: {
    id: "custom",
    name: "Personalitzat (Custom)",
    bg: "rgba(12, 18, 30, 0.80)",
    bgAlt: "rgba(20, 30, 48, 0.65)",
    border: "rgba(255, 255, 255, 0.22)",
    accent: "#00D2FF",
    accent2: "#FF3B5C",
    accent3: "#FFCC00",
    text: "#FFFFFF",
    muted: "rgba(215, 225, 240, 0.75)",
    good: "#00E676",
    warn: "#FFB300",
    danger: "#FF3B5C",
    fontDisplay: "'Barlow Condensed', 'Inter', sans-serif",
    fontMono: "'JetBrains Mono', monospace",
    fontUi: "'Inter', sans-serif",
    radius: 10,
    chamfer: 0,
    reticle: false,
    accentBar: "left",
    glow: 0,
    haloStrength: 0.6,
  },
};

export function hexToRgba(hex, alpha = 0.82) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return `rgba(12, 18, 30, ${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export const FONT_PACKS = {
  theme: {
    id: "theme",
    name: "Del tema actual",
    display: null,
    ui: null,
    mono: null,
  },
  alpine_pro: {
    id: "alpine_pro",
    name: "Alpine Broadcast (Barlow + Mono)",
    display: "'Barlow Condensed', 'Segoe UI', sans-serif",
    ui: "'Space Grotesk', 'Inter', sans-serif",
    mono: "'JetBrains Mono', monospace",
  },
  modern_clean: {
    id: "modern_clean",
    name: "Modern Minimal (Inter)",
    display: "'Inter', 'Segoe UI', sans-serif",
    ui: "'Inter', 'Segoe UI', sans-serif",
    mono: "'Inter', 'JetBrains Mono', sans-serif",
  },
  tactical_mono: {
    id: "tactical_mono",
    name: "Tàctic / Telemetria (JetBrains Mono)",
    display: "'JetBrains Mono', monospace",
    ui: "'JetBrains Mono', monospace",
    mono: "'JetBrains Mono', monospace",
  },
  motorsport: {
    id: "motorsport",
    name: "Motorsport / F1 (Orbitron + Barlow)",
    display: "'Orbitron', 'Barlow Condensed', sans-serif",
    ui: "'Barlow Condensed', sans-serif",
    mono: "'JetBrains Mono', monospace",
  },
  geometric: {
    id: "geometric",
    name: "Geomètric (Space Grotesk)",
    display: "'Space Grotesk', 'Inter', sans-serif",
    ui: "'Space Grotesk', 'Inter', sans-serif",
    mono: "'Space Grotesk', monospace",
  },
};

export function buildActiveTheme(themeId, customCfg = null, globalOverrides = null) {
  const base = THEMES[themeId] || THEMES["redbull-alpine"];
  let active = base;
  if (themeId === "custom" && customCfg) {
    const corner = customCfg.cornerStyle || "rounded";
    active = {
      ...base,
      bg: hexToRgba(customCfg.bgHex || "#0c121e", 0.82),
      bgAlt: hexToRgba(customCfg.bgHex || "#141e30", 0.65),
      accent: customCfg.accent || "#00D2FF",
      accent2: customCfg.accent2 || "#FF3B5C",
      text: customCfg.text || "#FFFFFF",
      fontDisplay: customCfg.font || "'Barlow Condensed', sans-serif",
      fontUi: customCfg.font || "'Inter', sans-serif",
      radius: corner === "rounded" ? 12 : corner === "chamfer" ? 2 : 0,
      chamfer: corner === "chamfer" ? 12 : 0,
      reticle: corner === "reticle",
      accentBar: customCfg.accentBar || "left",
    };
  }
  if (globalOverrides) {
    const out = { ...active };
    if (globalOverrides.accentOverride) {
      out.accent = globalOverrides.accentOverride;
    }
    const fp = globalOverrides.fontPack && FONT_PACKS[globalOverrides.fontPack];
    if (fp && fp.display) {
      out.fontDisplay = fp.display;
      out.fontUi = fp.ui;
      out.fontMono = fp.mono;
    }
    return out;
  }
  return active;
}

export const UNIT_SYSTEMS = {
  metric: {
    speedFactor: 1.0,
    speedUnit: "KM/H",
    altFactor: 1.0,
    altUnit: "m",
    distUnit: "m",
    distKmUnit: "km",
    vspeedFactor: 1.0,
    vspeedUnit: "m/s",
    tempFn: (c) => `${c.toFixed(0)}°C`,
  },
  imperial: {
    speedFactor: 0.621371,
    speedUnit: "MPH",
    altFactor: 3.28084,
    altUnit: "ft",
    distUnit: "ft",
    distKmUnit: "mi",
    vspeedFactor: 196.85,
    vspeedUnit: "ft/m",
    tempFn: (c) => `${((c * 9) / 5 + 32).toFixed(0)}°F`,
  },
  nautical: {
    speedFactor: 0.539957,
    speedUnit: "KTS",
    altFactor: 1.0,
    altUnit: "m",
    distUnit: "m",
    distKmUnit: "nm",
    vspeedFactor: 1.0,
    vspeedUnit: "m/s",
    tempFn: (c) => `${c.toFixed(0)}°C`,
  },
};

export function formatDistance(meters, unitSystem) {
  if (unitSystem === "imperial") {
    const miles = meters * 0.000621371;
    return miles >= 0.2 ? `${miles.toFixed(2)} mi` : `${Math.round(meters * 3.28084)} ft`;
  }
  if (unitSystem === "nautical") {
    const nm = meters / 1852;
    return nm >= 0.2 ? `${nm.toFixed(2)} nm` : `${Math.round(meters)} m`;
  }
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
}

export function formatTimeMMSS(sec, showMs = false) {
  const s = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  const base = `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  if (!showMs) return base;
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${base}.${String(cs).padStart(2, "0")}`;
}

export function speedColor(norm) {
  const v = Math.max(0, Math.min(1, norm));
  if (v < 0.35) {
    const k = v / 0.35;
    return `rgb(${Math.round(0 + 0 * k)}, ${Math.round(180 + 55 * k)}, ${Math.round(255 - 10 * k)})`;
  }
  if (v < 0.7) {
    const k = (v - 0.35) / 0.35;
    return `rgb(${Math.round(0 + 255 * k)}, ${Math.round(235 - 30 * k)}, ${Math.round(245 - 220 * k)})`;
  }
  const k = (v - 0.7) / 0.3;
  return `rgb(255, ${Math.round(205 - 165 * k)}, ${Math.round(25 + 45 * k)})`;
}

// Deterministic interpolated telemetry lookup at time `tSec`
export function sampleTelemetryAt(telemetry, tSec) {
  const pts = telemetry?.points;
  if (!pts || pts.length === 0) return null;
  if (tSec <= pts[0].t) return { ...pts[0], index: 0 };
  const lastIdx = pts.length - 1;
  if (tSec >= pts[lastIdx].t) return { ...pts[lastIdx], index: lastIdx };

  let lo = 0;
  let hi = lastIdx;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= tSec) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const dt = b.t - a.t;
  const f = dt > 1e-5 ? (tSec - a.t) / dt : 0;

  // Shortest-arc circular heading interpolation
  let dh = b.heading - a.heading;
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;

  return {
    t: tSec,
    utc: a.utc,
    index: lo,
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    alt: a.alt + (b.alt - a.alt) * f,
    speed2d: a.speed2d + (b.speed2d - a.speed2d) * f,
    speed3d: a.speed3d + (b.speed3d - a.speed3d) * f,
    speed_kmh: a.speed_kmh + (b.speed_kmh - a.speed_kmh) * f,
    speed3d_kmh: a.speed3d_kmh + (b.speed3d_kmh - a.speed3d_kmh) * f,
    dist: a.dist + (b.dist - a.dist) * f,
    heading: (a.heading + dh * f + 360) % 360,
    slope: a.slope + (b.slope - a.slope) * f,
    vspeed: a.vspeed + (b.vspeed - a.vspeed) * f,
    dop: a.dop,
    fix: a.fix,
    repaired: a.repaired,
    g_total: a.g_total + (b.g_total - a.g_total) * f,
    g_lat: a.g_lat + (b.g_lat - a.g_lat) * f,
    g_lon: a.g_lon + (b.g_lon - a.g_lon) * f,
    g_vert: a.g_vert + (b.g_vert - a.g_vert) * f,
    roll: a.roll + (b.roll - a.roll) * f,
    pitch: a.pitch + (b.pitch - a.pitch) * f,
    temp_c: a.temp_c + (b.temp_c - a.temp_c) * f,
    iso: a.iso,
    shutter: a.shutter,
    wind: a.wind,
    audio_db: a.audio_db,
  };
}

// High-rate 60Hz Catmull-Rom cubic Hermite lookup for silk-smooth Horizon Lock (zero 10Hz kinks!)
export function sampleHorizonAt(telemetry, tSec) {
  const hz = telemetry?.horizon;
  if (!hz || !hz.t || hz.t.length < 2) {
    const s = sampleTelemetryAt(telemetry, tSec);
    const r = s?.roll || 0;
    return { roll: r, zoomRoll: Math.abs(r) };
  }
  const ts = hz.t;
  const rs = hz.roll;
  const zs = hz.zoom_roll;
  const n = ts.length;
  if (tSec <= ts[0]) return { roll: rs[0], zoomRoll: zs ? zs[0] : Math.abs(rs[0]) };
  if (tSec >= ts[n - 1]) return { roll: rs[n - 1], zoomRoll: zs ? zs[n - 1] : Math.abs(rs[n - 1]) };

  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= tSec) lo = mid;
    else hi = mid;
  }
  const dt = ts[hi] - ts[lo];
  const u = dt > 1e-6 ? Math.max(0, Math.min(1, (tSec - ts[lo]) / dt)) : 0;

  // Catmull-Rom cubic spline (C1 continuous angular velocity -> zero step jitter!)
  const p0 = rs[Math.max(0, lo - 1)];
  const p1 = rs[lo];
  const p2 = rs[hi];
  const p3 = rs[Math.min(n - 1, hi + 1)];
  const u2 = u * u, u3 = u2 * u;
  const roll = 0.5 * (
    (2 * p1) +
    (-p0 + p2) * u +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * u3
  );
  const zoomRoll = zs
    ? Math.max(Math.abs(roll), zs[lo] + (zs[hi] - zs[lo]) * u)
    : Math.abs(roll);
  return { roll, zoomRoll };
}

// O(1) prefix-max & prefix-min/max caches per (telemetry, field) — eliminates O(N) scans per widget per frame!
const _peakPrefixCache = new WeakMap();
const _minMaxPrefixCache = new WeakMap();

export function peakSoFar(telemetry, idx, field) {
  const pts = telemetry?.points;
  if (!pts || !pts.length) return 0;
  let fieldMap = _peakPrefixCache.get(telemetry);
  if (!fieldMap) {
    fieldMap = new Map();
    _peakPrefixCache.set(telemetry, fieldMap);
  }
  let arr = fieldMap.get(field);
  if (!arr || arr.length !== pts.length) {
    arr = new Float32Array(pts.length);
    let m = 0;
    for (let i = 0; i < pts.length; i++) {
      const v = Math.abs(pts[i][field] || 0);
      if (v > m) m = v;
      arr[i] = m;
    }
    fieldMap.set(field, arr);
  }
  const end = Math.min(arr.length - 1, Math.max(0, idx | 0));
  return arr[end];
}

export function minMaxSoFar(telemetry, idx, field) {
  const pts = telemetry?.points;
  if (!pts || !pts.length) return { min: 0, max: 0 };
  let fieldMap = _minMaxPrefixCache.get(telemetry);
  if (!fieldMap) {
    fieldMap = new Map();
    _minMaxPrefixCache.set(telemetry, fieldMap);
  }
  let entry = fieldMap.get(field);
  if (!entry || entry.minArr.length !== pts.length) {
    const minArr = new Float32Array(pts.length);
    const maxArr = new Float32Array(pts.length);
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const v = Number(pts[i][field]) || 0;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      minArr[i] = mn;
      maxArr[i] = mx;
    }
    entry = { minArr, maxArr };
    fieldMap.set(field, entry);
  }
  const end = Math.min(entry.minArr.length - 1, Math.max(0, idx | 0));
  return { min: entry.minArr[end], max: entry.maxArr[end] };
}

// ---- Shared Canvas2D Primitives ----

export function roundedOrChamferPath(ctx, x, y, w, h, radius, chamfer) {
  ctx.beginPath();
  if (chamfer > 0) {
    const c = Math.min(chamfer, w * 0.25, h * 0.25);
    ctx.moveTo(x + c, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h - c);
    ctx.lineTo(x + w - c, y + h);
    ctx.lineTo(x, y + h);
    ctx.lineTo(x, y + c);
    ctx.closePath();
  } else if (radius > 0) {
    const r = Math.min(radius, w / 2, h / 2);
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.rect(x, y, w, h);
  }
}

export function fitFontSize(ctx, text, maxW, idealPx, minPx = 7, weight = "700", family = "sans-serif") {
  let sz = Math.max(minPx, idealPx);
  if (!text || maxW <= 8) return sz;
  ctx.save();
  ctx.font = `${weight} ${sz}px ${family}`;
  const mw = ctx.measureText(String(text)).width;
  ctx.restore();
  const safeMax = maxW * 0.94;
  if (mw > safeMax && mw > 0) {
    sz = Math.max(minPx, sz * (safeMax / mw));
  }
  return sz;
}

function adjustRgbaAlpha(rgbaStr, boost) {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(rgbaStr || "");
  if (!m) return rgbaStr;
  const baseA = m[4] !== undefined ? parseFloat(m[4]) : 1;
  // boost 0..1: at 0 -> ultra-light 8% clear glass; at 0.5 -> theme base alpha; at 1 -> deep 0.96 snow-contrast scrim
  let a;
  if (boost <= 0.5) {
    const k = boost / 0.5;
    a = baseA * (0.08 + 0.92 * k);
  } else {
    const k = (boost - 0.5) / 0.5;
    a = baseA + (0.96 - baseA) * k;
  }
  return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${Math.max(0.05, Math.min(0.96, a)).toFixed(3)})`;
}

export function drawWidgetPlate(ctx, w, h, theme, opts = {}, snowBoost = 0.5) {
  const backdrop = opts.backdrop || "card";
  if (backdrop === "floating") return;

  const sc = Math.min(w, h) / 200;
  const radius = opts.borderRadius !== undefined && opts.borderRadius !== null
    ? Number(opts.borderRadius)
    : theme.radius * Math.max(0.45, Math.min(1.5, sc));
  const chamfer = opts.borderRadius !== undefined && opts.borderRadius !== null
    ? 0
    : theme.chamfer * Math.max(0.45, Math.min(1.5, sc));
  const accent = opts.accent || theme.accent;

  ctx.save();
  if (snowBoost > 0.35) {
    ctx.shadowColor = `rgba(0, 0, 0, ${Math.min(0.85, (snowBoost - 0.3) * 1.1)})`;
    ctx.shadowBlur = Math.max(4, snowBoost * 14);
    ctx.shadowOffsetY = 2;
  }
  roundedOrChamferPath(ctx, 0, 0, w, h, radius, chamfer);
  const baseFill = opts.bgColor ? hexToRgba(opts.bgColor, backdrop === "compact" ? 0.65 : 0.84) : (backdrop === "compact" ? theme.bgAlt : theme.bg);
  ctx.fillStyle = adjustRgbaAlpha(baseFill, snowBoost);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  const bw = opts.borderWidth !== undefined && opts.borderWidth !== null
    ? Number(opts.borderWidth)
    : Math.max(1, (1.1 + snowBoost * 0.9) * Math.max(0.6, sc));
  if (bw > 0.05) {
    ctx.lineWidth = bw;
    ctx.strokeStyle = snowBoost > 0.7 ? "rgba(255,255,255,0.34)" : theme.border;
    ctx.stroke();
  }

  if (theme.accentBar === "left") {
    ctx.save();
    ctx.clip();
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, Math.max(2.5, Math.min(6, 4.5 * sc)), h);
    ctx.restore();
  } else if (theme.accentBar === "top") {
    ctx.save();
    ctx.clip();
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, w, Math.max(2, Math.min(5, 3.5 * sc)));
    ctx.restore();
  }

  if (theme.reticle) {
    const L = Math.max(6, Math.min(14, 11 * sc));
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.3, 2 * sc);
    ctx.beginPath();
    ctx.moveTo(0, L); ctx.lineTo(0, 0); ctx.lineTo(L, 0);
    ctx.moveTo(w - L, 0); ctx.lineTo(w, 0); ctx.lineTo(w, L);
    ctx.moveTo(w, h - L); ctx.lineTo(w, h); ctx.lineTo(w - L, h);
    ctx.moveTo(L, h); ctx.lineTo(0, h); ctx.lineTo(0, h - L);
    ctx.stroke();
  }
  ctx.restore();
}

export function drawHaloText(ctx, text, x, y, {
  color = "#fff",
  font = "700 20px sans-serif",
  align = "left",
  baseline = "alphabetic",
  halo = 0.5,
  glowColor = null,
  glowBlur = 0,
} = {}) {
  ctx.save();
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  if (halo > 0.04) {
    // Smooth dark snow-contrast outline stroke (0% = completely clean/zero halo, 100% = bold alpine halo)
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(0.8, halo * 4.2);
    ctx.strokeStyle = `rgba(0, 0, 0, ${Math.min(0.92, halo * 0.88)})`;
    ctx.strokeText(text, x, y);

    ctx.shadowColor = `rgba(0, 0, 0, ${Math.min(0.92, halo * 0.90)})`;
    ctx.shadowBlur = Math.max(1, halo * 9);
    ctx.shadowOffsetY = Math.max(0.5, halo * 2);
  }
  if (glowColor && glowBlur > 0) {
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = glowBlur;
    ctx.shadowOffsetY = 0;
  }
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

// ---- 5 Handcrafted Pro Studio Presets ----

export const BUILTIN_PRESETS = {
  alpine_ski: {
    id: "alpine_ski",
    name_ca: "Alpine Ski / Snowboard Pro",
    name_en: "Alpine Ski / Snowboard Pro",
    desc_ca: "Velocímetre, mapa topo/satèl·lit, perfil d'altitud, inclinació carving i detector de salts",
    desc_en: "Speedometer, satellite/topo map, elevation profile, carving lean angle & jump airtime",
    theme: "redbull-alpine",
    widgets: [
      { type: "speed_arc", x: 0.02, y: 0.66, w: 0.215, h: 0.265, props: { showPeak: true, style: "segmented" } },
      { type: "gps_minimap", x: 0.765, y: 0.035, w: 0.215, h: 0.265, props: { mapStyle: "satellite", colorBy: "speed", shape: "rounded" } },
      { type: "elevation_profile", x: 0.255, y: 0.77, w: 0.49, h: 0.155, props: { colorByGrade: true } },
      { type: "lean_horizon", x: 0.765, y: 0.66, w: 0.215, h: 0.265, props: { icon: "skier" } },
      { type: "slope_ramp", x: 0.02, y: 0.49, w: 0.165, h: 0.145, props: { skiDifficultyDot: true } },
      { type: "odometer", x: 0.02, y: 0.035, w: 0.25, h: 0.105, props: {} },
      { type: "jump_airtime", x: 0.37, y: 0.035, w: 0.26, h: 0.10, props: { autoHideWhenIdle: false } },
      { type: "moment_callout", x: 0.02, y: 0.17, w: 0.275, h: 0.095, props: {} },
      { type: "camera_meta", x: 0.20, y: 0.942, w: 0.60, h: 0.044, props: { backdrop: "card" } },
    ],
  },
  motorsport: {
    id: "motorsport",
    name_ca: "Motorsport / F1 Broadcast",
    name_en: "Motorsport / F1 Broadcast",
    desc_ca: "Estètica TV Fórmula 1 amb forces G 2D, barres acceleració/fre, mapa de velocitat i ticker inferior",
    desc_en: "Formula 1 TV telemetry with 2D G-ball, throttle/brake bars, speed heatmap track & lower-third",
    theme: "f1-broadcast",
    widgets: [
      { type: "speed_arc", x: 0.03, y: 0.62, w: 0.22, h: 0.27, props: { showPeak: true, style: "segmented" } },
      { type: "gforce_ball", x: 0.76, y: 0.62, w: 0.21, h: 0.27, props: { maxG: 2.0 } },
      { type: "gforce_bars", x: 0.27, y: 0.74, w: 0.22, h: 0.15, props: {} },
      { type: "gps_minimap", x: 0.76, y: 0.04, w: 0.21, h: 0.26, props: { mapStyle: "dark", colorBy: "speed" } },
      { type: "sparkline_hud", x: 0.51, y: 0.74, w: 0.23, h: 0.15, props: { channel1: "speed", channel2: "g" } },
      { type: "time_stopwatch", x: 0.03, y: 0.04, w: 0.22, h: 0.11, props: {} },
      { type: "lower_third", x: 0.03, y: 0.91, w: 0.94, h: 0.07, props: { title: "GOTELEM TELEMETRY", subtitle: "LIVE" } },
      { type: "moment_callout", x: 0.35, y: 0.04, w: 0.30, h: 0.095, props: {} },
    ],
  },
  cycling_mtb: {
    id: "cycling_mtb",
    name_ca: "Ciclisme / MTB Enduro",
    name_en: "Cycling / MTB Enduro",
    desc_ca: "Velocitat digital, pendent %, velocitat vertical, perfil d'altitud i mapa topogràfic",
    desc_en: "Digital speed, grade % ramp, VSI climb rate, elevation profile & topo map",
    theme: "garmin-tactical",
    widgets: [
      { type: "speed_digital", x: 0.03, y: 0.70, w: 0.20, h: 0.24, props: {} },
      { type: "slope_ramp", x: 0.25, y: 0.77, w: 0.16, h: 0.17, props: { skiDifficultyDot: false } },
      { type: "vsi_gauge", x: 0.87, y: 0.36, w: 0.10, h: 0.30, props: {} },
      { type: "elevation_profile", x: 0.43, y: 0.77, w: 0.54, h: 0.17, props: { colorByGrade: true } },
      { type: "gps_minimap", x: 0.76, y: 0.04, w: 0.21, h: 0.28, props: { mapStyle: "topo", colorBy: "speed" } },
      { type: "compass_tape", x: 0.30, y: 0.03, w: 0.40, h: 0.085, props: {} },
      { type: "odometer", x: 0.03, y: 0.04, w: 0.24, h: 0.11, props: {} },
    ],
  },
  minimal_glass: {
    id: "minimal_glass",
    name_ca: "Minimalista Glass",
    name_en: "Minimal Glass",
    desc_ca: "Disseny net i cinematogràfic que deixa protagonisme absolut al vídeo",
    desc_en: "Clean, cinematic frosted glass HUD keeping your footage front and center",
    theme: "apple-glass",
    widgets: [
      { type: "speed_digital", x: 0.035, y: 0.74, w: 0.18, h: 0.21, props: { backdrop: "floating" } },
      { type: "gps_minimap", x: 0.79, y: 0.70, w: 0.175, h: 0.25, props: { mapStyle: "none", colorBy: "speed", backdrop: "floating" } },
      { type: "odometer", x: 0.035, y: 0.04, w: 0.24, h: 0.095, props: { backdrop: "card" } },
      { type: "title_badge", x: 0.73, y: 0.04, w: 0.235, h: 0.105, props: { title: "GOPRO HERO 11", subtitle: "PYRENEES", showLiveCoords: true } },
    ],
  },
  vertical_reels: {
    id: "vertical_reels",
    name_ca: "Social 9:16 (Reels / TikTok)",
    name_en: "Social 9:16 (Reels / TikTok)",
    desc_ca: "Optimitzat per la zona segura 9:16 sense tapar els botons d'Instagram ni TikTok",
    desc_en: "Optimized for 9:16 safe zones clear of TikTok/Reels UI buttons",
    theme: "cyber-neon",
    widgets: [
      { type: "compass_tape", x: 0.28, y: 0.07, w: 0.44, h: 0.065, props: {} },
      { type: "speed_bar", x: 0.27, y: 0.15, w: 0.46, h: 0.09, props: {} },
      { type: "gps_minimap", x: 0.27, y: 0.62, w: 0.20, h: 0.16, props: { mapStyle: "dark", colorBy: "speed" } },
      { type: "lean_horizon", x: 0.49, y: 0.62, w: 0.21, h: 0.16, props: { icon: "skier" } },
      { type: "jump_airtime", x: 0.29, y: 0.26, w: 0.42, h: 0.075, props: { autoHideWhenIdle: false } },
    ],
  },
};
