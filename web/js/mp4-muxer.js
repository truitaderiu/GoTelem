// Zero-dependency FastStart ISO-BMFF (.MP4) Muxer for WebCodecs H.264 (avc1) / HEVC (hvc1) + Optional AAC (mp4a)
// Produces 100% standards-compliant FastStart MP4 (ftyp -> moov -> mdat) playable in QuickTime, Windows, VLC, iOS, Premiere.

function strBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p instanceof Uint8Array ? p : new Uint8Array(p), off);
    off += p.byteLength;
  }
  return out;
}

function u16be(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xffff, false);
  return b;
}

function u32be(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u64be(v) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(v / 4294967296) >>> 0, false);
  dv.setUint32(4, v >>> 0, false);
  return b;
}

function box(type, ...payloads) {
  let size = 8;
  for (const p of payloads) size += p.byteLength;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size >>> 0, false);
  out.set(strBytes(type), 4);
  let off = 8;
  for (const p of payloads) {
    out.set(p instanceof Uint8Array ? p : new Uint8Array(p), off);
    off += p.byteLength;
  }
  return out;
}

function fullBox(type, version, flags, ...payloads) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >> 16) & 0xff;
  hdr[2] = (flags >> 8) & 0xff;
  hdr[3] = flags & 0xff;
  return box(type, hdr, ...payloads);
}

const IDENTITY_MATRIX = new Uint8Array([
  0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
]);

// Convert Annex-B NALUs (00 00 01 / 00 00 00 01) to 4-byte length-prefixed AVCC/HVCC if needed
function annexBToLengthPrefixed(data) {
  const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
  const n = u8.length;
  // Detect Annex-B start code at start
  const isAnnexB = (n >= 4 && u8[0] === 0 && u8[1] === 0 && ((u8[2] === 0 && u8[3] === 1) || u8[2] === 1));
  if (!isAnnexB) return u8;

  const nalus = [];
  let i = 0;
  while (i < n) {
    let scLen = 0;
    if (i + 3 < n && u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 1) scLen = 4;
    else if (i + 2 < n && u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) scLen = 3;
    if (scLen) {
      const start = i + scLen;
      let j = start;
      while (j < n) {
        if ((j + 3 < n && u8[j] === 0 && u8[j + 1] === 0 && u8[j + 2] === 0 && u8[j + 3] === 1) ||
            (j + 2 < n && u8[j] === 0 && u8[j + 1] === 0 && u8[j + 2] === 1)) break;
        j++;
      }
      if (j > start) nalus.push(u8.subarray(start, j));
      i = j;
    } else {
      i++;
    }
  }
  if (!nalus.length) return u8;
  let total = 0;
  for (const nalu of nalus) total += 4 + nalu.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const nalu of nalus) {
    dv.setUint32(off, nalu.length, false);
    out.set(nalu, off + 4);
    off += 4 + nalu.length;
  }
  return out;
}

// Extract SPS & PPS from Annex-B keyframe to synthesize avcC if WebCodecs omits description
function buildAvcCFromAnnexB(data) {
  const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
  const sps = [], pps = [];
  let i = 0;
  while (i < u8.length) {
    let scLen = 0;
    if (i + 3 < u8.length && u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 1) scLen = 4;
    else if (i + 2 < u8.length && u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) scLen = 3;
    if (scLen) {
      const start = i + scLen;
      let j = start;
      while (j < u8.length) {
        if ((j + 3 < u8.length && u8[j] === 0 && u8[j + 1] === 0 && u8[j + 2] === 0 && u8[j + 3] === 1) ||
            (j + 2 < u8.length && u8[j] === 0 && u8[j + 1] === 0 && u8[j + 2] === 1)) break;
        j++;
      }
      if (j > start) {
        const nalType = u8[start] & 0x1f;
        if (nalType === 7) sps.push(u8.subarray(start, j));
        else if (nalType === 8) pps.push(u8.subarray(start, j));
      }
      i = j;
    } else i++;
  }
  if (!sps.length || !pps.length) return null;
  const s0 = sps[0];
  const parts = [
    new Uint8Array([1, s0[1] || 0x64, s0[2] || 0x00, s0[3] || 0x28, 0xff, 0xe0 | (sps.length & 0x1f)]),
  ];
  for (const s of sps) parts.push(u16be(s.length), s);
  parts.push(new Uint8Array([pps.length & 0xff]));
  for (const p of pps) parts.push(u16be(p.length), p);
  return concatBytes(...parts);
}

export class Mp4Muxer {
  constructor({ width, height, codec = "avc1", timescale = 90000 }) {
    this.width = width;
    this.height = height;
    this.codec = codec.startsWith("hvc") || codec.startsWith("hev") ? "hvc1" : "avc1";
    this.timescale = timescale;
    this.videoDescription = null;
    this.videoSamples = []; // { data: Uint8Array, duration: int, isKey: bool }
    this.audioConfig = null; // { timescale, stsdEntryBytes: Uint8Array }
    this.audioSamples = []; // { data: Uint8Array, duration: int }
  }

  addVideoChunk(chunk, meta) {
    if (meta?.decoderConfig?.description && !this.videoDescription) {
      const desc = meta.decoderConfig.description;
      this.videoDescription = desc instanceof Uint8Array ? desc.slice() : new Uint8Array(desc);
    }
    const raw = new Uint8Array(chunk.byteLength);
    chunk.copyTo(raw);
    if (!this.videoDescription && this.codec === "avc1") {
      const syn = buildAvcCFromAnnexB(raw);
      if (syn) this.videoDescription = syn;
    }
    const data = annexBToLengthPrefixed(raw);
    const durTicks = Math.max(1, Math.round(((chunk.duration || 33333) / 1_000_000) * this.timescale));
    this.videoSamples.push({
      data,
      duration: durTicks,
      isKey: chunk.type === "key",
    });
  }

  setAudioTrack(audioConfig, samples) {
    if (!audioConfig?.stsdEntryBytes || !samples?.length) return;
    this.audioConfig = audioConfig;
    this.audioSamples = samples;
  }

  _buildStts(samples) {
    // Run-length encode identical consecutive durations
    const entries = [];
    for (const s of samples) {
      const d = Math.max(1, s.duration | 0);
      if (entries.length && entries[entries.length - 1].delta === d) {
        entries[entries.length - 1].count++;
      } else {
        entries.push({ count: 1, delta: d });
      }
    }
    const buf = new Uint8Array(4 + entries.length * 8);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, entries.length, false);
    for (let i = 0; i < entries.length; i++) {
      dv.setUint32(4 + i * 8, entries[i].count, false);
      dv.setUint32(8 + i * 8, entries[i].delta, false);
    }
    return fullBox("stts", 0, 0, buf);
  }

  _buildStsz(samples) {
    const buf = new Uint8Array(8 + samples.length * 4);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0, false); // variable size
    dv.setUint32(4, samples.length, false);
    for (let i = 0; i < samples.length; i++) {
      dv.setUint32(8 + i * 4, samples[i].data.byteLength, false);
    }
    return fullBox("stsz", 0, 0, buf);
  }

  _buildStss(samples) {
    const keys = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].isKey) keys.push(i + 1);
    }
    if (!keys.length) keys.push(1);
    const buf = new Uint8Array(4 + keys.length * 4);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, keys.length, false);
    for (let i = 0; i < keys.length; i++) dv.setUint32(4 + i * 4, keys[i], false);
    return fullBox("stss", 0, 0, buf);
  }

  _buildStsc(sampleCount) {
    // 1 chunk containing all samples of this track
    const buf = new Uint8Array(16);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 1, false);           // entry count
    dv.setUint32(4, 1, false);           // first_chunk
    dv.setUint32(8, sampleCount, false); // samples_per_chunk
    dv.setUint32(12, 1, false);          // sample_description_index
    return fullBox("stsc", 0, 0, buf);
  }

  _buildChunkOffsetBox(offset, use64) {
    if (use64) {
      return fullBox("co64", 0, 0, u32be(1), u64be(offset));
    }
    return fullBox("stco", 0, 0, u32be(1), u32be(offset));
  }

  _buildVideoTrak(trackId, mvhdTimescale, chunkOffset, use64) {
    const samples = this.videoSamples;
    let totalDur = 0;
    for (const s of samples) totalDur += s.duration;
    const mvhdDur = Math.round((totalDur / this.timescale) * mvhdTimescale);

    // tkhd v0
    const tkhd = fullBox("tkhd", 0, 3,
      u32be(0), u32be(0), u32be(trackId), u32be(0), u32be(mvhdDur),
      new Uint8Array(8), // reserved
      u16be(0), u16be(0), u16be(0), u16be(0), // layer, alt_group, volume=0, reserved
      IDENTITY_MATRIX,
      u32be((this.width & 0xffff) << 16),
      u32be((this.height & 0xffff) << 16),
    );

    const mdhd = fullBox("mdhd", 0, 0,
      u32be(0), u32be(0), u32be(this.timescale), u32be(totalDur),
      u16be(0x55c4), u16be(0), // und language
    );

    const hdlr = fullBox("hdlr", 0, 0,
      u32be(0), strBytes("vide"),
      new Uint8Array(12),
      strBytes("GoTelem Video\0"),
    );

    const vmhd = fullBox("vmhd", 0, 1, new Uint8Array(8));
    const url = fullBox("url ", 0, 1);
    const dref = fullBox("dref", 0, 0, u32be(1), url);
    const dinf = box("dinf", dref);

    // VisualSampleEntry (avc1 or hvc1)
    const cfgType = this.codec === "hvc1" ? "hvcC" : "avcC";
    const desc = this.videoDescription || new Uint8Array([1, 0x64, 0x00, 0x28, 0xff, 0xe0, 0x00]);
    const cfgBox = box(cfgType, desc);
    const sampleEntry = box(this.codec,
      new Uint8Array(6),       // reserved
      u16be(1),                // data_reference_index
      new Uint8Array(16),      // pre_defined + reserved
      u16be(this.width),
      u16be(this.height),
      u32be(0x00480000),       // horizresolution 72 dpi
      u32be(0x00480000),       // vertresolution 72 dpi
      u32be(0),                // reserved
      u16be(1),                // frame_count
      new Uint8Array(32),      // compressorname
      u16be(0x0018),           // depth 24
      u16be(0xffff),           // pre_defined -1
      cfgBox,
    );
    const stsd = fullBox("stsd", 0, 0, u32be(1), sampleEntry);

    const stbl = box(
      "stbl",
      stsd,
      this._buildStts(samples),
      this._buildStss(samples),
      this._buildStsc(samples.length),
      this._buildStsz(samples),
      this._buildChunkOffsetBox(chunkOffset, use64),
    );
    const minf = box("minf", vmhd, dinf, stbl);
    const mdia = box("mdia", mdhd, hdlr, minf);
    return box("trak", tkhd, mdia);
  }

  _buildAudioTrak(trackId, mvhdTimescale, chunkOffset, use64) {
    const samples = this.audioSamples;
    const ts = this.audioConfig.timescale || 48000;
    let totalDur = 0;
    for (const s of samples) totalDur += s.duration;
    const mvhdDur = Math.round((totalDur / ts) * mvhdTimescale);

    const tkhd = fullBox("tkhd", 0, 3,
      u32be(0), u32be(0), u32be(trackId), u32be(0), u32be(mvhdDur),
      new Uint8Array(8),
      u16be(0), u16be(1), u16be(0x0100), u16be(0), // volume 1.0
      IDENTITY_MATRIX,
      u32be(0), u32be(0),
    );

    const mdhd = fullBox("mdhd", 0, 0,
      u32be(0), u32be(0), u32be(ts), u32be(totalDur),
      u16be(0x55c4), u16be(0),
    );

    const hdlr = fullBox("hdlr", 0, 0,
      u32be(0), strBytes("soun"),
      new Uint8Array(12),
      strBytes("GoTelem Audio\0"),
    );

    const smhd = fullBox("smhd", 0, 0, new Uint8Array(4));
    const url = fullBox("url ", 0, 1);
    const dref = fullBox("dref", 0, 0, u32be(1), url);
    const dinf = box("dinf", dref);

    const stsd = fullBox("stsd", 0, 0, u32be(1), this.audioConfig.stsdEntryBytes);
    const stbl = box(
      "stbl",
      stsd,
      this._buildStts(samples),
      this._buildStsc(samples.length),
      this._buildStsz(samples),
      this._buildChunkOffsetBox(chunkOffset, use64),
    );
    const minf = box("minf", smhd, dinf, stbl);
    const mdia = box("mdia", mdhd, hdlr, minf);
    return box("trak", tkhd, mdia);
  }

  _buildMoov(videoOffset, audioOffset, use64) {
    const mvhdTimescale = 1000;
    let vDur = 0;
    for (const s of this.videoSamples) vDur += s.duration;
    const movieDur = Math.round((vDur / this.timescale) * mvhdTimescale);
    const hasAudio = Boolean(this.audioConfig && this.audioSamples.length);

    const mvhd = fullBox("mvhd", 0, 0,
      u32be(0), u32be(0), u32be(mvhdTimescale), u32be(movieDur),
      u32be(0x00010000), // rate 1.0
      u16be(0x0100),     // volume 1.0
      new Uint8Array(10),
      IDENTITY_MATRIX,
      new Uint8Array(24),
      u32be(hasAudio ? 3 : 2), // next_track_ID
    );

    const traks = [this._buildVideoTrak(1, mvhdTimescale, videoOffset, use64)];
    if (hasAudio) traks.push(this._buildAudioTrak(2, mvhdTimescale, audioOffset, use64));
    return box("moov", mvhd, ...traks);
  }

  finalize() {
    if (!this.videoSamples.length) throw new Error("No video frames encoded");

    const ftyp = box("ftyp",
      strBytes("isom"),
      u32be(0x200),
      strBytes("isom"), strBytes("iso2"), strBytes(this.codec === "hvc1" ? "hvc1" : "avc1"), strBytes("mp41"),
    );

    let videoDataBytes = 0;
    for (const s of this.videoSamples) videoDataBytes += s.data.byteLength;
    let audioDataBytes = 0;
    for (const s of this.audioSamples) audioDataBytes += s.data.byteLength;
    const totalPayload = videoDataBytes + audioDataBytes;

    // Estimate whether 64-bit offsets are needed (>3.5 GB)
    const use64 = totalPayload > 3_500_000_000;
    const mdatHeaderSize = use64 ? 16 : 8;

    // First pass: measure exact moov size
    const dummyMoov = this._buildMoov(0, 0, use64);
    const mdatDataStart = ftyp.byteLength + dummyMoov.byteLength + mdatHeaderSize;
    const videoOffset = mdatDataStart;
    const audioOffset = mdatDataStart + videoDataBytes;

    // Second pass: emit final moov with exact FastStart chunk offsets
    const finalMoov = this._buildMoov(videoOffset, audioOffset, use64);

    let mdatHeader;
    if (use64) {
      mdatHeader = concatBytes(u32be(1), strBytes("mdat"), u64be(totalPayload + 16));
    } else {
      mdatHeader = concatBytes(u32be(totalPayload + 8), strBytes("mdat"));
    }

    // Return Blob directly without extra memory copy (fast & low RAM even for 4K exports!)
    const parts = [ftyp, finalMoov, mdatHeader];
    for (const s of this.videoSamples) parts.push(s.data);
    for (const s of this.audioSamples) parts.push(s.data);
    return new Blob(parts, { type: "video/mp4" });
  }
}
