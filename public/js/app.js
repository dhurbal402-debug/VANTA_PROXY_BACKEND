import { Player } from "./player.js";
import { analyze, probeMedia, planJobs, runJob } from "./hls-download.js";
import { chooseTarget, saveBlob } from "./sinks.js";
import { fmtBytes, fmtBitrate, fmtTime, safeName, titleFromUrl } from "./util.js";

const $ = id => document.getElementById(id);
const LOCAL = "http://local.invalid/";
let selectedFile = null, selectedFiles = [], hls = null, shaka = null, active = null; // active = {url, kind, title, local}
let toastT;

function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 4200); }
const player = new Player({ onToast: toast, onRetry: () => start() });
const video = $("video");

// ------------------------------------------------------------------ helpers
const reqHeaders = () => ({ referer: $("referer").value.trim(), origin: $("origin").value.trim(), cookie: $("cookie").value.trim() });
function proxyUrl(url, { raw = false } = {}) {
  const p = new URLSearchParams({ url }); if (raw) p.set("raw", "1");
  for (const [k, v] of Object.entries(reqHeaders())) if (v) p.set(k, v);
  return `/api/stream?${p}`;
}
const typeOf = name => { const n = String(name || "").split(/[?#]/)[0].toLowerCase(); return n.endsWith(".m3u8") ? "hls" : n.endsWith(".mpd") ? "dash" : n.endsWith(".m3u") ? "m3u" : "file"; };
const selectedKind = name => {
  const choice = $("srcType")?.value || "auto";
  if (choice === "auto") return typeOf(name);
  if (choice === "m3u8") return "hls";
  if (choice === "dash") return "dash";
  if (choice === "m3u") return "m3u";
  return "file";
};
const localPath = f => normPath(f.webkitRelativePath || f.name);
function normPath(path) { const out = []; for (const part of String(path).replace(/\\/g, "/").split("/")) { if (!part || part === ".") continue; if (part === "..") out.pop(); else out.push(part); } return out.join("/"); }
const localUrl = f => LOCAL + localPath(f).split("/").map(encodeURIComponent).join("/");

// Byte loader shared by the downloader: remote files go through the pass-through proxy, local ones come from the picked folder.
function makeLoader() {
  const files = new Map(selectedFiles.map(f => [localPath(f), f]));
  return async (url, { range, signal } = {}) => {
    if (url.startsWith(LOCAL)) {
      const f = files.get(normPath(decodeURIComponent(new URL(url).pathname)));
      if (!f) throw Object.assign(new Error(`Missing local file: ${decodeURIComponent(new URL(url).pathname)}`), { status: 404 });
      const b = range ? f.slice(range.offset, range.offset + range.length) : f;
      return new Uint8Array(await b.arrayBuffer());
    }
    const headers = {}; if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const r = await fetch(proxyUrl(url, { raw: true }), { headers, signal });
    if (!r.ok) throw Object.assign(new Error(`${(await r.text().catch(() => "")).slice(0, 140) || "Request failed"} (HTTP ${r.status})`), { status: r.status });
    const buf = new Uint8Array(await r.arrayBuffer());
    return range && r.status === 200 ? buf.subarray(range.offset, range.offset + range.length) : buf;
  };
}

async function detectKind(url) {
  const k = typeOf(url); if (k !== "file") return k;
  try {
    const ac = new AbortController();
    const r = await fetch(proxyUrl(url), { headers: { Range: "bytes=0-2047" }, signal: ac.signal });
    if (!r.ok) throw new Error(`The server answered ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const type = r.headers.get("content-type") || "";
    const reader = r.body.getReader(); const { value } = await reader.read(); ac.abort();
    const head = new TextDecoder().decode((value || new Uint8Array()).subarray(0, 600));
    if (/^﻿?\s*#EXTM3U/.test(head) || /mpegurl/i.test(type)) return "hls";
    if (/<MPD[\s>]/.test(head) || /dash\+xml/i.test(type)) return "dash";
  } catch (e) { if (e.message?.startsWith("The server")) throw e; }
  return "file";
}

// ------------------------------------------------------------------ engine adapters
function hlsAdapter(h) {
  let manual = "auto";
  return {
    qualities: () => h.levels.map((l, i) => ({ id: i, h: l.height, b: l.bitrate })).sort((a, b) => b.h - a.h || b.b - a.b)
      .map(l => ({ id: l.id, label: l.h ? `${l.h}p` : fmtBitrate(l.b) })),
    quality: () => manual, autoLabel: () => { const l = h.levels[h.currentLevel]; return l?.height ? `${l.height}p` : ""; },
    setQuality: id => { manual = id; h.currentLevel = id === "auto" ? -1 : Number(id); },
    audios: () => h.audioTracks.map((t, i) => ({ id: i, label: t.name || t.lang || `Track ${i + 1}` })), audio: () => h.audioTrack, setAudio: id => { h.audioTrack = Number(id); },
    subs: () => h.subtitleTracks.map((t, i) => ({ id: i, label: t.name || t.lang || `Track ${i + 1}` })), sub: () => h.subtitleDisplay ? h.subtitleTrack : -1,
    setSub: id => { id < 0 ? (h.subtitleDisplay = false) : (h.subtitleTrack = id, h.subtitleDisplay = true); },
    destroy: () => h.destroy(),
  };
}
function shakaAdapter(p) {
  let manual = "auto";
  const heights = () => [...new Set(p.getVariantTracks().map(t => t.height).filter(Boolean))].sort((a, b) => b - a);
  return {
    qualities: () => heights().map(h => ({ id: h, label: `${h}p` })), quality: () => manual,
    autoLabel: () => { const t = p.getVariantTracks().find(t => t.active); return t?.height ? `${t.height}p` : ""; },
    setQuality: id => {
      manual = id;
      if (id === "auto") { p.configure({ abr: { enabled: true } }); return; }
      p.configure({ abr: { enabled: false } });
      const t = p.getVariantTracks().filter(t => t.height === Number(id)).sort((a, b) => b.bandwidth - a.bandwidth)[0]; if (t) p.selectVariantTrack(t, true);
    },
    audios: () => p.getAudioLanguagesAndRoles().map((x, i) => ({ id: i, label: [x.language, x.role].filter(Boolean).join(" · ") || `Track ${i + 1}`, x })),
    audio: () => { const cur = p.getVariantTracks().find(t => t.active); return Math.max(0, p.getAudioLanguagesAndRoles().findIndex(x => x.language === cur?.language)); },
    setAudio: id => { const x = p.getAudioLanguagesAndRoles()[Number(id)]; if (x) p.selectAudioLanguage(x.language, x.role); },
    subs: () => p.getTextTracks().map(t => ({ id: t.id, label: t.label || t.language || `Track ${t.id}` })),
    sub: () => { if (!p.isTextTrackVisible()) return -1; return p.getTextTracks().find(t => t.active)?.id ?? -1; },
    setSub: id => { if (id < 0) return void p.setTextTrackVisibility(false); const t = p.getTextTracks().find(t => t.id === Number(id)); if (t) { p.selectTextTrack(t); p.setTextTrackVisibility(true); } },
    destroy: () => p.destroy().catch(() => {}),
  };
}

// ------------------------------------------------------------------ chips
function setChips(list) { $("chips").innerHTML = list.filter(Boolean).map(c => `<span class="chip${c.hot ? " hot" : ""}">${c.t ?? c}</span>`).join(""); }
let chipBase = [];
function refreshChips() {
  const extra = [];
  if (video.videoWidth) extra.push(`${video.videoWidth}×${video.videoHeight}`);
  if (video.duration === Infinity) extra.push({ t: "Live", hot: true }); else if (Number.isFinite(video.duration) && video.duration) extra.push(fmtTime(video.duration));
  setChips([...chipBase, ...extra]);
}
["loadedmetadata", "resize", "durationchange"].forEach(e => video.addEventListener(e, refreshChips));
video.addEventListener("error", () => { if (!active) return; const c = video.error; player.showError(c ? `The browser couldn't play this video (code ${c.code}). The format or codec may not be supported — you can still download it.` : "Playback failed."); });

// ------------------------------------------------------------------ playback
async function buildLocalHlsUrl(playlistFile) {
  const map = new Map(selectedFiles.map(f => [localPath(f), f])), created = [];
  const url = b => { const u = URL.createObjectURL(b); created.push(u); return u; };
  const resolve = (uri, from) => /^https?:\/\//i.test(uri) ? { url: uri } : { path: normPath([...from.split("/").slice(0, -1), ...uri.replace(/\\/g, "/").split("/")].join("/")) };
  const build = async (file, depth = 0) => {
    if (depth > 5) throw new Error("HLS playlist nesting is too deep.");
    const text = await file.text(), path = localPath(file);
    if (/#EXT-X-KEY:(?!METHOD=NONE)/.test(text)) throw new Error("Encrypted local HLS can't be played. You can still download it.");
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) { out.push(raw); continue; }
      if (line.startsWith("#EXT-X-MAP:") || line.startsWith("#EXT-X-MEDIA:")) {
        const m = line.match(/URI="([^"]*)"/); if (!m) { out.push(raw); continue; }
        const r = resolve(m[1], path); if (r.url) { out.push(raw); continue; }
        const a = map.get(r.path); if (!a) throw new Error(`Missing local file: ${r.path}`);
        out.push(raw.replace(/URI="[^"]*"/, `URI="${/\.m3u8?$/i.test(a.name) ? await build(a, depth + 1) : url(a)}"`)); continue;
      }
      if (line.startsWith("#")) { out.push(raw); continue; }
      const r = resolve(line, path); if (r.url) { out.push(raw); continue; }
      const a = map.get(r.path); if (!a) throw new Error(`Missing local file: ${r.path}. Choose the folder that holds the playlist and all its segments.`);
      out.push(/\.m3u8?$/i.test(a.name) ? await build(a, depth + 1) : url(a));
    }
    return url(new Blob([out.join("\n")], { type: "application/vnd.apple.mpegurl" }));
  };
  try { return await build(playlistFile); } catch (e) { created.forEach(URL.revokeObjectURL); throw e; }
}

function loadHls(source) {
  return new Promise((resolve, reject) => {
    if (window.Hls && Hls.isSupported()) {
      const h = hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 12,
        maxMaxBufferLength: 24,
        backBufferLength: 30,
        // Keep the forward buffer modest so a seek does not wait behind a long
        // prefetch queue; hls.js will request fragments around the new playhead.
        // Force every HLS request (master/variant/audio/subtitle playlists,
        // keys and media segments) through our same-origin backend proxy.
        xhrSetup: (xhr, requestUrl) => {
          const resolved = new URL(requestUrl, window.location.href);
          if (resolved.origin !== window.location.origin) {
            xhr.open("GET", proxyUrl(resolved.href), true);
          }
        }
      });
      const ad = hlsAdapter(h); player.setAdapter({ ...ad, destroy: () => { h.destroy(); if (hls === h) hls = null; } });
      let recovered = 0, settled = false;
      h.on(Hls.Events.MANIFEST_PARSED, () => { settled = true; player.refreshExtras(); video.play().catch(() => {}); resolve(); });
      h.on(Hls.Events.LEVEL_SWITCHED, () => { if (player.menuOpen) player.renderMenu(player.page); });
      [Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.SUBTITLE_TRACKS_UPDATED].forEach(e => h.on(e, () => player.refreshExtras()));
      h.on(Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && recovered++ < 2) return h.recoverMediaError();
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && settled && recovered++ < 2) return h.startLoad();
        const code = d.response?.code;
        const msg = code ? `The server refused the stream (HTTP ${code}). If the site needs them, add Referer, Origin or Cookie under request headers.` : `Stream error: ${d.details}.`;
        if (!settled) reject(new Error(msg)); else player.showError(msg);
      });
      h.loadSource(source); h.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) { video.src = source; video.play().catch(() => {}); resolve(); }
    else reject(new Error("HLS playback isn't supported here. hls.js didn't load — check your internet connection."));
  });
}
async function loadDash(source) {
  if (!window.shaka) throw new Error("Shaka Player didn't load. Check your internet connection.");
  shaka.polyfill.installAll();
  if (!shaka.Player.isBrowserSupported()) throw new Error("This browser can't play DASH.");
  const p = shaka = new shaka.Player(); await p.attach(video);
  // DASH manifests, audio/subtitle tracks and media segments must also use
  // the backend proxy instead of contacting external hosts from the browser.
  p.getNetworkingEngine().registerRequestFilter((_type, request) => {
    request.uris = request.uris.map(uri => {
      const resolved = new URL(uri, window.location.href);
      return resolved.origin === window.location.origin ? uri : proxyUrl(resolved.href);
    });
  });
  player.setAdapter({ ...shakaAdapter(p), destroy: () => { p.destroy().catch(() => {}); } });
  p.addEventListener("error", e => player.showError(`DASH error ${e.detail?.code ?? ""}.`));
  p.addEventListener("variantchanged", () => { if (player.menuOpen) player.renderMenu(player.page); });
  p.addEventListener("trackschanged", () => player.refreshExtras());
  await p.load(source); player.refreshExtras(); video.play().catch(() => {});
}

async function loadRemoteM3u(playlistUrl, depth = 0) {
  if (depth > 5) throw new Error("M3U playlist nesting is too deep.");
  // Fetch playlist text through the backend proxy; the browser never contacts
  // the third-party host directly.
  const response = await fetch(proxyUrl(playlistUrl));
  if (!response.ok) throw new Error(`Could not read M3U playlist (HTTP ${response.status}).`);
  const text = await response.text();
  const entry = text.split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith("#"));
  if (!entry) throw new Error("This M3U list has no media entries.");
  const target = new URL(entry, playlistUrl).href;
  let kind = typeOf(target);
  if (kind === "file") kind = await detectKind(target);
  if (kind === "m3u") return loadRemoteM3u(target, depth + 1);
  const title = titleFromUrl(target);
  active = { url: target, kind, title, local: false };
  player.setTitle(title); $("mediaTitle").textContent = title;
  chipBase = [{ hls: "HLS", dash: "DASH", file: "VIDEO" }[kind] || "VIDEO"]; setChips(chipBase);
  if (kind === "hls") return loadHls(proxyUrl(target));
  if (kind === "dash") return loadDash(proxyUrl(target));
  video.src = proxyUrl(target); await video.play().catch(() => {});
}

async function start() {
  const url = $("src").value.trim();
  if (!selectedFile && !url) return toast("Paste a URL or choose a file first.");
  player.reset(); hls = null; shaka = null; active = null; player.busy(true);
  const name = selectedFile?.name || url;
  try {
    let kind = selectedFile ? selectedKind(selectedFile.name) : selectedKind(url);
    if (!selectedFile && kind === "file" && $("srcType").value === "auto") kind = await detectKind(url);
    const title = titleFromUrl(name);
    active = { url, kind, title, local: !!selectedFile };
    player.showEmpty(false); player.setTitle(title); $("mediaTitle").textContent = title;
    chipBase = [{ hls: "HLS", dash: "DASH", m3u: "M3U", file: (name.split("?")[0].split(".").pop() || "file").toUpperCase().slice(0, 5) }[kind]]; setChips(chipBase);
    if (selectedFile) {
      if (kind === "hls") await loadHls(await buildLocalHlsUrl(selectedFile));
      else if (kind === "m3u") await loadLocalM3u(selectedFile);
      else if (kind === "dash") throw new Error("A local DASH manifest needs its media files hosted. Use an https:// MPD URL instead.");
      else { video.src = URL.createObjectURL(selectedFile); await video.play().catch(() => {}); }
    } else if (kind === "hls") await loadHls(proxyUrl(url));
    else if (kind === "dash") await loadDash(proxyUrl(url));
    else if (kind === "m3u") await loadRemoteM3u(url);
    else { video.src = proxyUrl(url); video.play().catch(() => {}); }
    player.busy(false);
  } catch (e) { player.busy(false); player.showError(e.message || "Couldn't load this source."); }
}
async function loadLocalM3u(file, depth = 0) {
  if (depth > 5) throw new Error("M3U playlist nesting is too deep.");
  const entries = (await file.text()).split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith("#"));
  if (!entries.length) throw new Error("This M3U list has no entries.");
  const target = entries[0];

  // A local .m3u can be only a pointer to a hosted stream. Resolve it first,
  // then make the resolved source the active item so Download uses the real type.
  if (/^https?:\/\//i.test(target)) {
    const kind = typeOf(target) === "file" ? await detectKind(target) : typeOf(target);
    const title = titleFromUrl(target);
    active = { url: target, kind, title, local: false };
    player.setTitle(title); $("mediaTitle").textContent = title;
    chipBase = [{ hls: "HLS", dash: "DASH", file: "VIDEO", m3u: "M3U" }[kind] || "VIDEO"]; setChips(chipBase);
    if (kind === "hls") return loadHls(proxyUrl(target));
    if (kind === "dash") return loadDash(proxyUrl(target));
    if (kind === "m3u") throw new Error("The hosted M3U points to another M3U list. Use its .m3u8 or media URL.");
    video.src = proxyUrl(target); await video.play().catch(() => {}); return;
  }

  const path = normPath([...localPath(file).split("/").slice(0, -1), decodeURIComponent(target)].join("/"));
  const a = selectedFiles.find(f => localPath(f) === path);
  if (!a) throw new Error(`M3U entry not found: ${path}. Choose the folder with the playlist and its media.`);
  selectedFile = a;
  const kind = typeOf(a.name), title = titleFromUrl(a.name);
  active = { url: "", kind, title, local: true };
  player.setTitle(title); $("mediaTitle").textContent = title;
  chipBase = [{ hls: "HLS", dash: "DASH", file: "VIDEO", m3u: "M3U" }[kind] || "VIDEO"]; setChips(chipBase);
  if (kind === "hls") return loadHls(await buildLocalHlsUrl(a));
  if (kind === "m3u") return loadLocalM3u(a, depth + 1);
  if (kind === "dash") throw new Error("A local DASH manifest needs its media files hosted. Use an https:// MPD URL instead.");
  video.src = URL.createObjectURL(a); await video.play().catch(() => {});
}

// ------------------------------------------------------------------ download sheet
const sheet = $("sheet");
let dlAbort = null;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const shortCodec = c => { const v = /avc1|hvc1|hev1|av01|vp0?9/.exec(c || ""); return v ? ({ avc1: "H.264", hvc1: "H.265", hev1: "H.265", av01: "AV1", vp09: "VP9", vp9: "VP9" }[v[0]]) : ""; };
const closeIcon = `<svg><use href="#i-x"/></svg>`;

function sheetShell(title, sub) {
  sheet.innerHTML = `<div class="sh-head"><div><h3 id="sheetTitle">${esc(title)}</h3><p>${esc(sub)}</p></div><button class="ib" id="shX" type="button" aria-label="Close">${closeIcon}</button></div>
    <div class="sh-body" id="shBody"></div><div class="sh-foot" id="shFoot"></div>`;
  $("shX").onclick = () => sheet.close();
}
sheet.addEventListener("close", () => { dlAbort?.abort(); });

async function openDownload() {
  const url = $("src").value.trim();
  if (!active && !selectedFile && !url) return toast("Load a video first, then download it.");
  const src = active || { url, kind: selectedFile ? typeOf(selectedFile.name) : await detectKind(url).catch(() => "file"), title: titleFromUrl(selectedFile?.name || url), local: !!selectedFile };
  const where = src.local ? selectedFile.name : src.url;
  sheetShell("Download", where);
  if (!sheet.open) sheet.showModal();
  $("shBody").innerHTML = `<div class="skeleton"></div><div class="skeleton"></div>`;
  $("shFoot").innerHTML = `<span class="note">Reading the stream…</span>`;

  if (src.kind === "dash") return sheetMessage("DASH downloads aren't supported yet. Playback works, and HLS and direct files can be downloaded.");
  if (src.kind === "m3u") return sheetMessage("An .m3u list isn't a video. Open the .m3u8 or media URL inside it.");
  if (src.kind === "file") return directSheet(src);
  return hlsSheet(src);
}
function sheetMessage(msg) { $("shBody").innerHTML = `<p class="hint" style="margin:0">${esc(msg)}</p>`; $("shFoot").innerHTML = `<span class="note"></span><button class="btn" type="button" id="shClose">Close</button>`; $("shClose").onclick = () => sheet.close(); }

// ---- direct files
async function directSheet(src) {
  if (src.local) {
    $("shBody").innerHTML = `<div class="opt sel"><span class="box"><svg><use href="#i-check"/></svg></span><div><div class="t">Original file</div><div class="s">${esc(selectedFile.name)}</div></div><div class="r">${fmtBytes(selectedFile.size)}</div></div>`;
    $("shFoot").innerHTML = `<span class="note">It's already on your device. This saves a copy.</span><button class="btn primary" id="go" type="button">Save a copy</button>`;
    $("go").onclick = () => { saveBlob(selectedFile, selectedFile.name); sheet.close(); toast("Saved a copy."); };
    return;
  }
  let size = 0, ext = (src.url.split("?")[0].match(/\.([a-z0-9]{2,4})$/i) || [])[1]?.toLowerCase() || "mp4";
  try {
    const r = await fetch(proxyUrl(src.url), { headers: { Range: "bytes=0-0" } });
    const cr = r.headers.get("content-range"); size = cr ? Number(cr.split("/")[1]) : Number(r.headers.get("content-length") || 0);
    const ct = r.headers.get("content-type") || ""; r.body?.cancel();
    if (!/\.([a-z0-9]{2,4})$/i.test(src.url.split("?")[0])) ext = /webm/.test(ct) ? "webm" : /quicktime/.test(ct) ? "mov" : /matroska/.test(ct) ? "mkv" : "mp4";
  } catch {}
  const name = safeName(src.title);
  $("shBody").innerHTML = `<div class="opt sel"><span class="box"><svg><use href="#i-check"/></svg></span><div><div class="t">Original file</div><div class="s">${esc(name)}.${ext}</div></div><div class="r">${size ? fmtBytes(size) : "Size unknown"}</div></div>`;
  $("shFoot").innerHTML = `<span class="note">Saved exactly as the server sends it.</span><button class="btn primary" id="go" type="button"><svg><use href="#i-dl"/></svg>Start download</button>`;
  $("go").onclick = async () => {
    let target; try { target = await chooseTarget({ jobs: 1, suggestedName: name, ext }); } catch (e) { if (e.name === "AbortError") return; return toast(e.message); }
    runSheetJobs([{ label: `${name}.${ext}`, run: async (sink, onP, signal) => {
      const r = await fetch(proxyUrl(src.url), { signal }); if (!r.ok) throw new Error(`The server answered ${r.status}.`);
      const total = Number(r.headers.get("content-length") || size || 0), reader = r.body.getReader(); let got = 0;
      for (;;) { const { done, value } = await reader.read(); if (done) break; await sink.write(value); got += value.length; onP({ pct: total ? got / total : 0, bytes: got, total }); }
    }, name: `${name}.${ext}`, ext }], target);
  };
}

// ---- HLS
async function hlsSheet(src) {
  const ac = dlAbort = new AbortController(), load = makeLoader(), muxjs = window.muxjs;
  const baseUrl = src.local ? localUrl(selectedFile) : src.url;
  let info;
  try { info = await analyze(load, baseUrl, ac.signal); }
  catch (e) { if (e.name === "AbortError") return; return sheetMessage(`Couldn't read this playlist: ${e.message}`); }

  const rows = [];   // {label, sub, variant, probe, el, sel}
  let audioGroups = null;
  if (info.type === "master") {
    const vs = info.variants; if (!vs.length) return sheetMessage("This master playlist lists no playable qualities.");
    vs.forEach(v => rows.push({ v, label: v.audioOnly ? "Audio only" : v.height ? `${v.height}p${v.fps > 30 ? Math.round(v.fps) : ""}` : fmtBitrate(v.bandwidth) || "Default", probe: null }));
    // audio renditions that live in their own playlist
    const withUri = info.audio.filter(a => a.url); if (withUri.length) audioGroups = withUri;
  } else rows.push({ v: { url: baseUrl, bandwidth: 0, height: 0, audioOnly: false, codecs: "", audioGroup: "" }, label: "Original quality", probe: null, solo: true, text: null });
  const playingH = hls && hls.currentLevel >= 0 ? hls.levels[hls.currentLevel]?.height : 0;
  rows.forEach((r, i) => { r.sel = playingH ? r.v.height === playingH : i === 0; });
  if (!rows.some(r => r.sel)) rows[0].sel = true;

  let audioPick = ""; // key of chosen audio rendition ("" = default)
  const audioFor = v => {
    if (!audioGroups) return null; const g = audioGroups.filter(a => a.group === v.audioGroup); if (!g.length) return null;
    return g.find(a => audioPick && (a.name + "|" + a.lang) === audioPick) || g.find(a => a.isDefault) || g[0];
  };

  const audioHtml = () => {
    if (!audioGroups) return "";
    const g = [...new Map(audioGroups.map(a => [a.name + "|" + a.lang, a])).values()];
    if (g.length < 2) return "";
    const opts = g.map(a => { const k = a.name + "|" + a.lang; return `<option value="${esc(k)}"${audioPick === k ? " selected" : ""}>${esc(a.name)}</option>`; }).join("");
    return `<div class="sel-audio"><label for="audSel">Audio language</label><select id="audSel">${opts}</select></div>`;
  };
  const render = () => {
    const nSel = rows.filter(r => r.sel).length;
    $("shBody").innerHTML = (rows.length > 1 ? `<div class="sub-row"><span>${rows.length} qualities available. Pick one or more.</span><span><button class="linkbtn" data-a="all">Select all</button><button class="linkbtn" data-a="none">Clear</button></span></div>` : "") +
      rows.map((r, i) => {
        const p = r.probe, bps = r.v.avgBandwidth || r.v.bandwidth, est = p?.duration && bps ? p.duration * bps / 8 : 0;
        const sub = [shortCodec(r.v.codecs), r.v.bandwidth ? fmtBitrate(bps) : "", p && !p.problem ? (p.live ? "live" : "") : ""].filter(Boolean).join(" · ");
        const right = !p ? `<span>Checking…</span>` : p.problem ? `<span class="warn">Unavailable</span><small>${esc(p.problem)}</small>` :
          `<span>${est ? "≈ " + fmtBytes(est) : p.segments + " segments"}</span><small>${p.duration ? fmtTime(p.duration) + " · " : ""}${p.segments} segments${p.live ? " so far" : ""}</small>`;
        return `<label class="opt${r.sel ? " sel" : ""}${p?.problem ? " bad" : ""}" data-i="${i}"><input type="checkbox" ${r.sel ? "checked" : ""} ${p?.problem ? "disabled" : ""}><span class="box"><svg><use href="#i-check"/></svg></span><div><div class="t">${esc(r.label)}</div><div class="s">${esc(sub || (r.solo ? "Single playlist" : ""))}</div></div><div class="r">${right}</div></label>`;
      }).join("") +
      audioHtml();
    const pending = rows.some(r => r.sel && !r.probe), anyBad = rows.filter(r => r.sel && !r.probe?.problem).length;
    const total = rows.filter(r => r.sel && r.probe && !r.probe.problem).reduce((s, r) => s + (r.probe.duration * (r.v.avgBandwidth || r.v.bandwidth) / 8 || 0), 0);
    const big = total > 1.5 * 2 ** 30 && !("showSaveFilePicker" in window);
    $("shFoot").innerHTML = `<span class="note">${big ? "This is large and your browser keeps downloads in memory. Chrome or Edge can stream it straight to disk." : nSel ? `${nSel} selected${total ? " · ≈ " + fmtBytes(total) : ""}. Audio and video are merged into one MP4.` : "Select at least one quality."}</span><button class="btn primary" id="go" type="button" ${pending || !anyBad ? "disabled" : ""}><svg><use href="#i-dl"/></svg>${pending ? "Checking…" : nSel > 1 ? `Download ${nSel} files` : "Download"}</button>`;
    $("go").onclick = go;
  };
  $("shBody").onchange = e => {
    if (e.target.id === "audSel") { audioPick = e.target.value; return render(); }
    const l = e.target.closest(".opt"); if (!l) return; rows[+l.dataset.i].sel = e.target.checked; render();
  };
  $("shBody").onclick = e => {
    const a = e.target.closest("[data-a]")?.dataset.a; if (!a) return;
    rows.forEach(r => { if (!r.probe?.problem) r.sel = a === "all"; }); render();
  };
  render();

  // probe every quality (playlist + first segment) a few at a time
  let qi = 0; const worker = async () => {
    while (qi < rows.length && !ac.signal.aborted) {
      const r = rows[qi++];
      try { r.probe = await probeMedia(load, r.v.url, { signal: ac.signal, muxjs }); if (r.probe.problem) r.sel = false; }
      catch (e) { if (e.name === "AbortError") return; r.probe = { problem: e.message, segments: 0, duration: 0 }; r.sel = false; }
      if (audioGroups && r.probe && !r.probe.problem) { const a = audioFor(r.v); if (a && !audioCache.has(a.url)) { try { audioCache.set(a.url, await probeMedia(load, a.url, { signal: ac.signal, muxjs })); } catch {} } }
      if (sheet.open && !dlAbortedForRun) render();
    }
  };
  const audioCache = new Map(); let dlAbortedForRun = false;
  Promise.all([worker(), worker(), worker()]).then(() => { if (!rows.some(r => r.sel) && rows.some(r => r.probe && !r.probe.problem)) { rows.find(r => r.probe && !r.probe.problem).sel = true; } if (sheet.open && !dlAbortedForRun) render(); });

  async function go() {
    const picked = rows.filter(r => r.sel && r.probe && !r.probe.problem);
    if (!picked.length) return;
    const base = safeName(src.title), jobs = [];
    for (const r of picked) {
      const a = audioFor(r.v), ap = a ? audioCache.get(a.url) : null;
      const suffix = rows.length > 1 ? `-${r.label.replace(/\s+/g, "")}` : "";
      for (const j of planJobs(r.probe, ap && !ap.problem ? ap : null)) jobs.push({ ...j, name: `${base}${suffix}${j.suffix ? "-" + j.suffix : ""}.${j.ext}` });
    }
    let target;
    try { target = await chooseTarget({ jobs: jobs.length, suggestedName: jobs[0].name.replace(/\.[^.]+$/, ""), ext: jobs[0].ext }); }
    catch (e) { if (e.name === "AbortError") return; return toast(e.message || "Couldn't open the save location."); }
    dlAbortedForRun = true;
    runSheetJobs(jobs.map(j => ({
      label: j.name, name: j.name, ext: j.ext,
      run: (sink, onP, signal) => runJob({ load, job: j, sink, muxjs, signal, concurrency: 6, onProgress: p => onP({ pct: p.total ? p.done / p.total : 0, bytes: p.bytes, total: p.estTotal }) }),
    })), target, base);
  }
}

// ---- run + show progress for one or more files, sequentially
async function runSheetJobs(jobs, target) {
  dlAbort?.abort(); const ac = dlAbort = new AbortController();
  $("shBody").onchange = $("shBody").onclick = null;
  $("shBody").innerHTML = jobs.map((j, i) => `<div class="job" id="job${i}"><div class="job-top"><span>${esc(j.label)}</span><span id="jp${i}">Waiting</span></div><div class="bar"><i id="jb${i}"></i></div><div class="job-sub" id="js${i}">${target.streaming ? "Saving to " + esc(target.where) : "Collecting in your browser, then saving to Downloads"}</div></div>`).join("");
  $("shFoot").innerHTML = `<span class="note" id="shNote"></span><button class="btn" id="shCancel" type="button">Cancel</button>`;
  $("shCancel").onclick = () => { ac.abort(); };
  let ok = 0, fail = 0;
  for (let i = 0; i < jobs.length; i++) {
    if (ac.signal.aborted) break;
    const j = jobs[i], card = $("job" + i); let h = null, last = performance.now(), lastB = 0, speed = 0;
    try {
      h = await target.open(j.name, j.ext);
      await j.run(h.sink, p => {
        const now = performance.now(), dt = (now - last) / 1000;
        if (dt > .4) { speed = speed ? speed * .7 + (p.bytes - lastB) / dt * .3 : (p.bytes - lastB) / dt; last = now; lastB = p.bytes; }
        const pct = Math.min(1, p.pct || 0), eta = speed > 0 && p.total ? Math.max(0, (p.total - p.bytes) / speed) : 0;
        $("jb" + i).style.width = pct * 100 + "%"; $("jp" + i).textContent = `${Math.round(pct * 100)}%`;
        $("js" + i).textContent = `${fmtBytes(p.bytes)}${speed ? " · " + fmtBytes(speed) + "/s" : ""}${eta ? " · " + fmtTime(eta) + " left" : ""}`;
      }, ac.signal);
      await h.finish();
      card.classList.add("done"); $("jb" + i).style.width = "100%"; $("jp" + i).textContent = "Done"; $("js" + i).textContent = target.streaming ? `Saved to ${target.where}` : "Saved to your Downloads folder"; ok++;
    } catch (e) {
      await h?.discard?.(); fail++;
      if (e.name === "AbortError") { $("jp" + i).textContent = "Cancelled"; $("js" + i).textContent = "Nothing was saved."; break; }
      card.classList.add("fail"); $("jp" + i).textContent = "Failed"; $("js" + i).textContent = e.message;
    }
  }
  dlAbort = null;
  $("shNote").textContent = ac.signal.aborted ? "Download cancelled." : fail ? `${ok} saved, ${fail} failed.` : ok > 1 ? `All ${ok} files saved.` : "Saved.";
  $("shCancel").textContent = "Close"; $("shCancel").onclick = () => sheet.close();
}

// ------------------------------------------------------------------ source controls
$("downloadBtn").onclick = () => openDownload().catch(e => { sheetMessage(e.message || "Something went wrong."); });
$("playUrlBtn").onclick = () => start();
$("src").addEventListener("keydown", e => { if (e.key === "Enter") start(); });
$("src").addEventListener("input", () => { if ($("src").value.trim()) { selectedFile = null; selectedFiles = []; $("localFile").value = ""; } });
function handleLocalSelection(fileList) {
  selectedFiles = [...(fileList || [])];
  selectedFile = selectedFiles.find(f => typeOf(f.name) === "hls") || selectedFiles.find(f => typeOf(f.name) === "m3u") || selectedFiles.find(f => typeOf(f.name) === "dash") || selectedFiles.find(f => /^video\/|^audio\//.test(f.type)) || selectedFiles[0] || null;
  if (!selectedFile) return;
  $("src").value = "";
  toast(typeOf(selectedFile.name) === "hls" && selectedFiles.length > 1 ? `Found ${selectedFile.name} and ${selectedFiles.length - 1} related files.` : `Opened ${selectedFile.name}`);
  start();
}
$("localFile").addEventListener("change", e => handleLocalSelection(e.target.files));
$("localFiles").addEventListener("change", e => handleLocalSelection(e.target.files));
$("clearBtn").onclick = () => {
  player.reset(); hls = null; shaka = null; active = null; selectedFile = null; selectedFiles = []; chipBase = [];
  $("src").value = ""; $("srcType").value = "auto"; $("localFile").value = ""; $("localFiles").value = ""; $("mediaTitle").textContent = "Nothing loaded"; setChips([]);
};
// drag a file onto the player
const pl = $("player");
pl.addEventListener("dragover", e => { e.preventDefault(); });
pl.addEventListener("drop", e => { e.preventDefault(); const fs = [...(e.dataTransfer?.files || [])]; if (!fs.length) return; selectedFiles = fs; selectedFile = fs.find(f => typeOf(f.name) === "hls") || fs[0]; $("src").value = ""; start(); });
