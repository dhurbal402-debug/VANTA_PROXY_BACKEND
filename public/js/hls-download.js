// HLS analysis + download engine. All work happens in the browser; the server only proxies bytes.
// `load(url, {range, signal}) -> Uint8Array` is injected so this module has no DOM/server dependency.
import { parseMaster, parseMedia, isMasterText, looksLikeM3u8 } from "./m3u8.js";
import { Mp4Muxer, adtsToTrack, inspectInit } from "./mp4.js";
import { sleep } from "./util.js";

const dec = new TextDecoder();
const abortErr = () => new DOMException("Aborted", "AbortError");

export async function loadText(load, url, signal) {
  const t = dec.decode(await retry(() => load(url, { signal }), 2, signal));
  if (!looksLikeM3u8(t)) throw new Error("The URL did not return an HLS playlist (#EXTM3U missing).");
  return t;
}
async function retry(fn, retries, signal) {
  for (let a = 0; ; a++) {
    try { return await fn(); }
    catch (e) {
      if (e?.name === "AbortError" || signal?.aborted) throw e;
      if (a >= retries || [400, 401, 403, 404, 410].includes(e?.status)) throw e;
      await sleep(400 * 2 ** a, signal);
    }
  }
}

// ---- top-level analysis ------------------------------------------------------------------
export async function analyze(load, url, signal) {
  const text = await loadText(load, url, signal);
  if (isMasterText(text)) {
    const m = parseMaster(text, url);
    return { type: "master", url, variants: m.variants, audio: m.media.filter(x => x.type === "AUDIO"), subtitles: m.media.filter(x => x.type === "SUBTITLES") };
  }
  return { type: "media", url, playlist: parseMedia(text, url) };
}

function sniff(b) {
  if (!b || b.length < 8) return "unknown";
  const t = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (["ftyp", "styp", "moof", "sidx", "moov"].includes(t)) return "fmp4";
  if (b[0] === 0x47 && (b.length < 189 || b[188] === 0x47)) return "ts";
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "aac"; // ID3-prefixed audio, refined in probe
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "aac";
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "mp3";
  return "unknown";
}

// ---- segment fetch + AES-128 ---------------------------------------------------------------
function makeCtx(load, signal) { return { load, signal, keys: new Map() }; }
function seqIv(seq) { const iv = new Uint8Array(16); new DataView(iv.buffer).setUint32(12, seq >>> 0); return iv; }
async function decrypt(ctx, key, seq, bytes) {
  if (!globalThis.crypto?.subtle) throw new Error("AES-128 streams need HTTPS or localhost (WebCrypto is unavailable here).");
  let ck = ctx.keys.get(key.url);
  if (!ck) {
    ck = (async () => {
      const raw = await retry(() => ctx.load(key.url, { signal: ctx.signal }), 2, ctx.signal);
      if (raw.length !== 16) throw new Error("Could not fetch the encryption key (the key server refused or returned the wrong data).");
      return crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"]);
    })(); ctx.keys.set(key.url, ck);
  }
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: key.iv || seqIv(seq) }, await ck, bytes)); }
  catch { throw new Error("Segment decryption failed (wrong key or corrupt segment)."); }
}
async function getPiece(ctx, item, retries = 3) {
  const bytes = await retry(() => ctx.load(item.url, { range: item.range, signal: ctx.signal }), retries, ctx.signal);
  return item.key ? decrypt(ctx, item.key, item.seq, bytes) : bytes;
}

// ---- TS → fMP4 through mux.js (if available) -------------------------------------------------
class TsRemuxer {
  constructor(muxjs) {
    this.init = null; this.frags = []; this.err = null;
    this.t = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true, remux: true });
    this.t.on("data", s => {
      if (!this.init && s.initSegment?.byteLength) this.init = new Uint8Array(s.initSegment);
      if (s.data?.byteLength) this.frags.push(new Uint8Array(s.data));
    });
    this.t.on("error", e => { this.err = e; });
  }
  push(bytes) {
    this.frags = []; this.t.push(bytes); this.t.flush();
    if (this.err) throw new Error(`TS conversion failed: ${this.err.message || this.err}`);
    return this.frags;
  }
}

// ---- probing one media playlist ----------------------------------------------------------------
// Returns everything the UI needs: duration, segment count, container, output extension, problems.
export async function probeMedia(load, url, { signal, muxjs, text } = {}) {
  const pl = parseMedia(text ?? await loadText(load, url, signal), url);
  const res = { url, playlist: pl, segments: pl.segments.length, duration: pl.totalDuration, live: !pl.endList, container: "unknown", hasVideo: false, hasAudio: true, ext: "mp4", problem: "" };
  if (pl.unsupported) { res.problem = `Protected stream (${pl.unsupported}) cannot be downloaded in the browser.`; return res; }
  if (!pl.segments.length) { res.problem = "Playlist has no segments."; return res; }
  const ctx = makeCtx(load, signal), first = pl.segments[0];
  try {
    if (first.map) {
      const init = await getPiece(ctx, { ...first.map, seq: first.seq }); const i = inspectInit(init);
      res.container = "fmp4"; res.hasVideo = i.video; res.hasAudio = i.audio;
    } else {
      const bytes = await getPiece(ctx, first); const kind = sniff(bytes); res.container = kind;
      if (kind === "ts") {
        if (!muxjs) res.container = "ts-raw";
        else {
          const r = new TsRemuxer(muxjs); r.push(bytes);
          if (r.init) { const i = inspectInit(r.init); res.hasVideo = i.video; res.hasAudio = i.audio; }
          else res.container = "ts-raw";
        }
        if (res.container === "ts-raw") { res.hasVideo = true; }
      } else if (kind === "aac") { res.hasAudio = true; if (!adtsToTrack(bytes).info) res.container = "unknown"; }
    }
  } catch (e) { if (e?.name === "AbortError") throw e; res.problem = `Could not read the first segment: ${e.message}`; return res; }
  if (res.container === "unknown") res.problem = "Unrecognised segment format.";
  res.ext = res.container === "ts-raw" ? "ts" : res.container === "mp3" ? "mp3" : res.hasVideo ? "mp4" : "m4a";
  return res;
}

// Decide which files to write for a chosen video/media probe (+ optional separate audio probe).
export function planJobs(main, audio) {
  const jobs = [];
  const mp4able = p => ["fmp4", "ts", "aac"].includes(p.container);
  if (mp4able(main)) {
    const tracks = [main];
    if (audio && mp4able(audio) && main.hasVideo) tracks.push(audio);
    jobs.push({ mode: "mp4", ext: main.hasVideo ? "mp4" : "m4a", tracks });
    if (audio && !tracks.includes(audio) && main.hasVideo) jobs.push({ mode: audio.ext === "m4a" || audio.container === "mp3" ? "raw" : "raw", ext: audio.ext, tracks: [audio], suffix: "audio" });
  } else jobs.push({ mode: "raw", ext: main.ext, tracks: [main] });
  return jobs;
}

// ---- ordered parallel pool ---------------------------------------------------------------------------
async function orderedPool({ count, concurrency, work, consume, signal }) {
  const results = new Map(), waiters = []; let next = 0, wi = 0, failed = null;
  const wake = () => waiters.splice(0).forEach(f => f()), wait = () => new Promise(r => waiters.push(r));
  signal?.addEventListener("abort", wake);
  const windowSize = concurrency * 2;
  const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
    while (!failed && !signal?.aborted) {
      const i = next; if (i >= count) return;
      if (i - wi >= windowSize) { await wait(); continue; }
      next++;
      try { results.set(i, await work(i)); } catch (e) { failed ||= e; }
      wake();
    }
  });
  try {
    while (wi < count) {
      while (!results.has(wi)) { if (failed) throw failed; if (signal?.aborted) throw abortErr(); await wait(); }
      const r = results.get(wi); results.delete(wi);
      await consume(wi, r); wi++; wake();
    }
  } finally { failed ||= new Error("stopped"); wake(); await Promise.allSettled(workers); }
}

// ---- running one job ------------------------------------------------------------------------------------
export async function runJob({ load, job, sink, muxjs, signal, onProgress, concurrency = 6 }) {
  const ctx = makeCtx(load, signal);
  // flatten segments of all tracks, ordered by timeline so audio and video chunks interleave in the file
  const items = [];
  job.tracks.forEach((t, ti) => { let at = 0; t.playlist.segments.forEach(s => { items.push({ ...s, ti, at }); at += s.duration; }); });
  items.sort((a, b) => a.at - b.at || a.ti - b.ti);
  const total = items.length; let done = 0, bytes = 0;
  const report = () => onProgress?.({ done, total, bytes, estTotal: done ? bytes / done * total : 0 });
  report();

  if (job.mode === "raw") {
    await orderedPool({ count: total, concurrency, signal, work: i => getPiece(ctx, items[i]),
      consume: async (_, b) => { await sink.write(b); done++; bytes += b.length; report(); } });
    return { duration: 0 };
  }

  const muxer = new Mp4Muxer(sink); await muxer.start();
  const state = job.tracks.map(() => ({ remux: null, aac: null, ready: false }));
  for (let ti = 0; ti < job.tracks.length; ti++) {
    const t = job.tracks[ti];
    if (t.container === "fmp4") {
      const m = t.playlist.segments[0].map; if (!m) throw new Error("fMP4 playlist has no EXT-X-MAP init segment.");
      muxer.addInit(ti, await getPiece(ctx, { ...m, seq: t.playlist.segments[0].seq })); state[ti].ready = true;
    } else if (t.container === "ts") state[ti].remux = new TsRemuxer(muxjs);
  }
  await orderedPool({
    count: total, concurrency, signal, work: i => getPiece(ctx, items[i]),
    consume: async (i, b) => {
      const ti = items[i].ti, t = job.tracks[ti], st = state[ti];
      if (t.container === "fmp4") await muxer.addFragment(ti, b);
      else if (t.container === "ts") {
        const frags = st.remux.push(b);
        if (!st.ready && st.remux.init) { muxer.addInit(ti, st.remux.init); st.ready = true; }
        if (frags.length && !st.ready) throw new Error("TS conversion produced no init segment.");
        for (const f of frags) await muxer.addFragment(ti, f);
      } else if (t.container === "aac") {
        if (!st.aac) { const { info } = adtsToTrack(b); if (!info) throw new Error("Invalid AAC segment."); st.aac = muxer.addAacTrack(info); }
        await muxer.addAdts(st.aac, b);
      }
      done++; bytes += b.length; report();
    },
  });
  return muxer.finish();
}
