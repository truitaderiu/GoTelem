// Experimental Ski Piste Detector (OpenStreetMap / OpenSnowMap Downhill Pistes + Viterbi HMM Map-Matching)
// - Free, keyless, works in both Local Server (cached /api/pistes) and Standalone Web Mode (Overpass mirrors)
// - Uses point-to-polyline distance + skier heading alignment + Viterbi transition penalty + minimum dwell-time
//   so crossing an intersecting piste NEVER causes half-second flicker!

const OVERPASS_MIRRORS = [
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

export const PISTE_DIFFICULTY = {
  novice:       { color: "#00c853", label_ca: "VERDA",    label_en: "GREEN",    rank: 1 },
  easy:         { color: "#0091ea", label_ca: "BLAVA",    label_en: "BLUE",     rank: 2 },
  intermediate: { color: "#e53935", label_ca: "VERMELLA", label_en: "RED",      rank: 3 },
  advanced:     { color: "#151922", label_ca: "NEGRA",    label_en: "BLACK",    rank: 4, ring: "#ffffff" },
  expert:       { color: "#151922", label_ca: "NEGRA+",   label_en: "EXPERT",   rank: 5, ring: "#ffca28" },
  freeride:     { color: "#ff9100", label_ca: "FREERIDE", label_en: "FREERIDE", rank: 5 },
  off_piste:    { color: "#ff9100", label_ca: "FORA PISTA", label_en: "OFF-PISTE", rank: 0 },
};

const DIFF_CODE_MAP = {
  n: "novice",
  e: "easy",
  i: "intermediate",
  a: "advanced",
  x: "expert",
  f: "freeride",
};

const _pisteBboxCache = new Map();
let _pyreneesDbPromise = null;

function normalizePisteKey(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function groupOsmWaysToPistes(elements) {
  const groups = new Map();
  for (const el of elements || []) {
    if (el.type !== "way" || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const tags = el.tags || {};
    const rawName = tags.name || tags["piste:name"] || (tags.ref ? `Pista ${tags.ref}` : "");
    if (!rawName) continue;
    const diff = (tags["piste:difficulty"] || "intermediate").toLowerCase();
    const key = normalizePisteKey(rawName);
    if (!key) continue;

    let g = groups.get(key);
    if (!g) {
      g = { key, name: rawName, difficulty: diff, ref: tags.ref || null, polylines: [] };
      groups.set(key, g);
    } else {
      if (rawName.length >= g.name.length && /[^\x00-\x7f]/.test(rawName)) g.name = rawName;
      if (!g.ref && tags.ref) g.ref = tags.ref;
    }
    g.polylines.push(el.geometry.map((pt) => [pt.lat, pt.lon]));
  }
  return [...groups.values()];
}

async function loadPyreneesOfflineDb() {
  if (!_pyreneesDbPromise) {
    const url = new URL("../data/pyrenees_pistes.json?v=312", import.meta.url).href;
    _pyreneesDbPromise = fetch(url)
      .then((r) => {
        if (!r.ok) { _pyreneesDbPromise = null; return null; }
        return r.json();
      })
      .catch(() => { _pyreneesDbPromise = null; return null; });
  }
  return _pyreneesDbPromise;
}

function queryOfflineDbForBounds(db, s, w, n, e) {
  if (!db?.bbox || !Array.isArray(db.pistes)) return null;
  const [bs, bw, bn, be] = db.bbox;
  // Track must overlap the bundled Pyrenees coverage box
  if (n < bs || s > bn || e < bw || w > be) return null;

  const groups = new Map();
  for (const rec of db.pistes) {
    const [rs, rw, rn, re] = rec.b;
    if (rn < s || rs > n || re < w || rw > e) continue;
    const key = normalizePisteKey(rec.n);
    if (!key) continue;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        name: rec.n,
        difficulty: DIFF_CODE_MAP[rec.d] || "intermediate",
        ref: rec.r || null,
        polylines: [],
      };
      groups.set(key, g);
    } else {
      if (rec.n.length >= g.name.length && /[^\x00-\x7f]/.test(rec.n)) g.name = rec.n;
      if (!g.ref && rec.r) g.ref = rec.r;
    }
    g.polylines.push(rec.g);
  }
  return [...groups.values()];
}

export async function fetchSkiPistesForBounds(bounds, isWebMode = false) {
  if (!bounds) return [];
  const pad = 0.006;
  const s = +(bounds.min_lat - pad).toFixed(4);
  const w = +(bounds.min_lon - pad).toFixed(4);
  const n = +(bounds.max_lat + pad).toFixed(4);
  const e = +(bounds.max_lon + pad).toFixed(4);
  const cacheKey = `${s},${w},${n},${e}`;
  if (_pisteBboxCache.has(cacheKey)) return _pisteBboxCache.get(cacheKey);

  // 1. FAST PATH: Bundled Pyrenees Offline Database (Baqueira, Boi Taull, La Molina, Masella, Grandvalira, Aragon...)
  // Zero CORS, zero Overpass timeouts, <40ms instant!
  const pyrDb = await loadPyreneesOfflineDb();
  const offlineHits = queryOfflineDbForBounds(pyrDb, s, w, n, e);
  if (offlineHits && offlineHits.length > 0) {
    _pisteBboxCache.set(cacheKey, offlineHits);
    return offlineHits;
  }

  // 2. Check localStorage cache for worldwide resorts outside the Pyrenees
  try {
    const lsRaw = localStorage.getItem(`gotelem_pistes_${cacheKey}`);
    if (lsRaw) {
      const parsed = JSON.parse(lsRaw);
      if (Array.isArray(parsed) && parsed.length) {
        _pisteBboxCache.set(cacheKey, parsed);
        return parsed;
      }
    }
  } catch {}

  let elements = null;

  // 3. Local Mode disk-cached proxy
  if (!isWebMode) {
    try {
      const resp = await fetch(`/api/pistes?s=${s}&w=${w}&n=${n}&e=${e}`);
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.elements) && data.elements.length) elements = data.elements;
      }
    } catch {}
  }

  // 4. Worldwide live Overpass mirrors (CORS-friendly)
  if (!elements) {
    const query = `[out:json][timeout:14];way["piste:type"="downhill"](${s},${w},${n},${e});out body geom;`;
    const body = "data=" + encodeURIComponent(query);

    const tryMirror = async (url) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
          body,
          signal: ctrl.signal,
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        if (!Array.isArray(data.elements)) throw new Error("Invalid Overpass JSON");
        return data.elements;
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      elements = await Promise.any(OVERPASS_MIRRORS.map(tryMirror));
    } catch {
      elements = [];
    }
  }

  const pistes = groupOsmWaysToPistes(elements);
  // NEVER cache empty failures so user can retry cleanly!
  if (pistes.length) {
    _pisteBboxCache.set(cacheKey, pistes);
    try { localStorage.setItem(`gotelem_pistes_${cacheKey}`, JSON.stringify(pistes)); } catch {}
  }
  return pistes;
}

// Fast local planar projection (meters) + point-to-segment distance & segment bearing
function projectPistesToMeters(pistes, lat0, lon0) {
  const cosLat = Math.cos((lat0 * Math.PI) / 180);
  const ky = 111320;
  const kx = 111320 * cosLat;
  return pistes.map((p) => {
    const segs = [];
    for (const line of p.polylines) {
      for (let i = 1; i < line.length; i++) {
        const x0 = (line[i - 1][1] - lon0) * kx;
        const y0 = (line[i - 1][0] - lat0) * ky;
        const x1 = (line[i][1] - lon0) * kx;
        const y1 = (line[i][0] - lat0) * ky;
        const dx = x1 - x0, dy = y1 - y0;
        const len2 = dx * dx + dy * dy;
        if (len2 < 0.5) continue;
        // Bearing in radians (0 = North/+Y, PI/2 = East/+X)
        const brg = Math.atan2(dx, dy);
        segs.push({ x0, y0, dx, dy, len2, brg });
      }
    }
    return { ...p, segs };
  }).filter((p) => p.segs.length > 0);
}

function minPisteCostAtPoint(piste, px, py, headingRad, hasHeading) {
  let bestDist2 = Infinity;
  let bestBrg = 0;
  for (const s of piste.segs) {
    let t = ((px - s.x0) * s.dx + (py - s.y0) * s.dy) / s.len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const cx = s.x0 + t * s.dx;
    const cy = s.y0 + t * s.dy;
    const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (d2 < bestDist2) {
      bestDist2 = d2;
      bestBrg = s.brg;
    }
  }
  const distM = Math.sqrt(bestDist2);
  // Heading alignment penalty: crossing another piste at 90 deg adds +26m penalty so we stay on our true run!
  let alignPen = 0;
  if (hasHeading && distM < 90) {
    const align = Math.abs(Math.cos(headingRad - bestBrg)); // 1 = parallel, 0 = perpendicular crossing!
    alignPen = (1 - align) * 26;
  }
  return distM + alignPen;
}

/**
 * Viterbi HMM Map-Matcher + Minimum Dwell-Time Smoothing.
 * Returns array of clean non-flickering intervals: [{ tStart, tEnd, name, difficulty, ref, offPiste }]
 */
export function matchTrackToPistes(telemetry, pistes, { minHoldSec = 4.0, offPisteDistM = 68 } = {}) {
  const pts = telemetry?.points || [];
  if (!pts.length || !pistes?.length) return [];

  // Sample track at ~2 Hz (every 0.5s) for fast (<10ms) globally optimal Viterbi DP
  const samples = [];
  let lastT = -999;
  for (const p of pts) {
    if (!p.lat && !p.lon) continue;
    if (p.t - lastT >= 0.48) {
      samples.push(p);
      lastT = p.t;
    }
  }
  if (!samples.length) return [];

  const lat0 = samples[0].lat, lon0 = samples[0].lon;
  const cosLat = Math.cos((lat0 * Math.PI) / 180);
  const ky = 111320, kx = 111320 * cosLat;
  const projPistes = projectPistesToMeters(pistes, lat0, lon0);
  if (!projPistes.length) return [];

  // States: 0..K-1 = pistes, K = off_piste
  const K = projPistes.length;
  const S = K + 1;
  const T = samples.length;
  const switchPenalty = Math.max(30, minHoldSec * 24); // strong hysteresis against brief crossings!

  let prevCost = new Float64Array(S);
  const backptr = new Int16Array(T * S);

  for (let ti = 0; ti < T; ti++) {
    const sp = samples[ti];
    const px = (sp.lon - lon0) * kx;
    const py = (sp.lat - lat0) * ky;
    const hasHeading = (sp.speed_kmh || 0) > 6;
    const hRad = ((sp.heading || 0) * Math.PI) / 180;

    // Emission costs at step ti
    const emit = new Float64Array(S);
    for (let k = 0; k < K; k++) {
      emit[k] = minPisteCostAtPoint(projPistes[k], px, py, hRad, hasHeading);
    }
    emit[K] = offPisteDistM; // off-piste baseline threshold

    if (ti === 0) {
      prevCost = emit;
      continue;
    }

    // Find best previous state in O(S)
    let bestPrevIdx = 0, bestPrevVal = prevCost[0];
    for (let k = 1; k < S; k++) {
      if (prevCost[k] < bestPrevVal) { bestPrevVal = prevCost[k]; bestPrevIdx = k; }
    }

    const curCost = new Float64Array(S);
    const rowOff = ti * S;
    for (let k = 0; k < S; k++) {
      const stayCost = prevCost[k];
      const swCost = bestPrevVal + switchPenalty;
      if (stayCost <= swCost) {
        curCost[k] = stayCost + emit[k];
        backptr[rowOff + k] = k;
      } else {
        curCost[k] = swCost + emit[k];
        backptr[rowOff + k] = bestPrevIdx;
      }
    }
    prevCost = curCost;
  }

  // Backtrack optimal state sequence
  const states = new Int16Array(T);
  let bestLast = 0;
  for (let k = 1; k < S; k++) if (prevCost[k] < prevCost[bestLast]) bestLast = k;
  states[T - 1] = bestLast;
  for (let ti = T - 1; ti > 0; ti--) {
    states[ti - 1] = backptr[ti * S + states[ti]];
  }

  // Build run-length intervals
  const rawRuns = [];
  let runStart = 0;
  for (let ti = 1; ti <= T; ti++) {
    if (ti === T || states[ti] !== states[runStart]) {
      rawRuns.push({
        state: states[runStart],
        tStart: runStart === 0 ? 0 : samples[runStart].t,
        tEnd: ti === T ? (telemetry.duration_s || samples[T - 1].t + 1) : samples[ti].t,
      });
      runStart = ti;
    }
  }

  // Absorb any short micro-segment (< minHoldSec) into its longer neighbor
  let runs = rawRuns;
  let changed = true;
  while (changed && runs.length > 1) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      if (runs[i].tEnd - runs[i].tStart < minHoldSec) {
        const leftDur = i > 0 ? runs[i - 1].tEnd - runs[i - 1].tStart : -1;
        const rightDur = i + 1 < runs.length ? runs[i + 1].tEnd - runs[i + 1].tStart : -1;
        if (leftDur >= rightDur && i > 0) {
          runs[i - 1].tEnd = runs[i].tEnd;
          runs.splice(i, 1);
        } else if (i + 1 < runs.length) {
          runs[i + 1].tStart = runs[i].tStart;
          runs.splice(i, 1);
        }
        changed = true;
        break;
      }
    }
    // Merge adjacent identical states after absorption
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].state === runs[i - 1].state) {
        runs[i - 1].tEnd = runs[i].tEnd;
        runs.splice(i, 1);
        i--;
      }
    }
  }

  return runs.map((r) => {
    if (r.state === K) {
      return { tStart: r.tStart, tEnd: r.tEnd, name: "FORA PISTA", difficulty: "off_piste", ref: null, offPiste: true };
    }
    const p = projPistes[r.state];
    return { tStart: r.tStart, tEnd: r.tEnd, name: p.name, difficulty: p.difficulty, ref: p.ref, offPiste: false };
  });
}

export function getDemoPisteTimeline(durationS = 60) {
  return [
    { tStart: 0, tEnd: durationS * 0.42, name: "Vista Aran - Collbirrós", difficulty: "intermediate", ref: "14", offPiste: false },
    { tStart: durationS * 0.42, tEnd: durationS * 0.78, name: "Gran Diagonal", difficulty: "intermediate", ref: "18", offPiste: false },
    { tStart: durationS * 0.78, tEnd: durationS + 1, name: "Tobogan", difficulty: "novice", ref: "2", offPiste: false },
  ];
}

export function samplePisteAt(timeline, tSec) {
  if (!timeline || !timeline.length) return null;
  for (const r of timeline) {
    if (tSec >= r.tStart && tSec <= r.tEnd) return r;
  }
  return tSec < timeline[0].tStart ? timeline[0] : timeline[timeline.length - 1];
}
