// Browser-side MP4 assembler. Takes fragmented-MP4 pieces (init + moof/mdat) and/or raw AAC (ADTS)
// from one or more sources and writes ONE progressive, seekable MP4 (audio+video merged).
// No ffmpeg. Sample bytes are streamed straight to the sink; only the sample tables stay in memory.
import { concat } from "./util.js";

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const cc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const enc = new TextEncoder();

function* boxes(b, start = 0, end = b.length) {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o), hdr = 8; const type = cc(b, o + 4);
    if (size === 1) { size = u64(b, o + 8); hdr = 16; } else if (size === 0) size = end - o;
    if (size < hdr) return;
    const e = Math.min(o + size, end);
    yield { type, start: o, hdr, body: o + hdr, end: e };
    o += size;
  }
}
const find = (b, bx, type) => { for (const c of boxes(b, bx.body, bx.end)) if (c.type === type) return c; return null; };
const all = (b, bx, type) => [...boxes(b, bx.body, bx.end)].filter(c => c.type === type);
const raw = (b, bx) => b.slice(bx.start, bx.end);

const mk = (type, ...parts) => {
  const body = concat(parts), out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length); out.set(enc.encode(type), 4); out.set(body, 8); return out;
};
const full = (type, ver, flags, ...parts) => mk(type, new Uint8Array([ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
const U32 = (...v) => { const o = new Uint8Array(v.length * 4), d = new DataView(o.buffer); v.forEach((x, i) => d.setUint32(i * 4, x >>> 0)); return o; };
const I32 = (...v) => { const o = new Uint8Array(v.length * 4), d = new DataView(o.buffer); v.forEach((x, i) => d.setInt32(i * 4, x)); return o; };
const U32A = a => { const o = new Uint8Array(a.length * 4), d = new DataView(o.buffer); for (let i = 0; i < a.length; i++) d.setUint32(i * 4, a[i] >>> 0); return o; };
const U16 = (...v) => { const o = new Uint8Array(v.length * 2), d = new DataView(o.buffer); v.forEach((x, i) => d.setUint16(i * 2, x)); return o; };
const U64 = x => U32(Math.floor(x / 4294967296), x >>> 0);
const MATRIX = U32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// ---------------------------------------------------------------- ADTS (raw AAC) → track description
export function adtsToTrack(bytes) {
  let o = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) o = 10 + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const frames = []; let info = null;
  while (o + 7 <= bytes.length) {
    if (bytes[o] !== 0xff || (bytes[o + 1] & 0xf0) !== 0xf0) { o++; continue; }
    const prot = bytes[o + 1] & 1, obj = ((bytes[o + 2] >> 6) & 3) + 1, fi = (bytes[o + 2] >> 2) & 15;
    const ch = ((bytes[o + 2] & 1) << 2) | (bytes[o + 3] >> 6);
    const len = ((bytes[o + 3] & 3) << 11) | (bytes[o + 4] << 3) | (bytes[o + 5] >> 5), hdr = prot ? 7 : 9;
    if (len < hdr || o + len > bytes.length) break;
    if (!info) info = { obj, fi, ch, rate: rates[fi] || 44100 };
    frames.push([o + hdr, o + len]); o += len;
  }
  return { info, frames };
}
function aacStsd({ obj, fi, ch, rate }) {
  const asc = new Uint8Array([(obj << 3) | (fi >> 1), ((fi & 1) << 7) | (ch << 3)]);
  const esds = full("esds", 0, 0, new Uint8Array([
    0x03, 23 + asc.length, 0, 1, 0,
    0x04, 15 + asc.length, 0x40, 0x15, ...new Uint8Array(11),
    0x05, asc.length, ...asc, 0x06, 1, 2]));
  const entry = mk("mp4a", new Uint8Array(6), U16(1), new Uint8Array(8), U16(ch || 2, 16, 0, 0), U32(rate * 65536), esds);
  return full("stsd", 0, 0, U32(1), entry);
}

// ---------------------------------------------------------------- muxer
export class Mp4Muxer {
  constructor(sink) { this.sink = sink; this.pos = 0; this.tracks = []; this.src = new Map(); this.mdatStart = 0; }

  async start() {
    const ftyp = mk("ftyp", enc.encode("isom"), U32(512), enc.encode("isomiso2avc1mp41"));
    const mdat = new Uint8Array(16); mdat.set(U32(1, 0), 0); mdat.set(enc.encode("mdat"), 4); // 64-bit size, patched in finish()
    mdat.set(U32(0, 0), 8);
    this.mdatStart = ftyp.length;
    await this._w(concat([ftyp, mdat]));
  }
  async _w(u8) { await this.sink.write(u8); this.pos += u8.length; }

  _newTrack(t) {
    Object.assign(t, { id: this.tracks.length + 1, durs: [], sizes: [], cts: [], sync: [], chunks: [], n: 0, firstDts: null, minCts: Infinity, negCts: false, anyCts: false });
    this.tracks.push(t); return t;
  }
  // Register tracks described by an fMP4 init segment (ftyp+moov).
  addInit(srcKey, init) {
    if (this.src.has(srcKey)) return;
    const moov = [...boxes(init)].find(b => b.type === "moov"); if (!moov) throw new Error("Init segment has no moov box.");
    const trex = new Map();
    const mvex = find(init, moov, "mvex");
    if (mvex) for (const t of all(init, mvex, "trex")) trex.set(u32(init, t.body + 4), { dur: u32(init, t.body + 12), size: u32(init, t.body + 16), flags: u32(init, t.body + 20) });
    const map = new Map();
    for (const trak of all(init, moov, "trak")) {
      const tkhd = find(init, trak, "tkhd"), mdia = find(init, trak, "mdia"); if (!tkhd || !mdia) continue;
      const v = init[tkhd.body];
      const srcId = u32(init, tkhd.body + (v ? 20 : 12));
      const mdhd = find(init, mdia, "mdhd"), hdlr = find(init, mdia, "hdlr"), minf = find(init, mdia, "minf");
      const mv = init[mdhd.body];
      const handler = cc(init, hdlr.body + 8);
      if (handler !== "vide" && handler !== "soun") continue; // skip subtitles/metadata tracks
      const stbl = find(init, minf, "stbl"), stsd = find(init, stbl, "stsd");
      const hd = find(init, minf, handler === "vide" ? "vmhd" : "smhd"), dinf = find(init, minf, "dinf");
      const t = this._newTrack({
        handler, timescale: u32(init, mdhd.body + (mv ? 20 : 12)), lang: init.slice(mdhd.body + (mv ? 32 : 20), mdhd.body + (mv ? 34 : 22)),
        wh: init.slice(tkhd.end - 8, tkhd.end), hdlr: raw(init, hdlr), mhd: hd ? raw(init, hd) : null, dinf: dinf ? raw(init, dinf) : null,
        stsd: raw(init, stsd), trex: trex.get(srcId) || { dur: 0, size: 0, flags: 0 },
      });
      map.set(srcId, t);
    }
    if (!map.size) throw new Error("No audio/video tracks found in init segment.");
    this.src.set(srcKey, map);
  }
  // Register an AAC (ADTS) audio track; returns the track.
  addAacTrack(info) {
    return this._newTrack({ handler: "soun", timescale: info.rate, lang: U16(0x55c4), wh: new Uint8Array(8), hdlr: null, mhd: null, dinf: null, stsd: aacStsd(info), trex: null });
  }
  async addAdts(track, bytes) {
    const { frames } = adtsToTrack(bytes); if (!frames.length) return;
    if (track.firstDts === null) track.firstDts = 0;
    const parts = frames.map(([a, b]) => bytes.subarray(a, b));
    const data = concat(parts); track.chunks.push({ off: this.pos, n: frames.length });
    for (const p of parts) { track.durs.push(1024); track.sizes.push(p.length); track.cts.push(0); track.n++; }
    await this._w(data);
  }

  async addFragment(srcKey, buf) {
    const map = this.src.get(srcKey); if (!map) throw new Error("Fragment arrived before init segment.");
    for (const moof of boxes(buf)) {
      if (moof.type !== "moof") continue;
      let first = true, prevEnd = moof.start;
      for (const traf of all(buf, moof, "traf")) {
        const tfhd = find(buf, traf, "tfhd"); if (!tfhd) continue;
        const tf = u32(buf, tfhd.body) & 0xffffff, id = u32(buf, tfhd.body + 4); let p = tfhd.body + 8;
        const t = map.get(id); // unknown track (subtitles etc.) → ignore
        if (tf & 1) p += 8; if (tf & 2) p += 4;
        const tr = t?.trex || {};
        const dDur = tf & 8 ? u32(buf, p) : tr.dur; if (tf & 8) p += 4;
        const dSize = tf & 0x10 ? u32(buf, p) : tr.size; if (tf & 0x10) p += 4;
        const dFlags = tf & 0x20 ? u32(buf, p) : tr.flags;
        const base = (tf & 0x20000) ? moof.start : (first ? moof.start : prevEnd); first = false;
        const tfdt = find(buf, traf, "tfdt");
        if (t && t.firstDts === null) t.firstDts = tfdt ? (buf[tfdt.body] ? u64(buf, tfdt.body + 4) : u32(buf, tfdt.body + 4)) : 0;
        let cursor = base;
        for (const trun of all(buf, traf, "trun")) {
          const ver = buf[trun.body], f = u32(buf, trun.body) & 0xffffff; let q = trun.body + 4;
          const count = u32(buf, q); q += 4;
          let off; if (f & 1) { off = i32(buf, q); q += 4; }
          let firstFlags; if (f & 4) { firstFlags = u32(buf, q); q += 4; }
          const start = off !== undefined ? base + off : cursor;
          let total = 0;
          for (let i = 0; i < count; i++) {
            const dur = f & 0x100 ? u32(buf, q) : dDur; if (f & 0x100) q += 4;
            const size = f & 0x200 ? u32(buf, q) : dSize; if (f & 0x200) q += 4;
            let fl = dFlags; if (f & 0x400) { fl = u32(buf, q); q += 4; } else if (i === 0 && firstFlags !== undefined) fl = firstFlags;
            let cts = 0; if (f & 0x800) { cts = ver ? i32(buf, q) : u32(buf, q); q += 4; }
            total += size; cursor = start + total;
            if (!t) continue;
            t.durs.push(dur); t.sizes.push(size); t.cts.push(cts);
            if (cts) { t.anyCts = true; if (cts < 0) t.negCts = true; }
            if (t.n < 64 && cts < t.minCts) t.minCts = cts;
            if (!((fl >> 16) & 1)) t.sync.push(t.n + 1);
            t.n++;
          }
          if (start + total > buf.length) throw new Error("Corrupt media segment (truncated).");
          if (t && total) { t.chunks.push({ off: this.pos, n: count }); await this._w(buf.subarray(start, start + total)); }
        }
        prevEnd = cursor;
      }
    }
  }

  async finish() {
    const tracks = this.tracks.filter(t => t.n > 0);
    if (!tracks.length) throw new Error("No media samples were downloaded.");
    const MT = 1000, now = 0;
    // timeline: put earliest presentation time at 0, keep A/V offset via empty edits
    for (const t of tracks) {
      t.minC = Number.isFinite(t.minCts) ? Math.max(0, t.minCts) : 0;
      t.total = t.durs.reduce((a, b) => a + b, 0);
      t.pts0 = ((t.firstDts || 0) + t.minC) / t.timescale;
    }
    const T0 = Math.min(...tracks.map(t => t.pts0));
    let movieDur = 0;
    const traks = tracks.map(t => {
      const delay = Math.round((t.pts0 - T0) * MT), body = Math.round((t.total - t.minC) / t.timescale * MT);
      const edits = []; if (delay > 0) edits.push([delay, -1]); edits.push([body, t.minC]);
      const dur = delay + body; movieDur = Math.max(movieDur, dur);
      const isV = t.handler === "vide";
      const tkhd = full("tkhd", 0, 3, U32(now, now, t.id, 0, dur), new Uint8Array(8), U16(0, 0, isV ? 0 : 0x100, 0), MATRIX, t.wh.length === 8 ? t.wh : new Uint8Array(8));
      const elst = full("elst", 0, 0, U32(edits.length), ...edits.map(([d, m]) => concat([U32(d), I32(m), U32(0x10000)])));
      const big = t.total > 0xffffffff;
      const mdhd = big ? full("mdhd", 1, 0, U64(0), U64(0), U32(t.timescale), U64(t.total), t.lang, U16(0))
        : full("mdhd", 0, 0, U32(now, now, t.timescale, t.total), t.lang, U16(0));
      const hdlr = t.hdlr || full("hdlr", 0, 0, U32(0), enc.encode(isV ? "vide" : "soun"), new Uint8Array(12), enc.encode(isV ? "VideoHandler\0" : "SoundHandler\0"));
      const mhd = t.mhd || (isV ? full("vmhd", 0, 1, U16(0, 0, 0, 0)) : full("smhd", 0, 0, U16(0, 0)));
      const dinf = t.dinf || mk("dinf", full("dref", 0, 0, U32(1), full("url ", 0, 1)));
      // sample tables
      const rle = (arr, same = (a, b) => a === b) => { const r = []; for (const v of arr) { const l = r[r.length - 1]; if (l && same(l[1], v)) l[0]++; else r.push([1, v]); } return r; };
      const stts = full("stts", 0, 0, (a => { const r = rle(t.durs); return concat([U32(r.length), ...r.map(([c, d]) => U32(c, d))]); })());
      let ctts = null;
      if (t.anyCts) { const r = rle(t.cts); ctts = full("ctts", t.negCts ? 1 : 0, 0, U32(r.length), ...r.map(([c, d]) => concat([U32(c), I32(d)]))); }
      let stss = null;
      if (isV && t.sync.length && t.sync.length < t.n) stss = full("stss", 0, 0, U32(t.sync.length), U32A(t.sync));
      const spc = []; let lastN = -1, ci = 0;
      for (const c of t.chunks) { ci++; if (c.n !== lastN) { spc.push([ci, c.n]); lastN = c.n; } }
      const stsc = full("stsc", 0, 0, U32(spc.length), ...spc.map(([a, b]) => U32(a, b, 1)));
      const stsz = full("stsz", 0, 0, U32(0, t.n), U32A(t.sizes));
      const co64 = this.pos > 0xfffffff0;
      const stco = co64 ? full("co64", 0, 0, U32(t.chunks.length), ...t.chunks.map(c => U64(c.off))) : full("stco", 0, 0, U32(t.chunks.length), U32A(t.chunks.map(c => c.off)));
      const stbl = mk("stbl", t.stsd, stts, ...(ctts ? [ctts] : []), ...(stss ? [stss] : []), stsc, stsz, stco);
      return mk("trak", tkhd, mk("edts", elst), mk("mdia", mdhd, hdlr, mk("minf", mhd, dinf, stbl)));
    });
    const mvhd = full("mvhd", 0, 0, U32(now, now, MT, movieDur, 0x10000), U16(0x100, 0), new Uint8Array(8), MATRIX, new Uint8Array(24), U32(tracks.length + 1));
    const dataEnd = this.pos;
    await this._w(mk("moov", mvhd, ...traks));
    await this.sink.patch(this.mdatStart + 8, U64(dataEnd - this.mdatStart));
    return { duration: movieDur / MT, hasVideo: tracks.some(t => t.handler === "vide"), tracks: tracks.length };
  }
}

// Quick look at an init segment: which kinds of tracks does it declare?
export function inspectInit(init) {
  const moov = [...boxes(init)].find(b => b.type === "moov"); const out = { video: false, audio: false };
  if (!moov) return out;
  for (const trak of all(init, moov, "trak")) {
    const mdia = find(init, trak, "mdia"), hdlr = mdia && find(init, mdia, "hdlr"); if (!hdlr) continue;
    const h = cc(init, hdlr.body + 8); if (h === "vide") out.video = true; if (h === "soun") out.audio = true;
  }
  return out;
}
