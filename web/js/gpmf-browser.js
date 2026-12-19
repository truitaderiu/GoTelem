// Pure-Browser Zero-RAM GoPro MP4/GPMF Parser, Telemetry Processor, Data Exporter & Demo Generator
// Powers standalone GitHub Pages Web Mode without requiring a Python backend!

const EARTH_R = 6371000;
function haversineM(lat1, lon1, lat2, lon2) {
  const r1 = (lat1 * Math.PI) / 180, r2 = (lat2 * Math.PI) / 180;
  const dlat = ((lat2 - lat1) * Math.PI) / 180;
  const dlon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dlat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dlon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const r1 = (lat1 * Math.PI) / 180, r2 = (lat2 * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(r2);
  const x = Math.cos(r1) * Math.sin(r2) - Math.sin(r1) * Math.cos(r2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function arrMin(arr) {
  let mn = Infinity;
  for (let i = 0; i < arr.length; i++) if (arr[i] < mn) mn = arr[i];
  return mn;
}

function arrMax(arr) {
  let mx = -Infinity;
  for (let i = 0; i < arr.length; i++) if (arr[i] > mx) mx = arr[i];
  return mx;
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function movingAvg(arr, win) {
  const n = arr.length;
  if (win <= 1 || n < 3) return arr.slice();
  const half = win >> 1;
  const pref = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pref[i + 1] = pref[i] + arr[i];
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half), hi = Math.min(n, i + half + 1);
    out[i] = (pref[hi] - pref[lo]) / (hi - lo);
  }
  return out;
}

// ---- Zero-RAM File.slice() MP4 Box Walker for `gpmd` track ----
async function readSlice(file, start, end) {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

function ascii4(dv, off) {
  return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
}

async function iterTopBoxes(file, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    const hdr = await readSlice(file, pos, Math.min(end, pos + 16));
    let sz = hdr.getUint32(0);
    const type = ascii4(hdr, 4);
    let hdrLen = 8;
    if (sz === 1 && hdr.byteLength >= 16) {
      sz = Number(hdr.getBigUint64(8));
      hdrLen = 16;
    } else if (sz === 0) {
      sz = end - pos;
    }
    if (sz < hdrLen || pos + sz > end) break;
    boxes.push({ type, dstart: pos + hdrLen, end: pos + sz });
    pos += sz;
  }
  return boxes;
}

function walkMemBoxes(dv, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let sz = dv.getUint32(pos);
    const type = ascii4(dv, pos + 4);
    let hdrLen = 8;
    if (sz === 1 && pos + 16 <= end) {
      sz = Number(dv.getBigUint64(pos + 8));
      hdrLen = 16;
    } else if (sz === 0) {
      sz = end - pos;
    }
    if (sz < hdrLen || pos + sz > end) break;
    out.push({ type, dstart: pos + hdrLen, end: pos + sz });
    pos += sz;
  }
  return out;
}

export async function extractGpmfFromBrowserFile(file) {
  const topBoxes = await iterTopBoxes(file, 0, file.size);
  const moov = topBoxes.find((b) => b.type === "moov");
  if (!moov) throw new Error("No s'ha trobat l'àtom 'moov' a l'MP4");

  const moovDv = await readSlice(file, moov.dstart, moov.end);
  let gpmdTrack = null;

  for (const b of walkMemBoxes(moovDv, 0, moovDv.byteLength)) {
    if (b.type !== "trak") continue;
    const info = { timescale: 1000, fourcc: "", stts: [], stsz: [], stsc: [], offsets: [] };
    for (const tb of walkMemBoxes(moovDv, b.dstart, b.end)) {
      if (tb.type !== "mdia") continue;
      for (const mb of walkMemBoxes(moovDv, tb.dstart, tb.end)) {
        if (mb.type === "mdhd") {
          const ver = moovDv.getUint8(mb.dstart);
          info.timescale = ver === 1 ? moovDv.getUint32(mb.dstart + 20) : moovDv.getUint32(mb.dstart + 12);
        } else if (mb.type === "minf") {
          for (const mib of walkMemBoxes(moovDv, mb.dstart, mb.end)) {
            if (mib.type !== "stbl") continue;
            for (const sb of walkMemBoxes(moovDv, mib.dstart, mib.end)) {
              if (sb.type === "stsd" && sb.end - sb.dstart >= 16) {
                info.fourcc = ascii4(moovDv, sb.dstart + 12);
              } else if (sb.type === "stts") {
                const cnt = moovDv.getUint32(sb.dstart + 4);
                for (let i = 0; i < cnt; i++) {
                  info.stts.push([moovDv.getUint32(sb.dstart + 8 + i * 8), moovDv.getUint32(sb.dstart + 12 + i * 8)]);
                }
              } else if (sb.type === "stsz") {
                const fixed = moovDv.getUint32(sb.dstart + 4);
                const cnt = moovDv.getUint32(sb.dstart + 8);
                if (fixed !== 0) info.stsz = Array(cnt).fill(fixed);
                else {
                  for (let i = 0; i < cnt; i++) info.stsz.push(moovDv.getUint32(sb.dstart + 12 + i * 4));
                }
              } else if (sb.type === "stsc") {
                const cnt = moovDv.getUint32(sb.dstart + 4);
                for (let i = 0; i < cnt; i++) {
                  info.stsc.push([moovDv.getUint32(sb.dstart + 8 + i * 12), moovDv.getUint32(sb.dstart + 12 + i * 12)]);
                }
              } else if (sb.type === "stco") {
                const cnt = moovDv.getUint32(sb.dstart + 4);
                for (let i = 0; i < cnt; i++) info.offsets.push(moovDv.getUint32(sb.dstart + 8 + i * 4));
              } else if (sb.type === "co64") {
                const cnt = moovDv.getUint32(sb.dstart + 4);
                for (let i = 0; i < cnt; i++) info.offsets.push(Number(moovDv.getBigUint64(sb.dstart + 8 + i * 8)));
              }
            }
          }
        }
      }
    }
    if (info.fourcc === "gpmd") { gpmdTrack = info; break; }
  }
  if (!gpmdTrack) throw new Error("Aquest MP4 no conté pista de telemetria GoPro (gpmd)");

  const sampleTimes = [];
  const ts = gpmdTrack.timescale || 1000;
  let ticks = 0;
  for (const [sc, sd] of gpmdTrack.stts) {
    for (let i = 0; i < sc; i++) {
      sampleTimes.push([ticks / ts, sd / ts]);
      ticks += sd;
    }
  }

  const samples = [];
  let sIdx = 0;
  for (let c = 0; c < gpmdTrack.offsets.length; c++) {
    let spc = 1;
    for (const [fc, cnt] of gpmdTrack.stsc) {
      if (fc <= c + 1) spc = cnt; else break;
    }
    let bpos = gpmdTrack.offsets[c];
    for (let k = 0; k < spc && sIdx < gpmdTrack.stsz.length; k++) {
      const sz = gpmdTrack.stsz[sIdx];
      const dv = await readSlice(file, bpos, bpos + sz);
      const [start_s, dur_s] = sampleTimes[sIdx] || [sIdx, 1];
      samples.push({ start_s, dur_s, dv });
      bpos += sz;
      sIdx++;
    }
  }
  return decodeGpmfSamplesJs(samples);
}

function walkKlv(dv, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    const key = ascii4(dv, off);
    const typ = String.fromCharCode(dv.getUint8(off + 4));
    const sz = dv.getUint8(off + 5);
    const rep = dv.getUint16(off + 6);
    const plen = sz * rep;
    const pad = (plen + 3) & ~3;
    if (off + 8 + plen > end) break;
    out.push({ key, typ, sz, rep, pstart: off + 8, pend: off + 8 + plen });
    off += 8 + pad;
  }
  return out;
}

function readStr(dv, s, e) {
  let out = "";
  for (let i = s; i < e; i++) {
    const c = dv.getUint8(i);
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

function readNumArray(dv, typ, s, e) {
  const out = [];
  const step = typ === "b" || typ === "B" ? 1 : typ === "s" || typ === "S" ? 2 : typ === "d" ? 8 : 4;
  for (let o = s; o + step <= e; o += step) {
    if (typ === "l") out.push(dv.getInt32(o));
    else if (typ === "L") out.push(dv.getUint32(o));
    else if (typ === "s") out.push(dv.getInt16(o));
    else if (typ === "S") out.push(dv.getUint16(o));
    else if (typ === "f") out.push(dv.getFloat32(o));
    else if (typ === "d") out.push(dv.getFloat64(o));
    else if (typ === "B") out.push(dv.getUint8(o));
    else if (typ === "b") out.push(dv.getInt8(o));
  }
  return out;
}

function decodeGpmfSamplesJs(samples) {
  let camera_model = "GoPro";
  const streams_found = new Set();
  const gps9 = [], gps5 = [], accl = [], grav = [], temp = [], iso = [], shutter = [], scene = [];

  for (const smp of samples) {
    const dv = smp.dv, t0 = smp.start_s, dur = smp.dur_s || 1;
    for (const dev of walkKlv(dv, 0, dv.byteLength)) {
      if (dev.key !== "DEVC") continue;
      for (const item of walkKlv(dv, dev.pstart, dev.pend)) {
        if (item.key === "DVNM") camera_model = readStr(dv, item.pstart, item.pend) || camera_model;
        if (item.key !== "STRM") continue;

        let scal = null, orin = "", typeStr = "", gpsf = 3, gpsp = 0, gpsu = null;
        for (const k of walkKlv(dv, item.pstart, item.pend)) {
          if (k.key === "SCAL") scal = readNumArray(dv, k.typ, k.pstart, k.pend);
          else if (k.key === "ORIN") orin = readStr(dv, k.pstart, k.pend);
          else if (k.key === "TYPE") typeStr = readStr(dv, k.pstart, k.pend);
          else if (k.key === "GPSF") gpsf = readNumArray(dv, k.typ, k.pstart, k.pend)[0] ?? 3;
          else if (k.key === "GPSP") gpsp = (readNumArray(dv, k.typ, k.pstart, k.pend)[0] ?? 0) / 100;
          else if (k.key === "GPSU") {
            const s = readStr(dv, k.pstart, k.pend);
            if (s.length >= 12) {
              const dt = new Date(Date.UTC(2000 + +s.slice(0, 2), +s.slice(2, 4) - 1, +s.slice(4, 6), +s.slice(6, 8), +s.slice(8, 10), parseFloat(s.slice(10))));
              if (!isNaN(dt.getTime())) gpsu = dt;
            }
          } else if (k.key === "TMPC") {
            const v = readNumArray(dv, k.typ, k.pstart, k.pend)[0];
            if (v !== undefined) { streams_found.add("TMPC"); temp.push({ t: t0 + dur * 0.5, c: v }); }
          } else if (k.key === "ISOE") {
            const vals = readNumArray(dv, k.typ, k.pstart, k.pend);
            if (vals.length) { streams_found.add("ISOE"); iso.push({ t: t0 + dur * 0.5, iso: vals[0] }); }
          } else if (k.key === "SHUT") {
            const vals = readNumArray(dv, k.typ, k.pstart, k.pend);
            if (vals.length) { streams_found.add("SHUT"); shutter.push({ t: t0 + dur * 0.5, s: vals[0] }); }
          } else if (k.key === "GPS9" && k.sz === 32) {
            streams_found.add("GPS9");
            const sc = scal || [1e7, 1e7, 1e3, 1e3, 100, 1, 1e3, 100, 1];
            for (let i = 0; i < k.rep; i++) {
              const o = k.pstart + i * 32;
              const lat = dv.getInt32(o) / (sc[0] || 1e7);
              const lon = dv.getInt32(o + 4) / (sc[1] || 1e7);
              const alt = dv.getInt32(o + 8) / (sc[2] || 1e3);
              const s2 = dv.getInt32(o + 12) / (sc[3] || 1e3);
              const s3 = dv.getInt32(o + 16) / (sc[4] || 100);
              const days = dv.getInt32(o + 20) / (sc[5] || 1);
              const secs = dv.getInt32(o + 24) / (sc[6] || 1e3);
              const dop = dv.getUint16(o + 28) / (sc[7] || 100);
              const fix = dv.getUint16(o + 30) / (sc[8] || 1);
              const utc = new Date(Date.UTC(2000, 0, 1) + days * 86400000 + secs * 1000).toISOString();
              gps9.push({ t: t0 + (dur * i) / k.rep, utc, lat, lon, alt, speed2d: s2, speed3d: s3, dop, fix });
            }
          } else if (k.key === "GPS5" && k.sz === 20) {
            streams_found.add("GPS5");
            const sc = scal || [1e7, 1e7, 1e3, 1e3, 100];
            for (let i = 0; i < k.rep; i++) {
              const o = k.pstart + i * 20;
              const utc = gpsu ? new Date(gpsu.getTime() + ((dur * i) / k.rep) * 1000).toISOString() : null;
              gps5.push({
                t: t0 + (dur * i) / k.rep, utc,
                lat: dv.getInt32(o) / (sc[0] || 1e7),
                lon: dv.getInt32(o + 4) / (sc[1] || 1e7),
                alt: dv.getInt32(o + 8) / (sc[2] || 1e3),
                speed2d: dv.getInt32(o + 12) / (sc[3] || 1e3),
                speed3d: dv.getInt32(o + 16) / (sc[4] || 100),
                dop: gpsp, fix: gpsf,
              });
            }
          } else if (k.key === "ACCL" && k.sz === 6) {
            streams_found.add("ACCL");
            const s = (scal && scal[0]) || 417;
            const bins = Math.min(20, k.rep);
            const step = k.rep / bins;
            for (let b = 0; b < bins; b++) {
              const i0 = Math.floor(b * step), i1 = Math.max(i0 + 1, Math.floor((b + 1) * step));
              let sx = 0, sy = 0, sz = 0, gMin = 99, gMax = 0, c = 0;
              for (let j = i0; j < Math.min(i1, k.rep); j++) {
                const o = k.pstart + j * 6;
                const v = [dv.getInt16(o) / s, dv.getInt16(o + 2) / s, dv.getInt16(o + 4) / s];
                const mapped = remapOrinJs(v, orin);
                sx += mapped[0]; sy += mapped[1]; sz += mapped[2]; c++;
                const gi = Math.hypot(mapped[0], mapped[1], mapped[2]) / 9.80665;
                if (gi < gMin) gMin = gi;
                if (gi > gMax) gMax = gi;
              }
              if (c) {
                const ax = sx / c / 9.80665, ay = sy / c / 9.80665, az = sz / c / 9.80665;
                accl.push({ t: t0 + (dur * (b + 0.5)) / bins, x: ax, y: ay, z: az, g: Math.hypot(ax, ay, az), g_min: gMin, g_max: gMax });
              }
            }
          } else if (k.key === "GRAV" && k.sz === 6) {
            streams_found.add("GRAV");
            const s = (scal && scal[0]) || 32767;
            // Preserve FULL native 60 Hz frame-exact GRAV stream for silk-smooth Horizon Lock!
            const bins = Math.min(60, k.rep);
            for (let b = 0; b < bins; b++) {
              const j = Math.min(k.rep - 1, Math.max(0, Math.round(((b + 0.5) * k.rep) / bins - 0.5)));
              const o = k.pstart + j * 6;
              let gx = dv.getInt16(o) / s, gy = dv.getInt16(o + 2) / s, gz = dv.getInt16(o + 4) / s;
              const n = Math.hypot(gx, gy, gz) || 1;
              gx /= n; gy /= n; gz /= n;
              // Exact 3D projected optical horizon roll around lens Z axis: atan2(gx, gy) (pitch-exact & full 360 deg!)
              const horizMag = Math.hypot(gx, gy);
              let roll = horizMag > 0.05 ? (Math.atan2(gx, gy) * 180) / Math.PI : 0;
              if (horizMag < 0.22) {
                const fade = Math.max(0, (horizMag - 0.05) / 0.17);
                roll *= fade * fade * (3 - 2 * fade);
              }
              const pitch = (Math.atan2(gz, Math.max(1e-4, horizMag)) * 180) / Math.PI;
              grav.push({ t: t0 + (dur * (b + 0.5)) / bins, roll, pitch });
            }
          } else if (k.key === "SCEN" && k.sz === 8 && k.rep > 0) {
            streams_found.add("SCEN");
            let bestLbl = "", bestP = -1;
            for (let i = 0; i < k.rep; i++) {
              const o = k.pstart + i * 8;
              const p = dv.getFloat32(o + 4);
              if (p > bestP) { bestP = p; bestLbl = ascii4(dv, o); }
            }
            if (bestLbl) scene.push({ t: t0 + dur * 0.5, label: bestLbl, prob: bestP });
          }
        }
      }
    }
  }

  const dur = samples.length ? samples[samples.length - 1].start_s + samples[samples.length - 1].dur_s : 0;
  return {
    camera_model,
    gps_source: gps9.length ? "GPS9" : gps5.length ? "GPS5" : "NONE",
    streams_found: [...streams_found].sort(),
    duration_s: dur,
    gps: gps9.length ? gps9 : gps5,
    accl, grav, temp, iso, shutter, scene,
  };
}

function remapOrinJs(v, orin) {
  if (!orin || orin.length !== 3) return v;
  const out = { X: 0, Y: 0, Z: 0 };
  for (let i = 0; i < 3; i++) {
    const ch = orin[i], ax = ch.toUpperCase();
    out[ax] = v[i] * (ch === ax ? 1 : -1);
  }
  return [out.X, out.Y, out.Z];
}

// ---- Client-Side Telemetry Processor (matches Python backend!) ----
export function processTelemetryBrowser(raw, filters = {}) {
  const minFix = filters.min_fix ?? 3;
  const maxDop = filters.max_dop ?? 6.0;
  const maxJump = filters.max_jump ?? 25;
  const smGps = filters.smooth_gps ?? 5;
  const smImu = filters.smooth_imu ?? 5;
  const repair = filters.repair !== 0;

  const rawGps = raw.gps || [];
  const n = rawGps.length;
  const validMask = Array(n).fill(true);
  let badFix = 0, highDop = 0, jumpCnt = 0, altSpike = 0, rawMaxJump = 0;

  for (let i = 1; i < n; i++) {
    const d = haversineM(rawGps[i - 1].lat, rawGps[i - 1].lon, rawGps[i].lat, rawGps[i].lon);
    if (d > rawMaxJump) rawMaxJump = d;
  }

  let lastGood = -1;
  for (let i = 0; i < n; i++) {
    const p = rawGps[i];
    let ok = true;
    if (Math.abs(p.lat) < 1e-5 && Math.abs(p.lon) < 1e-5) ok = false;
    if (p.fix < minFix) { badFix++; ok = false; }
    if (p.dop > maxDop) { highDop++; ok = false; }
    if (ok && lastGood >= 0) {
      const prev = rawGps[lastGood];
      const dt = Math.max(0.05, p.t - prev.t);
      if (haversineM(prev.lat, prev.lon, p.lat, p.lon) > Math.max(maxJump, 70 * dt)) { jumpCnt++; ok = false; }
      if (Math.abs(p.alt - prev.alt) > Math.max(35, 40 * dt)) { altSpike++; ok = false; }
    }
    validMask[i] = ok;
    if (ok) lastGood = i;
  }

  const validIdx = validMask.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  const cleaned = [];
  if (n && validIdx.length) {
    if (repair) {
      let vi = 0;
      for (let i = 0; i < n; i++) {
        if (validMask[i]) cleaned.push({ ...rawGps[i], repaired: false });
        else {
          while (vi < validIdx.length && validIdx[vi] < i) vi++;
          const a = rawGps[validIdx[Math.max(0, vi - 1)]];
          const b = rawGps[validIdx[Math.min(validIdx.length - 1, vi)]];
          const dt = b.t - a.t;
          const f = dt > 1e-5 ? Math.max(0, Math.min(1, (rawGps[i].t - a.t) / dt)) : 0;
          cleaned.push({
            ...rawGps[i],
            lat: a.lat + (b.lat - a.lat) * f,
            lon: a.lon + (b.lon - a.lon) * f,
            alt: a.alt + (b.alt - a.alt) * f,
            speed2d: a.speed2d + (b.speed2d - a.speed2d) * f,
            speed3d: a.speed3d + (b.speed3d - a.speed3d) * f,
            repaired: true,
          });
        }
      }
    } else {
      for (const i of validIdx) cleaned.push({ ...rawGps[i], repaired: false });
    }
  }

  const m = cleaned.length;
  const smLat = movingAvg(cleaned.map((p) => p.lat), smGps);
  const smLon = movingAvg(cleaned.map((p) => p.lon), smGps);
  const smAlt = movingAvg(cleaned.map((p) => p.alt), Math.max(smGps, 7));
  const smS2 = movingAvg(cleaned.map((p) => p.speed2d), smGps);
  const smS3 = movingAvg(cleaned.map((p) => p.speed3d), smGps);

  const dist = Array(m).fill(0), hdg = Array(m).fill(0), slope = Array(m).fill(0), vspeed = Array(m).fill(0);
  let gain = 0, loss = 0;
  for (let i = 1; i < m; i++) {
    const d = smS2[i] < 0.4 ? 0 : haversineM(smLat[i - 1], smLon[i - 1], smLat[i], smLon[i]);
    dist[i] = dist[i - 1] + d;
    hdg[i] = d > 0.25 ? bearingDeg(smLat[i - 1], smLon[i - 1], smLat[i], smLon[i]) : hdg[i - 1];
    const da = smAlt[i] - smAlt[i - 1];
    if (da > 0) gain += da; else loss += -da;
  }
  if (m > 1) hdg[0] = hdg[1];
  for (let i = 0; i < m; i++) {
    const lo = Math.max(0, i - 8), hi = Math.min(m - 1, i + 8);
    const dt = cleaned[hi].t - cleaned[lo].t, dd = dist[hi] - dist[lo], da = smAlt[hi] - smAlt[lo];
    vspeed[i] = dt > 0.2 ? da / dt : 0;
    slope[i] = dd > 4 ? Math.max(-80, Math.min(80, (da / dd) * 100)) : 0;
  }

  const accl = raw.accl || [];
  const ax = movingAvg(accl.map((p) => p.x), smImu);
  const ay = movingAvg(accl.map((p) => p.y), smImu);
  const az = movingAvg(accl.map((p) => p.z), smImu);
  const gt = movingAvg(accl.map((p) => p.g), smImu);
  const medX = [...ax].sort((a, b) => a - b)[ax.length >> 1] || 0;
  const medY = [...ay].sort((a, b) => a - b)[ay.length >> 1] || 0;
  const medZ = [...az].sort((a, b) => a - b)[az.length >> 1] || 0;

  const interp = (arr, t, getVal) => {
    if (!arr.length) return 0;
    let lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (arr[mid].t <= t) lo = mid; else hi = mid; }
    const dt = arr[hi].t - arr[lo].t;
    const f = dt > 1e-5 ? Math.max(0, Math.min(1, (t - arr[lo].t) / dt)) : 0;
    return getVal(arr[lo], lo) + (getVal(arr[hi], hi) - getVal(arr[lo], lo)) * f;
  };

  const points = cleaned.map((gp, i) => ({
    t: +gp.t.toFixed(3), utc: gp.utc,
    lat: +smLat[i].toFixed(7), lon: +smLon[i].toFixed(7), alt: +smAlt[i].toFixed(2),
    speed2d: +smS2[i].toFixed(3), speed3d: +smS3[i].toFixed(3),
    speed_kmh: +(smS2[i] * 3.6).toFixed(2), speed3d_kmh: +(smS3[i] * 3.6).toFixed(2),
    dist: +dist[i].toFixed(2), heading: +hdg[i].toFixed(1), slope: +slope[i].toFixed(1), vspeed: +vspeed[i].toFixed(2),
    dop: +gp.dop.toFixed(2), fix: gp.fix, repaired: gp.repaired,
    g_total: +interp(accl, gp.t, (_, j) => gt[j]).toFixed(3),
    g_lat: +interp(accl, gp.t, (_, j) => ax[j] - medX).toFixed(3),
    g_lon: +interp(accl, gp.t, (_, j) => ay[j] - medY).toFixed(3),
    g_vert: +interp(accl, gp.t, (_, j) => az[j] - medZ).toFixed(3),
    roll: +interp(raw.grav || [], gp.t, (p) => p.roll).toFixed(1),
    pitch: +interp(raw.grav || [], gp.t, (p) => p.pitch).toFixed(1),
    temp_c: +interp(raw.temp || [], gp.t, (p) => p.c).toFixed(1),
    iso: Math.round(interp(raw.iso || [], gp.t, (p) => p.iso)),
    shutter: +interp(raw.shutter || [], gp.t, (p) => p.s).toFixed(6),
    wind: 0, audio_db: -30,
  }));

  // Detect jumps & highlights
  const jumps = [];
  let inAir = false, jStart = 0;
  for (let i = 0; i < accl.length; i++) {
    const g = accl[i].g, gm = accl[i].g_min ?? g;
    if (!inAir && (g < 0.42 || gm < 0.32)) { inAir = true; jStart = accl[i].t; }
    else if (inAir && !(g < 0.55 || gm < 0.42)) {
      const air = accl[i].t - jStart;
      if (air >= 0.22 && air <= 4) {
        let landG = 1;
        for (let j = i; j < Math.min(accl.length, i + 12); j++) landG = Math.max(landG, accl[j].g_max ?? accl[j].g);
        if (landG >= 1.45) jumps.push({ t_start: +jStart.toFixed(2), t_end: +accl[i].t.toFixed(2), t: +((jStart + accl[i].t) / 2).toFixed(2), airtime_s: +air.toFixed(2), landing_g: +landG.toFixed(2) });
      }
      inAir = false;
    }
  }

  const events = [];
  if (points.length) {
    const topS = points.reduce((a, b) => (b.speed_kmh > a.speed_kmh ? b : a));
    events.push({ type: "top_speed", t: topS.t, value: topS.speed_kmh, unit: "km/h" });
    const topG = points.reduce((a, b) => (b.g_total > a.g_total ? b : a));
    if (topG.g_total > 1.3) events.push({ type: "max_g", t: topG.t, value: topG.g_total, unit: "G" });
    const topSl = points.reduce((a, b) => (Math.abs(b.slope) > Math.abs(a.slope) ? b : a));
    if (Math.abs(topSl.slope) > 6) events.push({ type: "steepest_slope", t: topSl.t, value: topSl.slope, unit: "%" });
    const topL = points.reduce((a, b) => (Math.abs(b.roll) > Math.abs(a.roll) ? b : a));
    if (Math.abs(topL.roll) > 8) events.push({ type: "max_lean", t: topL.t, value: Math.abs(topL.roll), unit: "°" });
    if (jumps.length) {
      const bj = jumps.reduce((a, b) => (b.airtime_s > a.airtime_s ? b : a));
      events.push({ type: "biggest_jump", t: bj.t, value: bj.airtime_s, unit: "s", landing_g: bj.landing_g });
    }
  }

  const healthPct = n ? +((validIdx.length / n) * 100).toFixed(1) : 0;
  const repCnt = points.filter((p) => p.repaired).length;
  const dops = rawGps.map((p) => p.dop);
  const topScene = raw.scene?.[0]?.label || null;
  const glitchZones = [];
  let gzStart = null;
  for (let i = 0; i < points.length; i++) {
    if (points[i].repaired) {
      if (gzStart === null) gzStart = points[i].t;
    } else if (gzStart !== null) {
      const gzEnd = points[i - 1].t;
      if (gzEnd - gzStart >= 0.15) glitchZones.push({ t_start: +gzStart.toFixed(2), t_end: +gzEnd.toFixed(2) });
      gzStart = null;
    }
  }
  if (gzStart !== null && points.length) {
    const gzEnd = points[points.length - 1].t;
    if (gzEnd - gzStart >= 0.15) glitchZones.push({ t_start: +gzStart.toFixed(2), t_end: +gzEnd.toFixed(2) });
  }

  let maxSpd = 0, sumSpd = 0, maxAlt = -Infinity, minAlt = Infinity, maxGVal = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.speed_kmh > maxSpd) maxSpd = p.speed_kmh;
    sumSpd += p.speed_kmh;
    if (p.alt > maxAlt) maxAlt = p.alt;
    if (p.alt < minAlt) minAlt = p.alt;
    if (p.g_total > maxGVal) maxGVal = p.g_total;
  }
  let maxAir = 0;
  for (let i = 0; i < jumps.length; i++) if (jumps[i].airtime_s > maxAir) maxAir = jumps[i].airtime_s;
  const stats = {
    max_speed_kmh: points.length ? +maxSpd.toFixed(1) : 0,
    avg_speed_kmh: points.length ? +(sumSpd / points.length).toFixed(1) : 0,
    max_alt_m: points.length ? +maxAlt.toFixed(1) : 0,
    min_alt_m: points.length ? +minAlt.toFixed(1) : 0,
    alt_drop_m: +loss.toFixed(1),
    alt_gain_m: +gain.toFixed(1),
    total_dist_m: dist.length ? +dist[dist.length - 1].toFixed(1) : 0,
    max_g: points.length ? +maxGVal.toFixed(2) : 0,
    jump_count: jumps.length,
    max_airtime_s: maxAir,
  };

  // High-rate (60 Hz) Quik-grade Horizon Lock track:
  // Unwrapped 360-deg optical roll + crisp low-lag micro-denoise (sigma=0.65) + steady ±2.2s zoom envelope
  let horizon = null;
  const rawGrav = raw.grav || [];
  if (rawGrav.length > 2) {
    const ng = rawGrav.length;
    const ht = new Float64Array(ng);
    const unwrapped = new Float64Array(ng);
    ht[0] = rawGrav[0].t;
    unwrapped[0] = rawGrav[0].roll;
    for (let i = 1; i < ng; i++) {
      ht[i] = rawGrav[i].t;
      const prev = unwrapped[i - 1];
      const diff = ((((rawGrav[i].roll - prev + 180) % 360) + 360) % 360) - 180;
      unwrapped[i] = prev + diff;
    }

    const hr = new Float32Array(ng);
    const rad = 2, sigma = 0.65;
    const kern = [];
    let ksum = 0;
    for (let k = -rad; k <= rad; k++) { const w = Math.exp(-0.5 * (k / sigma) ** 2); kern.push(w); ksum += w; }
    for (let k = 0; k < kern.length; k++) kern[k] /= ksum;
    for (let i = 0; i < ng; i++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const idx = i + k < 0 ? 0 : i + k >= ng ? ng - 1 : i + k;
        acc += unwrapped[idx] * kern[k + rad];
      }
      hr[i] = acc;
    }
    const durS = Math.max(1, raw.duration_s || ht[ng - 1] || 1);
    const win = Math.max(24, Math.min(150, Math.round((ng / durS) * 2.2)));
    const envRaw = new Array(ng);
    for (let i = 0; i < ng; i++) {
      let mx = 0;
      const lo = Math.max(0, i - win), hi = Math.min(ng - 1, i + win);
      for (let j = lo; j <= hi; j++) {
        const wrapped = ((((hr[j] + 180) % 360) + 360) % 360) - 180;
        const av = Math.min(45, Math.abs(wrapped));
        if (av > mx) mx = av;
      }
      envRaw[i] = mx;
    }
    const envSm = movingAvg(envRaw, Math.max(25, win));
    const hz = new Float32Array(ng);
    for (let i = 0; i < ng; i++) {
      const wrapped = ((((hr[i] + 180) % 360) + 360) % 360) - 180;
      hz[i] = Math.max(Math.min(45, Math.abs(wrapped)), envSm[i]);
    }
    horizon = { t: ht, roll: hr, zoom_roll: hz };
  }

  return {
    camera_model: raw.camera_model || "GoPro",
    gps_source: raw.gps_source || "NONE",
    streams_found: raw.streams_found || [],
    duration_s: raw.duration_s || 0,
    top_scene: topScene,
    suggested_preset: topScene === "SNOW" ? "alpine_ski" : "motorsport",
    diagnostics: {
      raw_gps_points: n,
      valid_gps_points: validIdx.length,
      repaired_points: repCnt,
      health_pct: healthPct,
      status: n === 0 ? "none" : healthPct < 65 ? "corrupted_repaired" : healthPct < 92 ? "minor_glitches" : "excellent",
      bad_fix_count: badFix,
      high_dop_count: highDop,
      jump_spike_count: jumpCnt,
      raw_max_jump_m: +rawMaxJump.toFixed(1),
      alt_spike_count: altSpike,
      dop_min: dops.length ? +arrMin(dops).toFixed(2) : null,
      dop_max: dops.length ? +arrMax(dops).toFixed(2) : null,
    },
    stats,
    highlights: { events, jumps, glitch_zones: glitchZones },
    bounds: points.length ? { min_lat: arrMin(smLat), max_lat: arrMax(smLat), min_lon: arrMin(smLon), max_lon: arrMax(smLon) } : null,
    raw_track: rawGps.filter((_, i) => i % Math.max(1, Math.floor(n / 350)) === 0).map((p, idx) => ({ t: p.t, lat: p.lat, lon: p.lon, alt: p.alt, ok: validMask[idx * Math.max(1, Math.floor(n / 350))] ?? true })),
    horizon,
    points,
  };
}

// ---- Client-Side 6-Format Telemetry Data Exporter (for GitHub Pages Web Mode!) ----
export function buildDataExportBlob(telemetry, fmt, title = "gotelem_track") {
  const pts = telemetry?.points || [];
  if (fmt === "json") return { blob: new Blob([JSON.stringify(telemetry, null, 2)], { type: "application/json" }), ext: "json" };
  if (fmt === "csv") {
    const cols = ["t", "utc", "lat", "lon", "alt", "speed_kmh", "dist", "heading", "slope", "vspeed", "g_total", "g_lat", "g_lon", "roll", "temp_c", "iso", "dop", "fix", "repaired"];
    const lines = [cols.join(","), ...pts.map((p) => cols.map((c) => p[c] ?? "").join(","))];
    return { blob: new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }), ext: "csv" };
  }
  if (fmt === "gpx") {
    const safeTitle = escapeXml(title);
    const body = pts.filter((p) => p.lat || p.lon).map((p) =>
      `    <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}"><ele>${p.alt.toFixed(2)}</ele>${p.utc ? `<time>${p.utc}</time>` : ""}</trkpt>`
    ).join("\n");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="GoTelem Open Source" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk><name>${safeTitle}</name><trkseg>\n${body}\n  </trkseg></trk>\n</gpx>`;
    return { blob: new Blob([xml], { type: "application/gpx+xml" }), ext: "gpx" };
  }
  if (fmt === "geojson") {
    const fc = { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: title, stats: telemetry.stats }, geometry: { type: "LineString", coordinates: pts.map((p) => [p.lon, p.lat, p.alt]) } }] };
    return { blob: new Blob([JSON.stringify(fc, null, 2)], { type: "application/geo+json" }), ext: "geojson" };
  }
  if (fmt === "kml") {
    const safeTitle = escapeXml(title);
    const coords = pts.map((p) => `${p.lon.toFixed(7)},${p.lat.toFixed(7)},${p.alt.toFixed(2)}`).join("\n");
    const kml = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${safeTitle}</name><Placemark><name>${safeTitle}</name><LineString><altitudeMode>absolute</altitudeMode><coordinates>\n${coords}\n</coordinates></LineString></Placemark></Document></kml>`;
    return { blob: new Blob([kml], { type: "application/vnd.google-earth.kml+xml" }), ext: "kml" };
  }
  // mgjson
  const mg = { version: "MGJSON2.0.0", creator: "GoTelem", dynamicSamplesPresentB: true, dataOutline: [{ objectType: "dataDynamic", displayName: "Speed (km/h)", sampleSetID: "speed_kmh", samples: pts.map((p) => ({ time: p.t, value: p.speed_kmh })) }] };
  return { blob: new Blob([JSON.stringify(mg, null, 2)], { type: "application/json" }), ext: "mgjson" };
}

// ---- Built-in Synthetic Pyrenees Alpine Ski Demo (for GitHub Pages live preview, zero private files!) ----
export function createDemoTelemetryRaw() {
  const dur = 60.0;
  const startUtc = Date.UTC(2026, 3, 4, 8, 15, 0);
  const gps = [], accl = [], grav = [], temp = [], iso = [], shutter = [], scene = [];
  let lat = 42.4735, lon = 0.8605, alt = 2320;

  for (let i = 0; i < 600; i++) {
    const t = i * 0.1;
    const prog = t / dur;
    const speedKmh = 12 + 76 * Math.sin(prog * Math.PI) ** 0.75 + 8 * Math.sin(t * 0.55);
    const speedMs = Math.max(1, speedKmh / 3.6);
    const carve = Math.sin(t * 0.95);
    lat -= (speedMs * 0.1 * 0.72) / 111320;
    lon += (speedMs * 0.1 * (0.45 + 0.35 * carve)) / (111320 * Math.cos((lat * Math.PI) / 180));
    alt = 2320 - 265 * Math.pow(prog, 1.08) + 2.5 * Math.sin(t * 0.3);

    // Inject a realistic 2-second GPS glitch around t=42s so visitors can try the GPS Diff Lab!
    const isGlitch = t >= 41.5 && t <= 43.2;
    gps.push({
      t,
      utc: new Date(startUtc + t * 1000).toISOString(),
      lat: isGlitch ? lat + 0.0045 : lat,
      lon: isGlitch ? lon - 0.0038 : lon,
      alt: isGlitch ? alt + 420 : alt,
      speed2d: speedMs,
      speed3d: speedMs * 1.06,
      dop: isGlitch ? 18.5 : 2.1 + 0.4 * Math.sin(t),
      fix: isGlitch ? 2 : 3,
    });
  }

  for (let i = 0; i < 1200; i++) {
    const t = i * 0.05;
    const carve = Math.sin(t * 0.95);
    const isJump1 = t >= 21.0 && t <= 21.55;
    const isLand1 = t > 21.55 && t <= 21.80;
    const isJump2 = t >= 36.2 && t <= 36.65;
    const isLand2 = t > 36.65 && t <= 36.85;
    let g = 1.05 + 0.72 * Math.abs(carve);
    let gMin = g, gMax = g;
    if (isJump1 || isJump2) { g = 0.22; gMin = 0.18; gMax = 0.30; }
    else if (isLand1) { g = 2.65; gMax = 2.85; }
    else if (isLand2) { g = 2.25; gMax = 2.40; }
    accl.push({ t, x: carve * 1.15, y: 0.25 * Math.cos(t * 0.7), z: g, g, g_min: gMin, g_max: gMax });
  }
  for (let i = 0; i < 3600; i++) {
    const t = i / 60;
    const carve = Math.sin(t * 0.95);
    grav.push({ t, roll: carve * 34, pitch: -14 + 4 * Math.sin(t * 0.4) });
  }
  for (let s = 0; s < 60; s++) {
    temp.push({ t: s + 0.5, c: 22 - s * 0.08 });
    iso.push({ t: s + 0.5, iso: 100 });
    shutter.push({ t: s + 0.5, s: 1 / 3840 });
    scene.push({ t: s + 0.5, label: "SNOW", prob: 0.92 });
  }

  return {
    camera_model: "HERO11 Black (Demo)",
    gps_source: "GPS9",
    streams_found: ["ACCL", "CORI", "GPS9", "GRAV", "GYRO", "ISOE", "SCEN", "SHUT", "TMPC"],
    duration_s: dur,
    gps, accl, grav, temp, iso, shutter, scene,
  };
}
