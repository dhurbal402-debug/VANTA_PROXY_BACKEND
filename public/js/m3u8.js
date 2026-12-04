// Minimal, tolerant HLS playlist parser (master + media). Pure functions, no DOM.
export function parseAttrs(s) {
  const o = {}; const re = /([A-Z0-9-]+)=("(?:[^"]*)"|[^,]*)/g; let m;
  while ((m = re.exec(s))) { let v = m[2]; if (v.startsWith('"')) v = v.slice(1, -1); o[m[1]] = v; }
  return o;
}
const abs = (u, base) => new URL(u, base).href;
export const isMasterText = t => /#EXT-X-STREAM-INF/.test(t);
export const looksLikeM3u8 = t => /^﻿?\s*#EXTM3U/.test(t);

export function parseMaster(text, base) {
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const variants = [], media = [], seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("#EXT-X-STREAM-INF:")) {
      const a = parseAttrs(l.slice(18)); let j = i + 1;
      while (j < lines.length && (!lines[j] || lines[j].startsWith("#"))) j++;
      const uri = lines[j]; if (!uri || uri.startsWith("#")) continue;
      const url = abs(uri, base); const [w, h] = (a.RESOLUTION || "").split("x").map(Number);
      const codecs = a.CODECS || "";
      const hasVideo = !!w || /avc1|hvc1|hev1|vp0?9|av01|dvh1/.test(codecs);
      const key = `${url}|${a.AUDIO || ""}`; if (seen.has(key)) continue; seen.add(key);
      variants.push({ url, bandwidth: +a.BANDWIDTH || 0, avgBandwidth: +a["AVERAGE-BANDWIDTH"] || 0, width: w || 0, height: h || 0,
        codecs, fps: +a["FRAME-RATE"] || 0, audioGroup: a.AUDIO || "", subtitleGroup: a.SUBTITLES || "", audioOnly: !hasVideo });
    } else if (l.startsWith("#EXT-X-MEDIA:")) {
      const a = parseAttrs(l.slice(13));
      media.push({ type: a.TYPE, group: a["GROUP-ID"], name: a.NAME || a.LANGUAGE || "Track", lang: a.LANGUAGE || "",
        url: a.URI ? abs(a.URI, base) : null, isDefault: a.DEFAULT === "YES", channels: a.CHANNELS || "" });
    }
  }
  variants.sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth));
  return { variants, media };
}

const hexIv = s => { const h = s.replace(/^0x/i, "").padStart(32, "0"); const o = new Uint8Array(16); for (let i = 0; i < 16; i++) o[i] = parseInt(h.substr(i * 2, 2), 16); return o; };

export function parseMedia(text, base) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let seq = 0, key = null, map = null, dur = 0, range = null, disc = false, endList = false, target = 0, type = "";
  const segs = [], lastEnd = new Map(); let unsupported = "";
  for (const l of lines) {
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = +l.split(":")[1] || 0;
    else if (l.startsWith("#EXT-X-TARGETDURATION:")) target = +l.split(":")[1] || 0;
    else if (l.startsWith("#EXT-X-PLAYLIST-TYPE:")) type = l.split(":")[1];
    else if (l === "#EXT-X-ENDLIST") endList = true;
    else if (l.startsWith("#EXT-X-DISCONTINUITY") && !l.startsWith("#EXT-X-DISCONTINUITY-")) disc = true;
    else if (l.startsWith("#EXT-X-KEY:")) {
      const a = parseAttrs(l.slice(11));
      if (!a.METHOD || a.METHOD === "NONE") key = null;
      else if (a.METHOD === "AES-128" && a.URI && !/^(skd|data):/i.test(a.URI)) key = { method: "AES-128", url: abs(a.URI, base), iv: a.IV ? hexIv(a.IV) : null };
      else { key = null; unsupported = `${a.METHOD}${a.KEYFORMAT && a.KEYFORMAT !== "identity" ? " (" + a.KEYFORMAT + ")" : ""}`; }
    } else if (l.startsWith("#EXT-X-MAP:")) {
      const a = parseAttrs(l.slice(11)); let r = null;
      if (a.BYTERANGE) { const [n, o] = a.BYTERANGE.split("@").map(Number); r = { length: n, offset: o || 0 }; }
      map = { url: abs(a.URI, base), range: r, key };
    } else if (l.startsWith("#EXTINF:")) dur = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith("#EXT-X-BYTERANGE:")) { const [n, o] = l.slice(17).split("@").map(Number); range = { length: n, offset: o }; }
    else if (!l.startsWith("#")) {
      const url = abs(l, base);
      if (range && range.offset === undefined) range.offset = lastEnd.get(url) || 0;
      if (range) lastEnd.set(url, range.offset + range.length);
      segs.push({ url, duration: dur, range, key, map, seq: seq++, disc });
      dur = 0; range = null; disc = false;
    }
  }
  const total = segs.reduce((s, x) => s + x.duration, 0);
  return { segments: segs, endList, targetDuration: target, totalDuration: total, playlistType: type, unsupported };
}
