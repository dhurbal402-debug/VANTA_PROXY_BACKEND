import express from "express";
import cors from "cors";
import dns from "node:dns/promises";
import ipaddr from "ipaddr.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 4000;
const root = path.dirname(fileURLToPath(import.meta.url));
app.use(cors());
app.use(express.static(path.join(root, "public")));

function publicIp(address) {
  try { return ipaddr.parse(address).range() === "unicast"; }
  catch { return false; }
}
async function validateUrl(raw) {
  if (!raw) throw new Error("Source URL is required.");
  const u = new URL(raw);
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only HTTP/HTTPS sources are supported.");
  if (u.username || u.password) throw new Error("Credentials inside URLs are not supported.");
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new Error("Local upstream hosts are blocked.");
  const ips = await dns.lookup(host, { all: true });
  if (!ips.length || ips.some(x => !publicIp(x.address))) throw new Error("Private/non-public upstream hosts are blocked.");
  return u;
}
function proxied(url, headers) {
  const p = new URLSearchParams({ url: String(url) });
  for (const k of ["referer","origin","cookie"]) if (headers[k]) p.set(k,headers[k]);
  return `/api/stream?${p}`;
}
function rewriteHls(text, base, headers) {
  const px = uri => { try { const u = new URL(uri, base); return /^https?:$/.test(u.protocol) ? proxied(u, headers) : uri; } catch { return uri; } };
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${px(uri)}"`);
    return px(t);
  }).join("\n");
}
app.get("/api/health",(_req,res)=>res.json({ok:true}));
const FORWARD = ["referer", "origin", "cookie"];
const PASS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "content-disposition"];
const startsWithM3u8 = u8 => /^\uFEFF?\s*#EXTM3U/.test(new TextDecoder().decode(u8.subarray(0, 64)));

// Pure byte pipe: no transcoding, no merging. Forwards Range, and (unless ?raw=1) rewrites HLS playlists
// so every child URI also goes through this proxy. ?raw=1 returns playlists untouched for the browser-side downloader.
app.get("/api/stream", async (req, res) => {
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ac.abort(); });
  try {
    const target = await validateUrl(req.query.url);
    const raw = req.query.raw === "1";
    const headers = {};
    const fwd = {};
    for (const k of FORWARD) if (req.query[k]) headers[k] = fwd[k] = String(req.query[k]);
    if (req.headers["user-agent"]) headers["user-agent"] = req.headers["user-agent"];
    headers["accept-encoding"] = "identity";
    if (req.headers.range) headers.range = req.headers.range;
    const upstream = await fetch(target, { headers, redirect: "manual", signal: ac.signal });
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const loc = upstream.headers.get("location");
      if (!loc) return res.status(502).send("Redirect missing Location.");
      // The redirect target is validated again when the browser follows it back through the proxy.
      const p = proxied(new URL(loc, target), fwd);
      return res.redirect(upstream.status, raw ? p + "&raw=1" : p);
    }
    res.status(upstream.status);
    for (const k of PASS) { const v = upstream.headers.get(k); if (v) res.setHeader(k, v); }
    if (upstream.headers.get("content-encoding")) res.removeHeader("content-length");
    res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
    if (!upstream.body) return res.end();

    const type = upstream.headers.get("content-type") || "";
    const len = Number(upstream.headers.get("content-length") || 0);
    const maybePlaylist = upstream.ok && upstream.status === 200 && !req.headers.range &&
      (/\.m3u8?$/i.test(target.pathname) || /mpegurl/i.test(type) || ((!len || len < 3_000_000) && !/^(video|audio)\//i.test(type)));

    const reader = upstream.body.getReader();
    let first = await reader.read();
    if (maybePlaylist && !first.done && startsWithM3u8(first.value)) {
      const chunks = [first.value];
      for (;;) { const r = await reader.read(); if (r.done) break; chunks.push(r.value); }
      const text = new TextDecoder().decode(Buffer.concat(chunks));
      res.removeHeader("content-length");
      res.setHeader("Cache-Control", "no-store");
      res.type("application/vnd.apple.mpegurl").send(raw ? text : rewriteHls(text, target, fwd));
      return;
    }
    while (!first.done) {
      if (!res.write(first.value)) await new Promise(r => res.once("drain", r));
      first = await reader.read();
    }
    res.end();
  } catch (e) {
    if (ac.signal.aborted) return res.destroy();
    if (!res.headersSent) res.status(400).send(e.message || "Stream proxy failed.");
    else res.destroy(e);
  }
});
const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, () => console.log(`Player ready: http://localhost:${PORT}`));
