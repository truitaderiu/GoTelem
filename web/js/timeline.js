// Multi-Channel Telemetry Timeline Canvas & Visual GPS Repair Diff Lab

import { UNIT_SYSTEMS, formatTimeMMSS, sampleTelemetryAt } from "./themes.js?v=314";

// Offscreen static waveform layer cache: avoids redrawing thousands of curve points at 60fps
let _tlBgCanvas = null;
let _tlBgKey = "";

export function renderTimeline(canvas, state, hoverX = null) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(rect.width * dpr);
  const H = Math.round(rect.height * dpr);
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }

  const telemetry = state.telemetry;
  const dur = state.videoMeta?.duration_s || telemetry?.duration_s || 1;
  const w = rect.width;
  const h = rect.height;
  const rulerH = 22;

  const segSig = (state.segments || []).map((s) => `${s.id}:${s.start.toFixed(3)}-${s.end.toFixed(3)}`).join("|");
  const cacheKey = `${W}x${H}_${dpr}_${dur.toFixed(3)}_${telemetry?.points?.length || 0}_${telemetry?.diagnostics?.repaired_points || 0}_${state.lanes.speed ? 1 : 0}${state.lanes.alt ? 1 : 0}${state.lanes.g ? 1 : 0}_${(state.trimStart || 0).toFixed(3)}_${(state.trimEnd || dur).toFixed(3)}_${segSig}_${state.activeSegmentId || ""}_${state.activeTrimHandle || ""}`;
  const needRebuild = !_tlBgCanvas || _tlBgCanvas.width !== W || _tlBgCanvas.height !== H || _tlBgKey !== cacheKey || _tlBgCanvas._telRef !== telemetry;

  if (needRebuild) {
    if (!_tlBgCanvas) _tlBgCanvas = document.createElement("canvas");
    _tlBgCanvas.width = W;
    _tlBgCanvas.height = H;
    _tlBgCanvas._telRef = telemetry;
    _tlBgKey = cacheKey;

    const bctx = _tlBgCanvas.getContext("2d");
    bctx.save();
    bctx.scale(dpr, dpr);
    drawTimelineStaticLayer(bctx, w, h, state, telemetry, dur, rulerH);
    bctx.restore();
  }

  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(_tlBgCanvas, 0, 0);
  ctx.scale(dpr, dpr);

  // 8. Hover Crosshair (dynamic)
  if (hoverX !== null && hoverX >= 0 && hoverX <= w) {
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(hoverX, rulerH); ctx.lineTo(hoverX, h); ctx.stroke();
    ctx.setLineDash([]);
  }

  // 9. Live Playhead (dynamic)
  const playX = Math.max(0, Math.min(w, ((state.currentTime || 0) / dur) * w));
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(playX, 0); ctx.lineTo(playX, h); ctx.stroke();

  ctx.fillStyle = "#00d2ff";
  ctx.beginPath();
  ctx.moveTo(playX - 6, 0);
  ctx.lineTo(playX + 6, 0);
  ctx.lineTo(playX, 9);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

function drawTimelineStaticLayer(ctx, w, h, state, telemetry, dur, rulerH) {
  ctx.fillStyle = "#0b0e15";
  ctx.fillRect(0, 0, w, h);

  const pts = telemetry?.points || [];
  const dopH = 12;
  const graphTop = rulerH + 4;
  const graphBot = h - dopH - 6;
  const graphH = Math.max(20, graphBot - graphTop);

  // 1. Time Ruler Ticks
  ctx.fillStyle = "#111622";
  ctx.fillRect(0, 0, w, rulerH);
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.beginPath(); ctx.moveTo(0, rulerH); ctx.lineTo(w, rulerH); ctx.stroke();

  const tickStep = dur > 180 ? 30 : dur > 90 ? 15 : dur > 30 ? 10 : 5;
  ctx.font = "600 10px 'JetBrains Mono', monospace";
  ctx.fillStyle = "#7e8ba4";
  ctx.textBaseline = "middle";
  for (let s = 0; s <= dur; s += tickStep) {
    const x = (s / dur) * w;
    ctx.strokeStyle = "rgba(255,255,255,0.14)";
    ctx.beginPath(); ctx.moveTo(x, rulerH - 6); ctx.lineTo(x, rulerH); ctx.stroke();
    if (x < w - 38) {
      ctx.fillText(formatTimeMMSS(s), x + 4, rulerH * 0.5);
    }
  }

  if (pts.length > 1) {
    const step = Math.max(1, Math.floor(pts.length / Math.min(w, 600)));

    // 2. Altitude Lane
    if (state.lanes.alt) {
      const minA = telemetry.stats?.min_alt_m ?? 0;
      const spanA = Math.max(5, (telemetry.stats?.max_alt_m ?? 100) - minA);
      ctx.beginPath();
      ctx.moveTo(0, graphBot);
      for (let i = 0; i < pts.length; i += step) {
        const x = (pts[i].t / dur) * w;
        const y = graphBot - ((pts[i].alt - minA) / spanA) * (graphH * 0.85);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, graphBot);
      ctx.closePath();
      ctx.fillStyle = "rgba(0, 230, 118, 0.11)";
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < pts.length; i += step) {
        const x = (pts[i].t / dur) * w;
        const y = graphBot - ((pts[i].alt - minA) / spanA) * (graphH * 0.85);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "rgba(0, 230, 118, 0.55)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    // 3. Speed Lane
    if (state.lanes.speed) {
      const maxS = Math.max(10, telemetry.stats?.max_speed_kmh || 60);
      ctx.beginPath();
      ctx.moveTo(0, graphBot);
      for (let i = 0; i < pts.length; i += step) {
        const x = (pts[i].t / dur) * w;
        const y = graphBot - (pts[i].speed_kmh / maxS) * (graphH * 0.92);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, graphBot);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, graphTop, 0, graphBot);
      grad.addColorStop(0, "rgba(0, 210, 255, 0.28)");
      grad.addColorStop(1, "rgba(0, 210, 255, 0.02)");
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < pts.length; i += step) {
        const x = (pts[i].t / dur) * w;
        const y = graphBot - (pts[i].speed_kmh / maxS) * (graphH * 0.92);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "#00d2ff";
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // 4. G-Force Lane
    if (state.lanes.g) {
      const maxG = Math.max(2.5, telemetry.stats?.max_g || 3);
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += step) {
        const x = (pts[i].t / dur) * w;
        const y = graphBot - Math.min(1, pts[i].g_total / maxG) * (graphH * 0.72);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "rgba(255, 77, 109, 0.75)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    // 5. GPS DOP Health Heatmap Ribbon
    const stripY = h - dopH - 2;
    for (let i = 0; i < pts.length; i += step) {
      const p = pts[i];
      const x0 = (p.t / dur) * w;
      const nextT = pts[Math.min(pts.length - 1, i + step)].t;
      const bw = Math.max(2, ((nextT - p.t) / dur) * w + 0.8);
      if (p.repaired) ctx.fillStyle = "#b53cff";
      else if (p.fix < 3 || p.dop > 8) ctx.fillStyle = "#ff3b5c";
      else if (p.dop > 4.5) ctx.fillStyle = "#ffb300";
      else ctx.fillStyle = "#00e676";
      ctx.fillRect(x0, stripY, bw, dopH - 2);
    }

    // 6. Auto-Detected Peak Moment Pins
    const pinColors = {
      top_speed: "#00d2ff",
      max_g: "#ff3b5c",
      steepest_slope: "#ffb300",
      max_lean: "#ffd600",
      biggest_jump: "#ffcc00",
    };
    const events = telemetry.highlights?.events || [];
    for (const ev of events) {
      const x = (ev.t / dur) * w;
      ctx.fillStyle = pinColors[ev.type] || "#fff";
      ctx.beginPath();
      ctx.arc(x, rulerH - 5, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#080a0f";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  // 7. Multi-Segment Trim Ranges + Draggable In/Out Bracket Handles + Dimmed Excluded Gaps
  const rawSegs = Array.isArray(state.segments) && state.segments.length
    ? state.segments
    : [{ id: "seg_0", start: state.trimStart || 0, end: state.trimEnd || dur }];
  const segs = [...rawSegs].sort((a, b) => a.start - b.start);

  // Darken every gap OUTSIDE the kept segments
  ctx.fillStyle = "rgba(0, 0, 0, 0.62)";
  let curT = 0;
  for (const s of segs) {
    if (s.start > curT + 0.01) {
      const gx0 = (curT / dur) * w;
      const gx1 = (s.start / dur) * w;
      ctx.fillRect(gx0, rulerH, Math.max(0, gx1 - gx0), h - rulerH);
    }
    curT = Math.max(curT, s.end);
  }
  if (curT < dur - 0.01) {
    const gx0 = (curT / dur) * w;
    ctx.fillRect(gx0, rulerH, Math.max(0, w - gx0), h - rulerH);
  }

  // Draw each kept segment bar + bracket handles
  segs.forEach((seg, idx) => {
    const isAct = seg.id === state.activeSegmentId || (segs.length === 1);
    const x0 = Math.max(0, Math.min(w, (seg.start / dur) * w));
    const x1 = Math.max(x0 + 2, Math.min(w, (seg.end / dur) * w));
    const sw = x1 - x0;
    const isFullSingle = segs.length === 1 && seg.start <= 0.04 && seg.end >= dur - 0.04;

    // Top highlight rail
    if (!isFullSingle || segs.length > 1) {
      ctx.fillStyle = isAct ? "rgba(0, 210, 255, 0.10)" : "rgba(0, 230, 118, 0.06)";
      ctx.fillRect(x0, rulerH, sw, h - rulerH);
      ctx.fillStyle = isAct ? "#00d2ff" : "rgba(0, 230, 118, 0.72)";
      ctx.fillRect(x0, rulerH, sw, 3);
      ctx.fillRect(x0, h - 3, sw, 3);
    }

    // Segment badge number when multiple segments exist
    if (segs.length > 1 && sw > 26) {
      const lbl = `#${idx + 1}`;
      ctx.fillStyle = isAct ? "#00d2ff" : "#00e676";
      ctx.fillRect(x0 + 6, rulerH + 5, 22, 13);
      ctx.fillStyle = "#04101d";
      ctx.font = "800 9.5px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(lbl, x0 + 17, rulerH + 11.5);
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
    }

    // Left (In) & Right (Out) vertical cut lines + grab handles
    const inFocused = isAct && state.activeTrimHandle === "in";
    const outFocused = isAct && state.activeTrimHandle === "out";
    const handleH = Math.min(34, (h - rulerH) * 0.42);
    const handleY = rulerH + (h - rulerH - handleH) * 0.5;

    if (!isFullSingle || inFocused) {
      ctx.strokeStyle = inFocused ? "#ffffff" : (isAct ? "#ffcc00" : "rgba(255, 204, 0, 0.65)");
      ctx.lineWidth = inFocused ? 2.5 : 2;
      ctx.beginPath(); ctx.moveTo(x0, rulerH); ctx.lineTo(x0, h); ctx.stroke();
      ctx.fillStyle = inFocused ? "#ffffff" : (isAct ? "#ffcc00" : "rgba(255, 204, 0, 0.78)");
      ctx.fillRect(x0, handleY, 7, handleH);
    }
    if (!isFullSingle || outFocused) {
      ctx.strokeStyle = outFocused ? "#ffffff" : (isAct ? "#ffcc00" : "rgba(255, 204, 0, 0.65)");
      ctx.lineWidth = outFocused ? 2.5 : 2;
      ctx.beginPath(); ctx.moveTo(x1, rulerH); ctx.lineTo(x1, h); ctx.stroke();
      ctx.fillStyle = outFocused ? "#ffffff" : (isAct ? "#ffcc00" : "rgba(255, 204, 0, 0.78)");
      ctx.fillRect(x1 - 7, handleY, 7, handleH);
    }
  });
}

export function hitTestTimelineTrim(canvas, state, clientX) {
  const rect = canvas.getBoundingClientRect();
  const dur = state.videoMeta?.duration_s || state.telemetry?.duration_s || 1;
  const w = Math.max(1, rect.width);
  const x = clientX - rect.left;
  const segs = Array.isArray(state.segments) && state.segments.length
    ? state.segments
    : [{ id: "seg_0", start: state.trimStart || 0, end: state.trimEnd || dur }];

  // Prioritize active segment handles first (11px hit radius); pick closer handle on narrow segments
  const ordered = [...segs].sort((a, b) => (b.id === state.activeSegmentId ? 1 : 0) - (a.id === state.activeSegmentId ? 1 : 0));
  for (const s of ordered) {
    const x0 = (s.start / dur) * w;
    const x1 = (s.end / dur) * w;
    const d0 = Math.abs(x - x0);
    const d1 = Math.abs(x - x1);
    if (d0 <= 11 && d1 <= 11) return { hit: d0 <= d1 ? "in" : "out", segId: s.id };
    if (d0 <= 11) return { hit: "in", segId: s.id };
    if (d1 <= 11) return { hit: "out", segId: s.id };
  }
  const t = Math.max(0, Math.min(dur, (x / w) * dur));
  const inside = segs.find((s) => t >= s.start && t <= s.end);
  if (inside) return { hit: "segment", segId: inside.id, t };
  return { hit: "scrub", segId: null, t };
}

export function formatHoverTooltip(telemetry, tSec, unitSystem) {
  const smp = sampleTelemetryAt(telemetry, tSec);
  if (!smp) return "";
  const u = UNIT_SYSTEMS[unitSystem || "metric"] || UNIT_SYSTEMS.metric;
  const rep = smp.repaired ? " · [REPARAT]" : "";
  return `${formatTimeMMSS(tSec, true)} | ${(smp.speed_kmh * u.speedFactor).toFixed(1)} ${u.speedUnit} | ${Math.round(smp.alt * u.altFactor)}${u.altUnit} | ${smp.g_total.toFixed(2)}G | DOP ${smp.dop.toFixed(1)}${rep}`;
}

// ---- GPS Repair Lab: Raw vs Repaired Visual Diff Canvases ----

function arrMinMax(arr) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  return [mn, mx];
}

export function renderGpsDiffLab(mapCanvas, altCanvas, telemetry) {
  if (!telemetry) return;
  const raw = telemetry.raw_track || [];
  const clean = telemetry.points || [];
  if (!raw.length || !clean.length) return;

  // 1. Track Diff Canvas
  {
    const rect = mapCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    mapCanvas.width = Math.max(300, Math.round(rect.width * dpr));
    mapCanvas.height = Math.max(240, Math.round(rect.height * dpr));
    const ctx = mapCanvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const w = mapCanvas.width / dpr;
    const h = mapCanvas.height / dpr;

    ctx.fillStyle = "#070a10";
    ctx.fillRect(0, 0, w, h);

    // Compute bounds encompassing both raw (within reasonable cluster) and clean (loop-safe for 60k+ points)
    const lats = [...clean.map((p) => p.lat), ...raw.filter((p) => p.lat !== 0).map((p) => p.lat)];
    const lons = [...clean.map((p) => p.lon), ...raw.filter((p) => p.lon !== 0).map((p) => p.lon)];
    if (!lats.length || !lons.length) return;
    const [minLat, maxLat] = arrMinMax(lats);
    const [minLon, maxLon] = arrMinMax(lons);
    const cosLat = Math.cos(((minLat + maxLat) * 0.5 * Math.PI) / 180);
    const spanLon = Math.max(0.0004, (maxLon - minLon) * cosLat);
    const spanLat = Math.max(0.0004, maxLat - minLat);
    const pad = 34;
    const k = Math.min((w - pad * 2) / spanLon, (h - pad * 2) / spanLat);
    const midLon = (minLon + maxLon) * 0.5;
    const midLat = (minLat + maxLat) * 0.5;
    const proj = (lat, lon) => ({
      x: w / 2 + (lon - midLon) * cosLat * k,
      y: h / 2 - (lat - midLat) * k,
    });

    // Subtle grid
    ctx.strokeStyle = "rgba(255,255,255,0.05)";
    for (let i = 1; i < 6; i++) {
      ctx.beginPath(); ctx.moveTo((w * i) / 6, 0); ctx.lineTo((w * i) / 6, h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, (h * i) / 6); ctx.lineTo(w, (h * i) / 6); ctx.stroke();
    }

    // Raw GPS track (dashed coral red)
    ctx.beginPath();
    raw.forEach((p, i) => {
      const pt = proj(p.lat, p.lon);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.strokeStyle = "rgba(255, 77, 109, 0.72)";
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Rejected outlier dots
    ctx.fillStyle = "#ff3b5c";
    for (const p of raw) {
      if (!p.ok) {
        const pt = proj(p.lat, p.lon);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Repaired Clean Track (solid glowing emerald green)
    ctx.beginPath();
    clean.forEach((p, i) => {
      const pt = proj(p.lat, p.lon);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.strokeStyle = "#00e676";
    ctx.lineWidth = 2.6;
    ctx.stroke();
  }

  // 2. Altitude Diff Canvas
  {
    const rect = altCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    altCanvas.width = Math.max(300, Math.round(rect.width * dpr));
    altCanvas.height = Math.max(240, Math.round(rect.height * dpr));
    const ctx = altCanvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const w = altCanvas.width / dpr;
    const h = altCanvas.height / dpr;

    ctx.fillStyle = "#070a10";
    ctx.fillRect(0, 0, w, h);

    const dur = telemetry.duration_s || 1;
    const allAlts = [...raw.map((p) => p.alt), ...clean.map((p) => p.alt)];
    if (!allAlts.length) return;
    const [minA, maxA] = arrMinMax(allAlts);
    const span = Math.max(10, maxA - minA);
    const padL = 44, padR = 14, padT = 36, padB = 20;
    const gw = w - padL - padR;
    const gh = h - padT - padB;

    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.fillStyle = "#7e8ba4";
    ctx.fillText(`${Math.round(maxA)}m`, 4, padT + 6);
    ctx.fillText(`${Math.round(minA)}m`, 4, padT + gh);

    // Raw altitude (jagged red)
    ctx.beginPath();
    raw.forEach((p, i) => {
      const x = padL + (p.t / dur) * gw;
      const y = padT + gh - ((p.alt - minA) / span) * gh;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "rgba(255, 77, 109, 0.72)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Repaired altitude (smooth cyan)
    ctx.beginPath();
    clean.forEach((p, i) => {
      const x = padL + (p.t / dur) * gw;
      const y = padT + gh - ((p.alt - minA) / span) * gh;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "#00d2ff";
    ctx.lineWidth = 2.4;
    ctx.stroke();
  }
}
