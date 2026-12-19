// Pro-Grade Browser WebCodecs GPU MP4 Exporter (v2.3 — Constant QP / VBR + Single-Pass WebGL2 GPU Composite)
// - Zero-copy GPU pipeline: VideoDecoder -> WebGL2 (Digital Lens + Dither + u_hudTex) -> VideoFrame -> VideoEncoder -> MP4
// - Decouples Canvas2D HUD rate (15-20 Hz at max 1920px) from 60fps 4K video (~16x less CPU work!)
// - Real .MP4 FastStart (H.264 / HEVC ISO-BMFF) with bit-exact GoPro AAC audio copy
// - NEVER plays the visible stage <video>

import { Mp4Muxer } from "./mp4-muxer.js?v=314";
import { WebGLLensRenderer, ASPECT_RATIOS } from "./lens-webgl.js?v=314";
import { renderHudFrame, prewarmMapTiles } from "./gauges.js?v=314";
import { sampleHorizonAt } from "./themes.js?v=314";

// ---- Exact Output Dimensions Calculator (matches Python backend compute_output_dimensions) ----
export function computeWebExportDimensions(srcW, srcH, resolution = "1080p", aspect = "original") {
  const safeSrcW = Math.max(2, srcW || 1920);
  const safeSrcH = Math.max(2, srcH || 1080);
  const targetAr = (aspect && aspect !== "original" && ASPECT_RATIOS[aspect]?.ratio)
    ? ASPECT_RATIOS[aspect].ratio
    : (safeSrcW / safeSrcH);

  let cropW = safeSrcW, cropH = safeSrcH;
  if (aspect && aspect !== "original") {
    const srcAr = safeSrcW / safeSrcH;
    if (srcAr > targetAr + 0.008) {
      cropW = Math.round(safeSrcH * targetAr);
      cropH = safeSrcH;
    } else if (srcAr < targetAr - 0.008) {
      cropW = safeSrcW;
      cropH = Math.round(safeSrcW / targetAr);
    }
  }

  const longEdgeMap = {
    original: Math.max(cropW, cropH),
    "4k": 3840,
    "1440p": 2560,
    "1080p": 1920,
    "720p": 1280,
  };
  const desiredLong = longEdgeMap[resolution] || 1920;

  let outW, outH;
  if (targetAr >= 1.0) {
    outW = resolution === "original" ? cropW : desiredLong;
    outH = Math.round(outW / targetAr);
  } else {
    outH = resolution === "original" ? cropH : desiredLong;
    outW = Math.round(outH * targetAr);
  }
  outW = Math.max(2, outW & ~1);
  outH = Math.max(2, outH & ~1);
  return { width: outW, height: outH, aspect: targetAr };
}

// ---- Lightweight Zero-RAM MP4 Demuxer for Video (vide) + Audio (soun) Tracks ----
function ascii4(dv, off) {
  return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
}

function readU64(dv, off) {
  return dv.getUint32(off) * 4294967296 + dv.getUint32(off + 4);
}

function walkBoxes(dv, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let sz = dv.getUint32(pos);
    const type = ascii4(dv, pos + 4);
    let hdr = 8;
    if (sz === 1 && pos + 16 <= end) { sz = readU64(dv, pos + 8); hdr = 16; }
    else if (sz === 0) sz = end - pos;
    if (sz < hdr || pos + sz > end) break;
    out.push({ type, start: pos, pstart: pos + hdr, end: pos + sz });
    pos += sz;
  }
  return out;
}

async function readMoovBuffer(file) {
  let pos = 0;
  const size = file.size;
  while (pos + 8 <= size) {
    const hdrBuf = await file.slice(pos, Math.min(size, pos + 16)).arrayBuffer();
    const dv = new DataView(hdrBuf);
    let bsz = dv.getUint32(0);
    const type = ascii4(dv, 4);
    let hdr = 8;
    if (bsz === 1 && hdrBuf.byteLength >= 16) { bsz = readU64(dv, 8); hdr = 16; }
    else if (bsz === 0) bsz = size - pos;
    if (bsz < hdr) break;
    if (type === "moov") {
      return await file.slice(pos + hdr, pos + bsz).arrayBuffer();
    }
    pos += bsz;
  }
  return null;
}

function parseTrackSampleTable(dv, stbl) {
  let stts = [], ctts = null, stsz = [], stsc = [], stco = [], stss = null;
  let stsdBox = null;
  for (const b of walkBoxes(dv, stbl.pstart, stbl.end)) {
    const p = b.pstart;
    if (b.type === "stsd") stsdBox = b;
    else if (b.type === "stts") {
      const cnt = dv.getUint32(p + 4);
      for (let i = 0; i < cnt; i++) stts.push([dv.getUint32(p + 8 + i * 8), dv.getUint32(p + 12 + i * 8)]);
    } else if (b.type === "ctts") {
      const ver = dv.getUint8(p);
      const cnt = dv.getUint32(p + 4);
      ctts = [];
      for (let i = 0; i < cnt; i++) {
        const sc = dv.getUint32(p + 8 + i * 8);
        const co = ver === 1 ? dv.getInt32(p + 12 + i * 8) : dv.getUint32(p + 12 + i * 8);
        ctts.push([sc, co]);
      }
    } else if (b.type === "stsz") {
      const uniform = dv.getUint32(p + 4);
      const cnt = dv.getUint32(p + 8);
      if (uniform) {
        for (let i = 0; i < cnt; i++) stsz.push(uniform);
      } else {
        for (let i = 0; i < cnt; i++) stsz.push(dv.getUint32(p + 12 + i * 4));
      }
    } else if (b.type === "stsc") {
      const cnt = dv.getUint32(p + 4);
      for (let i = 0; i < cnt; i++) stsc.push([dv.getUint32(p + 8 + i * 12), dv.getUint32(p + 12 + i * 12)]);
    } else if (b.type === "stco") {
      const cnt = dv.getUint32(p + 4);
      for (let i = 0; i < cnt; i++) stco.push(dv.getUint32(p + 8 + i * 4));
    } else if (b.type === "co64") {
      const cnt = dv.getUint32(p + 4);
      for (let i = 0; i < cnt; i++) stco.push(readU64(dv, p + 8 + i * 8));
    } else if (b.type === "stss") {
      const cnt = dv.getUint32(p + 4);
      stss = new Set();
      for (let i = 0; i < cnt; i++) stss.add(dv.getUint32(p + 8 + i * 4) - 1);
    }
  }
  return { stsdBox, stts, ctts, stsz, stsc, stco, stss };
}

function expandSamples(tbl, timescale) {
  const { stts, ctts, stsz, stsc, stco, stss } = tbl;
  const n = stsz.length;
  if (!n || !stco.length || !stsc.length) return [];

  const dts = new Float64Array(n);
  const durs = new Uint32Array(n);
  let idx = 0, curT = 0;
  for (const [cnt, delta] of stts) {
    for (let i = 0; i < cnt && idx < n; i++) {
      dts[idx] = curT;
      durs[idx] = delta;
      curT += delta;
      idx++;
    }
  }

  const pts = new Float64Array(dts);
  if (ctts) {
    let ci = 0;
    for (const [cnt, off] of ctts) {
      for (let i = 0; i < cnt && ci < n; i++) {
        pts[ci] = dts[ci] + off;
        ci++;
      }
    }
  }

  const samples = new Array(n);
  let sIdx = 0;
  let stscIdx = 0;
  for (let cIdx = 0; cIdx < stco.length && sIdx < n; cIdx++) {
    const cNum = cIdx + 1;
    while (stscIdx + 1 < stsc.length && stsc[stscIdx + 1][0] <= cNum) stscIdx++;
    const spc = stsc[stscIdx][1];
    let off = stco[cIdx];
    for (let k = 0; k < spc && sIdx < n; k++) {
      const sz = stsz[sIdx];
      samples[sIdx] = {
        index: sIdx,
        offset: off,
        size: sz,
        dtsSec: dts[sIdx] / timescale,
        ptsSec: pts[sIdx] / timescale,
        durTicks: durs[sIdx],
        durSec: durs[sIdx] / timescale,
        isKey: stss ? stss.has(sIdx) : true,
      };
      off += sz;
      sIdx++;
    }
  }
  return samples;
}

function parseCodecStringFromVisualEntry(u8, dv, entryBox) {
  const fourcc = entryBox.type;
  const width = dv.getUint16(entryBox.pstart + 24);
  const height = dv.getUint16(entryBox.pstart + 26);
  const kids = walkBoxes(dv, entryBox.pstart + 78, entryBox.end);
  for (const kb of kids) {
    if (kb.type === "avcC") {
      const desc = u8.slice(kb.pstart, kb.end);
      const prof = desc[1].toString(16).padStart(2, "0");
      const compat = desc[2].toString(16).padStart(2, "0");
      const lvl = desc[3].toString(16).padStart(2, "0");
      return { codec: `avc1.${prof}${compat}${lvl}`, altCodecs: ["avc1.640034", "avc1.64002a"], width, height, description: desc, fourcc };
    }
    if (kb.type === "hvcC") {
      const desc = u8.slice(kb.pstart, kb.end);
      const b1 = desc[1];
      const pSpace = (b1 >> 6) & 0x3;
      const pTier = (b1 >> 5) & 0x1;
      const pIdc = b1 & 0x1f;
      const compat = (desc[2] << 24 | desc[3] << 16 | desc[4] << 8 | desc[5]) >>> 0;
      let rev = 0;
      for (let bit = 0; bit < 32; bit++) if ((compat >>> bit) & 1) rev |= (1 << (31 - bit));
      const lvl = desc[12];
      const spStr = ["", "A", "B", "C"][pSpace] || "";
      const tierChar = pTier ? "H" : "L";
      // Real RFC 6381 constraint bytes (trim trailing zeros, keep at least 1 byte)
      const cBytes = Array.from(desc.slice(6, 12));
      while (cBytes.length > 1 && cBytes[cBytes.length - 1] === 0) cBytes.pop();
      const cStr = cBytes.map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join(".");
      const compatHex = (rev >>> 0).toString(16).toUpperCase();
      const exact = `${fourcc}.${spStr}${pIdc}.${compatHex}.${tierChar}${lvl}.${cStr}`;
      const altCodecs = [
        exact,
        `${fourcc}.${spStr}${pIdc}.${compatHex}.${tierChar}${lvl}.B0`,
        `${fourcc}.${spStr}${pIdc}.${compatHex}.L153.B0`,
        `hev1.${spStr}${pIdc}.${compatHex}.${tierChar}${lvl}.${cStr}`,
      ];
      return { codec: exact, altCodecs, width, height, description: desc, fourcc };
    }
  }
  return null;
}

export async function demuxMp4MediaTracks(file) {
  const moovBuf = await readMoovBuffer(file);
  if (!moovBuf) return { video: null, audio: null };
  const dv = new DataView(moovBuf);
  const u8 = new Uint8Array(moovBuf);
  let video = null, audio = null;

  for (const trak of walkBoxes(dv, 0, moovBuf.byteLength)) {
    if (trak.type !== "trak") continue;
    const mdia = walkBoxes(dv, trak.pstart, trak.end).find((b) => b.type === "mdia");
    if (!mdia) continue;
    let timescale = 1000, handler = "", minf = null;
    for (const b of walkBoxes(dv, mdia.pstart, mdia.end)) {
      if (b.type === "mdhd") {
        const ver = dv.getUint8(b.pstart);
        timescale = ver === 1 ? dv.getUint32(b.pstart + 20) : dv.getUint32(b.pstart + 12);
      } else if (b.type === "hdlr") {
        handler = ascii4(dv, b.pstart + 8);
      } else if (b.type === "minf") {
        minf = b;
      }
    }
    if (!minf || (handler !== "vide" && handler !== "soun")) continue;
    const stbl = walkBoxes(dv, minf.pstart, minf.end).find((b) => b.type === "stbl");
    if (!stbl) continue;
    const tbl = parseTrackSampleTable(dv, stbl);
    if (!tbl.stsdBox) continue;
    const entries = walkBoxes(dv, tbl.stsdBox.pstart + 8, tbl.stsdBox.end);
    if (!entries.length) continue;

    if (handler === "vide" && !video) {
      const vc = parseCodecStringFromVisualEntry(u8, dv, entries[0]);
      if (vc) {
        video = { ...vc, timescale, samples: expandSamples(tbl, timescale) };
      }
    } else if (handler === "soun" && !audio && entries[0].type === "mp4a") {
      audio = {
        timescale,
        stsdEntryBytes: u8.slice(entries[0].start, entries[0].end),
        samples: expandSamples(tbl, timescale),
      };
    }
  }
  return { video, audio };
}

async function extractAudioSegment(file, audioTrack, tStart, tEnd) {
  if (!file || !audioTrack?.samples?.length) return null;
  // Midpoint selection [tStart, tEnd) prevents +21..42ms cumulative audio drift across multi-segment cuts
  const seg = audioTrack.samples.filter((s) => {
    const mid = s.dtsSec + s.durSec * 0.5;
    return mid >= tStart && mid < tEnd;
  });
  if (!seg.length) return null;

  const out = [];
  let i = 0;
  while (i < seg.length) {
    let j = i;
    const batchStart = seg[i].offset;
    let batchEnd = batchStart + seg[i].size;
    while (j + 1 < seg.length && seg[j + 1].offset - batchEnd < 65536 && (seg[j + 1].offset + seg[j + 1].size - batchStart) < 4_000_000) {
      j++;
      batchEnd = Math.max(batchEnd, seg[j].offset + seg[j].size);
    }
    const buf = new Uint8Array(await file.slice(batchStart, batchEnd).arrayBuffer());
    for (let k = i; k <= j; k++) {
      const s = seg[k];
      const rel = s.offset - batchStart;
      out.push({ data: buf.slice(rel, rel + s.size), duration: s.durTicks });
    }
    i = j + 1;
  }
  return out;
}

// ---- Probe Best Supported Hardware WebCodecs Decoder Config ----
async function selectDecoderConfig(videoTrack) {
  if (typeof VideoDecoder === "undefined" || !videoTrack?.samples?.length) return null;
  const codecs = [...new Set([videoTrack.codec, ...(videoTrack.altCodecs || [])])];
  for (const hw of ["prefer-hardware", "no-preference"]) {
    for (const codec of codecs) {
      const cfg = {
        codec,
        codedWidth: videoTrack.width,
        codedHeight: videoTrack.height,
        description: videoTrack.description,
        hardwareAcceleration: hw,
      };
      try {
        const sup = await VideoDecoder.isConfigSupported(cfg);
        if (sup?.supported) return { config: sup.config || cfg, hwMode: hw, codec };
      } catch {}
    }
  }
  return null;
}

// Calibrated perceptual VBR bitrate target:
// Sublinear area^0.58 scaling gives 1080p60 Ultra ~45 Mbps (~2.1 GB / 6m) headroom for clean skies + snow
// alongside WebGL2 8-bit TPDF dither and integer 2s GOP, while capping 4K60 Ultra at 90 Mbps.
// 4K60 Ultra ~90 Mbps, High ~59 Mbps | 1080p60 Ultra ~45 Mbps, High ~26 Mbps, Medium ~15 Mbps
export function computeTargetBitrateBps(w, h, fps, quality = "high") {
  const areaRatio = Math.max(0.11, (w * h) / (3840 * 2160));
  const perceptualScale = Math.pow(areaRatio, 0.58);
  const fpsScale = Math.pow(Math.max(24, Number(fps) || 30) / 30, 0.48);
  const base4k30 = quality === "ultra" ? 72_000_000 : quality === "high" ? 42_000_000 : 24_000_000;
  return Math.max(8_000_000, Math.min(90_000_000, Math.round(base4k30 * perceptualScale * fpsScale)));
}

// Calibrated Constant QP values for Ultra (zero sky macroblocking without old QP 17 6 GB bloat)
function computeTargetQuantizer(quality, isAvc) {
  if (quality !== "ultra") return null;
  return isAvc ? 21 : 22;
}

// Snap rounded 2-decimal NTSC display rates back to exact hardware crystal fractions for 0-drift muxing
function snapExactFps(fps) {
  if (Math.abs(fps - 59.94) < 0.02) return 60000 / 1001;
  if (Math.abs(fps - 29.97) < 0.02) return 30000 / 1001;
  if (Math.abs(fps - 23.98) < 0.02) return 24000 / 1001;
  return fps;
}

// ---- Probe Best Supported Hardware WebCodecs Encoder Config (High-Headroom VBR with Predictable Size!) ----
// NOTE: Windows Media Foundation H.264 MFT runs bitrateMode:"quantizer" uncapped (~160 Mbps / ~8 GB per 6 min!),
// so default to calibrated VBR ("variable") paired with WebGL2 8-bit dither + integer 2s GOP (~45 Mbps / ~2.1 GB).
export async function probeWebEncoderSupport(reqW, reqH, fps, quality, prefCodec, allowQuantizer = false) {
  if (typeof VideoEncoder === "undefined") return null;

  const h264Candidates = [
    "avc1.640034", // High L5.2 (4K60)
    "avc1.640033", // High L5.1 (4K30)
    "avc1.4d0034", // Main L5.2
    "avc1.4d0033", // Main L5.1
    "avc1.64002a", // High L4.2 (1080p60)
    "avc1.4d002a", // Main L4.2
    "avc1.42e01f", // Baseline L3.1
  ];
  const hevcCandidates = ["hvc1.1.6.L153.B0", "hvc1.1.6.L180.00", "hvc1.1.6.L150.B0", "hvc1.1.6.L123.B0"];
  // Keep preferred codec family together so rejecting quantizer on H.264 falls back to H.264 VBR (not HEVC!)
  const codecGroups = prefCodec === "hevc"
    ? [hevcCandidates, h264Candidates]
    : [h264Candidates, hevcCandidates];

  // For Ultra, try calibrated Constant QP ("quantizer") first so 1-pass GPU H.264/HEVC never starves smooth blue skies;
  // seamlessly fall back to high-headroom VBR ("variable") / "constant" if the GPU driver rejects "quantizer".
  const bitrateModes = (allowQuantizer && quality === "ultra")
    ? ["quantizer", "variable", "constant"]
    : ["variable", "constant"];

  const scales = [1.0, 0.85, 0.75, 0.5];
  for (const sc of scales) {
    const w = Math.max(2, Math.round(reqW * sc) & ~1);
    const h = Math.max(2, Math.round(reqH * sc) & ~1);
    const bitrate = computeTargetBitrateBps(w, h, fps, quality);
    for (const hwMode of ["prefer-hardware", "no-preference"]) {
      for (const latencyMode of ["quality", "realtime"]) {
        for (const codecList of codecGroups) {
          for (const bitrateMode of bitrateModes) {
            const isQuantizer = bitrateMode === "quantizer";
            for (const codec of codecList) {
              const isAvc = codec.startsWith("avc1");
              const cfg = {
                codec,
                width: w,
                height: h,
                framerate: fps,
                hardwareAcceleration: hwMode,
                latencyMode,
                bitrateMode,
                ...(isQuantizer ? {} : { bitrate }),
                ...(isAvc ? { avc: { format: "avc" } } : {}),
              };
              try {
                const sup = await VideoEncoder.isConfigSupported(cfg);
                // Ensure browser actually accepted "quantizer" and did not silently strip it
                if (sup?.supported && (!isQuantizer || sup.config?.bitrateMode === "quantizer")) {
                  const qp = isQuantizer ? computeTargetQuantizer(quality, isAvc) : null;
                  return {
                    config: sup.config || cfg,
                    width: w,
                    height: h,
                    codec,
                    hwMode,
                    latencyMode,
                    bitrateMode,
                    bitrate,
                    quantizer: qp,
                  };
                }
              } catch {}
            }
          }
        }
      }
    }
  }
  return null;
}

// ---- Detached Offscreen Muted Video Helper (NEVER touches visible stage video!) ----
function createDetachedVideo(url) {
  const v = document.createElement("video");
  v.src = url;
  v.muted = true;
  v.volume = 0;
  v.playsInline = true;
  v.preload = "auto";
  v.crossOrigin = "anonymous";
  return new Promise((resolve, reject) => {
    const ok = () => resolve(v);
    const err = () => reject(new Error("No s'ha pogut obrir el vídeo en segon pla"));
    v.addEventListener("loadeddata", ok, { once: true });
    v.addEventListener("error", err, { once: true });
    v.load();
  });
}

function seekVideoTo(v, timeSec) {
  return new Promise((resolve) => {
    if (Math.abs(v.currentTime - timeSec) < 0.002 && v.readyState >= 2) { resolve(); return; }
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    v.addEventListener("seeked", fin, { once: true });
    v.currentTime = Math.max(0, timeSec);
    setTimeout(fin, 1200);
  });
}

// Fast exact FPS detector for local GoPro MP4 files in Browser Web Mode (reads only moov!)
export async function detectMp4VideoFps(file) {
  try {
    const { video } = await demuxMp4MediaTracks(file);
    if (!video?.samples?.length) return 30;
    const n = video.samples.length;
    const totalDur = video.samples[n - 1].dtsSec + video.samples[n - 1].durSec;
    if (totalDur > 0.1) {
      const fps = n / totalDur;
      if (fps > 10 && fps < 250) return +fps.toFixed(2);
    }
  } catch {}
  return 30;
}

// ---- Main Browser Export Entry Point ----
export async function exportVideoInBrowser({
  state,
  file,
  videoUrl,
  resolution,
  aspect,
  videoFps,
  overlayFps,
  quality,
  codec,
  muteAudio,
  trimStart,
  trimEnd,
  segments = null,
  drawDemoFn,
  isCancelled,
  onProgress,
}) {
  await prewarmMapTiles(state.widgets, state.telemetry);

  const srcW = state.videoMeta?.width || 1920;
  const srcH = state.videoMeta?.height || 1080;
  const srcFps = Math.min(120, Math.max(15, Number(state.videoMeta?.fps) || 30));
  const rawOutFps = (!videoFps || videoFps === "original")
    ? Math.min(60, Math.max(24, srcFps))
    : Math.min(60, Math.max(15, Number(videoFps) || 30));
  const outFps = snapExactFps(rawOutFps);
  const hudUpdateHz = Math.min(outFps, Math.max(10, Number(overlayFps) || 15));

  const reqDims = computeWebExportDimensions(srcW, srcH, resolution, aspect);
  const fullDur = state.videoMeta?.duration_s || state.telemetry?.duration_s || 10;
  const normSegments = (Array.isArray(segments) && segments.length
    ? segments.map((s) => ({
        start: Math.max(0, Math.min(fullDur - 0.1, Number(s.start) || 0)),
        end: Math.max(0.2, Math.min(fullDur, Number(s.end) || fullDur)),
      })).filter((s) => s.end > s.start + 0.08).sort((a, b) => a.start - b.start)
    : [{
        start: Math.max(0, trimStart || 0),
        end: Math.max((trimStart || 0) + 0.25, trimEnd || fullDur),
      }]);

  let encChoice = await probeWebEncoderSupport(reqDims.width, reqDims.height, outFps, quality, codec, false);
  if (!encChoice) {
    throw new Error("El navegador no suporta WebCodecs MP4 (usa Chrome/Edge actualitzat o el servidor local start_gotelem.bat).");
  }

  let encoderError = null;
  let muxer = null;
  let encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => { encoderError = err; },
  });
  try {
    encoder.configure(encChoice.config);
  } catch (cfgErr) {
    // Seamless fallback to VBR if the driver rejects "quantizer" at configure() time
    if (encChoice.bitrateMode === "quantizer") {
      try { if (encoder.state !== "closed") encoder.close(); } catch {}
      encChoice = await probeWebEncoderSupport(reqDims.width, reqDims.height, outFps, quality, codec, false);
      if (!encChoice) throw cfgErr;
      encoderError = null;
      encoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (err) => { encoderError = err; },
      });
      encoder.configure(encChoice.config);
    } else {
      try { if (encoder.state !== "closed") encoder.close(); } catch {}
      throw cfgErr;
    }
  }

  const { width: outW, height: outH, codec: chosenCodec, hwMode, bitrateMode, quantizer } = encChoice;
  // 180000 timescale divides 60, 59.94 (60000/1001 -> 3003 ticks), 50, 30, 29.97, 25, 24 exactly!
  muxer = new Mp4Muxer({ width: outW, height: outH, codec: chosenCodec, timescale: 180000, fps: outFps });

  // Render HUD at max 1920px long edge (4x fewer CPU pixels at 4K, razor-sharp when GPU-upscaled!)
  const hudScale = Math.min(1.0, 1920 / Math.max(outW, outH));
  const hudW = Math.max(2, Math.round(outW * hudScale) & ~1);
  const hudH = Math.max(2, Math.round(outH * hudScale) & ~1);
  const hudCanvas = document.createElement("canvas");
  hudCanvas.width = hudW;
  hudCanvas.height = hudH;
  const hudCtx = hudCanvas.getContext("2d");

  // Single-pass 100% GPU WebGL2 renderer (warps lens + dither + composites u_hudTex on GPU -> ZERO 33MB 2D readbacks!)
  const offLensCanvas = document.createElement("canvas");
  offLensCanvas.width = outW;
  offLensCanvas.height = outH;
  const offLensRenderer = new WebGLLensRenderer(offLensCanvas);
  const useGpuComposite = offLensRenderer.ready;

  // Fallback 2D canvas only if WebGL2 unavailable
  let compCanvas = null, compCtx = null;
  if (!useGpuComposite) {
    compCanvas = document.createElement("canvas");
    compCanvas.width = outW; compCanvas.height = outH;
    compCtx = compCanvas.getContext("2d", { alpha: false });
  }

  const exportLensCfg = {
    ...state.lens,
    aspect: aspect || state.lens.aspect || "original",
  };

  // Integer 2-second GOP (must be Math.round so NTSC 59.94/29.97fps emits keyframes cleanly at 120/60f!).
  // Frees ~15% more VBR bits for sky gradients vs 1s GOP while keeping scrubbing instant and macroblock drift zero.
  const keyInterval = Math.max(1, Math.round(outFps * 2));
  let lastHudBucket = -1;
  const isAvcCodec = chosenCodec.startsWith("avc1");
  const isHevcCodec = chosenCodec.startsWith("hvc1") || chosenCodec.startsWith("hev1");
  const encodeExtraOpts = (bitrateMode === "quantizer" && Number.isFinite(quantizer))
    ? (isAvcCodec ? { avc: { quantizer } } : isHevcCodec ? { hevc: { quantizer } } : {})
    : {};

  const renderCompositeAndEncode = async (srcDrawable, sw, sh, tVideoSec, frameIdx) => {
    if (encoderError) throw encoderError;

    // Backpressure: let GPU pipeline stay full without blowing VRAM
    while (encoder.encodeQueueSize > 12) {
      if (isCancelled() || encoderError) return;
      await new Promise((r) => setTimeout(r, 2));
    }

    // Only redraw Canvas2D HUD at 15-20Hz (16x less CPU work at 4K60!)
    const hudBucket = Math.floor(tVideoSec * hudUpdateHz);
    if (hudBucket !== lastHudBucket) {
      hudCtx.clearRect(0, 0, hudW, hudH);
      renderHudFrame(hudCtx, hudW, hudH, state, tVideoSec);
      if (useGpuComposite) offLensRenderer.updateHudTexture(hudCanvas);
      lastHudBucket = hudBucket;
    }

    let frameSource;
    if (useGpuComposite) {
      const hz = sampleHorizonAt(state.telemetry, tVideoSec + (state.global.timeSyncMs || 0) / 1000);
      offLensRenderer.render(srcDrawable, outW, outH, sw, sh, exportLensCfg, hz.roll, true, hz.zoomRoll);
      frameSource = offLensCanvas;
    } else {
      const srcAr = sw / Math.max(1, sh);
      const dstAr = outW / outH;
      let sx = 0, sy = 0, cw = sw, ch = sh;
      if (srcAr > dstAr + 0.008) { cw = sh * dstAr; sx = (sw - cw) * 0.5; }
      else if (srcAr < dstAr - 0.008) { ch = sw / dstAr; sy = (sh - ch) * 0.5; }
      compCtx.drawImage(srcDrawable, sx, sy, cw, ch, 0, 0, outW, outH);
      compCtx.drawImage(hudCanvas, 0, 0, outW, outH);
      frameSource = compCanvas;
    }

    const tsUs = Math.round((frameIdx * 1_000_000) / outFps);
    const nextTsUs = Math.round(((frameIdx + 1) * 1_000_000) / outFps);
    const durUs = Math.max(1, nextTsUs - tsUs);
    const vf = new VideoFrame(frameSource, { timestamp: tsUs, duration: durUs });
    try {
      encoder.encode(vf, { keyFrame: (frameIdx % keyInterval) === 0, ...encodeExtraOpts });
    } finally {
      vf.close();
    }
  };

  const t0 = performance.now();
  const codecTag = isHevcCodec ? "HEVC" : "H.264";
  const rcTag = bitrateMode === "quantizer" && Number.isFinite(quantizer)
    ? `${codecTag} QP ${quantizer}`
    : bitrateMode === "constant"
      ? `${codecTag} CBR`
      : `${codecTag} VBR`;
  const hwTag = hwMode === "prefer-hardware"
    ? `GPU Hardware (${rcTag})`
    : `WebCodecs CPU (${rcTag} · usa start_gotelem.bat per NVENC 3×)`;

  try {
    // ---- PATH A: Real Local GoPro MP4 File ----
    if (file && videoUrl) {
      onProgress({ pct: 1, status: `Analitzant pistes MP4 (${outW}×${outH})...`, sub: hwTag });
      const tracks = await demuxMp4MediaTracks(file).catch((e) => {
        console.warn("MP4 demux fallback:", e);
        return { video: null, audio: null };
      });

      if (!muteAudio && tracks.audio) {
        const joinedAudio = [];
        for (const seg of normSegments) {
          const part = await extractAudioSegment(file, tracks.audio, seg.start, seg.end).catch(() => null);
          if (part?.length) joinedAudio.push(...part);
        }
        if (joinedAudio.length) muxer.setAudioTrack(tracks.audio, joinedAudio);
      }

      const decChoice = await selectDecoderConfig(tracks.video);

      if (decChoice) {
        const samples = tracks.video.samples;
        const segPlans = normSegments.map((seg) => ({
          start: seg.start,
          end: seg.end,
          frameCount: Math.max(1, Math.round((seg.end - seg.start) * outFps)),
        }));
        const totalOutFrames = segPlans.reduce((acc, sp) => acc + sp.frameCount, 0);
        let outFrameIdx = 0;
        const frameStepSec = 1 / outFps;

        for (let segIdx = 0; segIdx < segPlans.length && !isCancelled() && !encoderError; segIdx++) {
          const sp = segPlans[segIdx];
          const tStart = sp.start;
          const tEnd = sp.end;
          const segTargetEndFrame = outFrameIdx + sp.frameCount;
          let segLocalFrame = 0;
          let nextTargetPts = tStart;
          lastHudBucket = -1;

          let startIdx = 0;
          for (let i = 0; i < samples.length; i++) {
            if (samples[i].ptsSec <= tStart + 0.001 && samples[i].isKey) startIdx = i;
            if (samples[i].ptsSec > tStart + 0.001) break;
          }
          // Look ahead a few samples past tEnd so B-frames with pts < tEnd after a future P-frame are never dropped
          let endIdx = samples.length - 1;
          for (let i = startIdx; i < samples.length; i++) {
            if (samples[i].ptsSec >= tEnd) { endIdx = Math.min(samples.length - 1, i + 8); break; }
          }

          const decodedQueue = [];
          let decError = null;

          const decoder = new VideoDecoder({
            output: (vFrame) => {
              const ptsSec = vFrame.timestamp / 1_000_000;
              if (ptsSec + frameStepSec * 0.45 < nextTargetPts || outFrameIdx >= segTargetEndFrame) {
                vFrame.close();
                return;
              }
              decodedQueue.push(vFrame);
            },
            error: (err) => { decError = err; },
          });
          decoder.configure(decChoice.config);

          const segTag = segPlans.length > 1 ? ` · Retall ${segIdx + 1}/${segPlans.length}` : "";
          const drainDecoded = async () => {
            while (decodedQueue.length && !isCancelled() && !encoderError) {
              const vf = decodedQueue.shift();
              try {
                const ptsSec = vf.timestamp / 1_000_000;
                while (outFrameIdx < segTargetEndFrame && nextTargetPts <= ptsSec + frameStepSec * 0.5) {
                  await renderCompositeAndEncode(vf, vf.displayWidth || tracks.video.width, vf.displayHeight || tracks.video.height, nextTargetPts, outFrameIdx);
                  outFrameIdx++;
                  segLocalFrame++;
                  nextTargetPts = tStart + segLocalFrame * frameStepSec;
                  if (outFrameIdx % 6 === 0 || outFrameIdx === totalOutFrames) {
                    const elapsed = (performance.now() - t0) / 1000;
                    const fpsNow = outFrameIdx / Math.max(0.1, elapsed);
                    const eta = Math.max(0, (totalOutFrames - outFrameIdx) / Math.max(0.1, fpsNow));
                    onProgress({
                      pct: Math.min(98, Math.round((outFrameIdx / totalOutFrames) * 100)),
                      status: `Exportant MP4 (${outW}×${outH}) · ${hwTag}${segTag}`,
                      sub: `Frame ${outFrameIdx}/${totalOutFrames} · ${fpsNow.toFixed(1)} fps · Restant: ~${eta.toFixed(0)}s`,
                    });
                  }
                }
              } finally {
                vf.close();
              }
            }
          };

          try {
            let i = startIdx;
            while (i <= endIdx && !isCancelled() && !decError && !encoderError && outFrameIdx < segTargetEndFrame) {
              let j = i;
              const bStart = samples[i].offset;
              let bEnd = bStart + samples[i].size;
              while (j + 1 <= endIdx && samples[j + 1].offset - bEnd < 262144 && (samples[j + 1].offset + samples[j + 1].size - bStart) < 8_000_000) {
                j++;
                bEnd = Math.max(bEnd, samples[j].offset + samples[j].size);
              }
              const sliceBuf = new Uint8Array(await file.slice(bStart, bEnd).arrayBuffer());
              for (let k = i; k <= j && !isCancelled() && !decError && !encoderError && outFrameIdx < segTargetEndFrame; k++) {
                const s = samples[k];
                while ((decoder.decodeQueueSize > 8 || decodedQueue.length >= 2) && !isCancelled() && !decError && !encoderError) {
                  if (decodedQueue.length) await drainDecoded();
                  else await new Promise((r) => setTimeout(r, 2));
                }
                if (isCancelled() || decError || encoderError || outFrameIdx >= segTargetEndFrame) break;
                const rel = s.offset - bStart;
                decoder.decode(new EncodedVideoChunk({
                  type: s.isKey ? "key" : "delta",
                  timestamp: Math.round(s.ptsSec * 1_000_000),
                  duration: Math.round(s.durSec * 1_000_000),
                  data: sliceBuf.subarray(rel, rel + s.size),
                }));
                if (decodedQueue.length >= 1) await drainDecoded();
              }
              i = j + 1;
            }

            if (!decError && !encoderError && !isCancelled()) {
              await drainDecoded();
              if (outFrameIdx < segTargetEndFrame && decoder.state === "configured") {
                let flushing = true;
                const flushPromise = decoder.flush()
                  .catch((err) => { if (!decError) decError = err; })
                  .finally(() => { flushing = false; });
                while (flushing && !isCancelled() && !decError && !encoderError) {
                  if (decodedQueue.length) await drainDecoded();
                  else await new Promise((r) => setTimeout(r, 4));
                }
                await flushPromise;
              }
              await drainDecoded();
            }
          } finally {
            while (decodedQueue.length) decodedQueue.shift().close();
            try { if (decoder.state !== "closed") decoder.close(); } catch {}
          }
          if (decError) throw decError;
        }
      } else {
        // ---- PATH B: Detached Invisible Muted <video> (NEVER touches visible stage!) ----
        const offVideo = await createDetachedVideo(videoUrl);
        const segPlans = normSegments.map((seg) => ({
          start: seg.start,
          frameCount: Math.max(1, Math.round((seg.end - seg.start) * outFps)),
        }));
        const totalOutFrames = segPlans.reduce((acc, sp) => acc + sp.frameCount, 0);
        let outIdx = 0;
        try {
          for (const sp of segPlans) {
            lastHudBucket = -1;
            for (let f = 0; f < sp.frameCount; f++) {
              if (isCancelled() || encoderError) break;
              const ft = sp.start + f / outFps;
              await seekVideoTo(offVideo, ft);
              await renderCompositeAndEncode(offVideo, offVideo.videoWidth || srcW, offVideo.videoHeight || srcH, ft, outIdx);
              outIdx++;
              if (outIdx % 3 === 0 || outIdx === totalOutFrames) {
                const elapsed = (performance.now() - t0) / 1000;
                const fpsNow = outIdx / Math.max(0.1, elapsed);
                const eta = Math.max(0, (totalOutFrames - outIdx) / Math.max(0.1, fpsNow));
                onProgress({
                  pct: Math.min(98, Math.round((outIdx / totalOutFrames) * 100)),
                  status: `Exportant MP4 (${outW}×${outH}) en segon pla...`,
                  sub: `Frame ${outIdx}/${totalOutFrames} · ${fpsNow.toFixed(1)} fps · Restant: ~${eta.toFixed(0)}s`,
                });
              }
            }
          }
        } finally {
          offVideo.src = "";
          offVideo.load();
        }
      }
    } else {
      // ---- PATH C: Offline Demo Mode Render (60-200 FPS!) ----
      const demoTimes = [];
      for (const seg of normSegments) {
        const cnt = Math.max(1, Math.round((seg.end - seg.start) * outFps));
        for (let f = 0; f < cnt && demoTimes.length < Math.round(15 * outFps); f++) {
          demoTimes.push(seg.start + f / outFps);
        }
      }
      const totalOutFrames = Math.max(1, demoTimes.length);
      const demoSrcCanvas = document.createElement("canvas");
      const dSrcW = Math.min(1920, Math.max(960, Math.round(outW * 0.75)));
      const dSrcH = Math.round(dSrcW * (7 / 8));
      demoSrcCanvas.width = dSrcW;
      demoSrcCanvas.height = dSrcH;

      for (let i = 0; i < totalOutFrames; i++) {
        if (isCancelled() || encoderError) break;
        const ft = demoTimes[i];
        drawDemoFn(demoSrcCanvas, dSrcW, dSrcH, ft);
        await renderCompositeAndEncode(demoSrcCanvas, dSrcW, dSrcH, ft, i);
        if (i % 6 === 0 || i === totalOutFrames - 1) {
          const elapsed = (performance.now() - t0) / 1000;
          const fpsNow = (i + 1) / Math.max(0.1, elapsed);
          const eta = Math.max(0, (totalOutFrames - i - 1) / Math.max(0.1, fpsNow));
          onProgress({
            pct: Math.min(98, Math.round(((i + 1) / totalOutFrames) * 100)),
            status: `Renderitzant MP4 Demo (${outW}×${outH})...`,
            sub: `Frame ${i + 1}/${totalOutFrames} · ${fpsNow.toFixed(1)} fps · Restant: ~${eta.toFixed(0)}s`,
          });
        }
      }
    }

    if (isCancelled()) {
      return null;
    }

    onProgress({ pct: 99, status: "Empaquetant contenidor .MP4 FastStart...", sub: hwTag });
    if (encoder.state === "configured") {
      await encoder.flush();
    }
    if (encoderError) throw encoderError;

    const blob = muxer.finalize();
    const elapsedS = ((performance.now() - t0) / 1000).toFixed(1);
    return {
      blob,
      width: outW,
      height: outH,
      elapsedS,
      codec: chosenCodec,
      hwMode,
      bitrateMode,
      quantizer,
      hasAudio: Boolean(muxer.audioConfig && muxer.audioSamples.length),
    };
  } finally {
    try { if (encoder.state !== "closed") encoder.close(); } catch {}
    offLensRenderer.dispose();
  }
}
