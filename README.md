# Vanta — stream player and downloader

Plain HTML/CSS/JS front end + a tiny Express **pass-through proxy**. No ffmpeg, no transcoding, no merging on the server.
The server only streams bytes to the browser (forwarding Range, Referer, Origin, Cookie). All muxing happens in the browser.

## Run
```
npm install
npm run dev      # http://localhost:4000
```
The server binds to 127.0.0.1 by default. Set `HOST=0.0.0.0` only if you add auth first (it is an open proxy otherwise).

## Source link
Paste any of: HLS **master** playlist, HLS **media** (sub) playlist, DASH `.mpd`, direct MP4/WebM/MKV/MOV, or choose a local file/folder.
URLs without an extension are sniffed (`#EXTM3U` / `<MPD`).

## Player
Play/pause, ±10 s, draggable seek bar with hover time and buffer, volume, speed (0.25–3×), quality (auto + manual),
audio tracks, subtitles, loop, fill frame, save frame (PNG), picture-in-picture, wide mode, fullscreen,
double-tap/click zones (left/right = ±10 s, centre = fullscreen), live badge, keyboard shortcuts (see page), media keys.

## Download
- **Master playlist**: lists every quality (resolution, bitrate, codec, estimated size). Tick one or many; each becomes its own file.
- **Media playlist / single quality**: downloads that quality.
- **Direct files**: saved as served.
- Separate HLS audio renditions are merged into the MP4 (pick the language if several).
- Output is a regular, seekable **MP4** (`.m4a` for audio-only), built in the browser from fMP4 or MPEG-TS segments (TS via mux.js).
- AES-128 encrypted HLS (key tag) is decrypted in the browser. Byte-range segments, `EXT-X-MAP`, retries and 6 parallel connections are handled.
- Chrome/Edge stream straight to disk (a file or folder picker opens). Other browsers collect in memory, then save.
- Local HLS folders work too (choose the whole folder).

## Limits
- DRM/SAMPLE-AES/Widevine/FairPlay streams cannot be downloaded. HEVC-in-TS falls back to a raw `.ts` file.
- DASH can be played but not downloaded yet.
- AES-128 needs HTTPS or localhost (WebCrypto).
- hls.js, Shaka and mux.js load from a CDN; self-host them for offline use.
- Only use sources you are allowed to access. Before any public deployment add auth, a host allow-list, rate limits and DNS-rebinding protection.
