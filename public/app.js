const $ = id => document.getElementById(id);
const video = $("video");
let hls = null, shakaPlayer = null, selectedFile = null, selectedFiles = [], toastTimer, activeSourceUrl = "", activeKind = "";
let hlsLevels = [];

function notify(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3800);
}
function setStatus(message) { notify(message); }
function headers() {
  return {
    referer: $("referer").value.trim(),
    origin: $("origin").value.trim(),
    cookie: $("cookie").value.trim()
  };
}
function typeOf(name) {
  const n = String(name || "").split("?")[0].toLowerCase();
  if (n.endsWith(".m3u8")) return "hls";
  if (n.endsWith(".mpd")) return "dash";
  if (n.endsWith(".m3u")) return "m3u";
  return "file";
}
function proxy(url) {
  const p = new URLSearchParams({url});
  Object.entries(headers()).forEach(([k,v]) => { if(v) p.set(k,v); });
  return `/api/stream?${p}`;
}
function resetPlayer() {
  if(hls){hls.destroy();hls=null;}
  if(shakaPlayer){shakaPlayer.destroy().catch(()=>{});shakaPlayer=null;}
  video.pause(); video.removeAttribute("src"); video.load();
  $("quality").innerHTML='<option value="auto">Auto quality</option>';
  $("quality").dataset.engine="";
  hlsLevels=[];
  $("playPauseBtn").textContent="▶";
  $("seekBar").value=0;
}
function setQualityOptions(options, engine) {
  $("quality").innerHTML='<option value="auto">Auto quality</option>';
  options.forEach(o=>{
    const opt=document.createElement("option"); opt.value=o.value; opt.textContent=o.label; $("quality").appendChild(opt);
  });
  $("quality").dataset.engine=engine;
}
function titleFrom(name) {
  const clean=String(name||"Video").split("?")[0].split("/").pop();
  try{return decodeURIComponent(clean)||"Video";}catch{return clean||"Video";}
}
function showLoaded(name,kind) {
  $("emptyState").classList.add("hidden");
  $("mediaTitle").textContent=titleFrom(name);
  $("mediaSub").textContent=`${kind.toUpperCase()} · Ready to play`;
}
function parseAttributes(line) {
  const out={}; const re=/([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g; let m;
  while((m=re.exec(line))) out[m[1]]=m[3]??m[4];
  return out;
}
function resolvePlaylistUri(uri, baseUrl) {
  // The Express proxy rewrites HLS child URIs to /api/stream?url=... .
  // Unwrap those back to their actual upstream URLs before building download requests.
  if (uri.startsWith("/api/stream?")) {
    const rewritten = new URL(uri, window.location.origin);
    const original = rewritten.searchParams.get("url");
    if (!original) throw new Error("Invalid proxied playlist URL.");
    return original;
  }
  return new URL(uri, baseUrl).toString();
}
function localFilePath(file) {
  return String(file.webkitRelativePath || file.name).replace(/\\/g,"/");
}
function normalizeLocalPath(path) {
  const parts=[];
  for(const part of String(path).replace(/\\/g,"/").split("/")){
    if(!part||part===".")continue;
    if(part==="..")parts.pop();else parts.push(part);
  }
  return parts.join("/");
}
function localResolve(uri, playlistPath) {
  if(/^https?:\/\//i.test(uri)) return {url:uri};
  const base=playlistPath.split("/");base.pop();
  return {path:normalizeLocalPath([...base,uri].join("/"))};
}
async function buildLocalHlsUrl(playlistFile) {
  const map=new Map(selectedFiles.map(f=>[localFilePath(f),f]));
  const created=[];
  const makeUrl=blob=>{const u=URL.createObjectURL(blob);created.push(u);return u;};
  const build=async(file,depth=0)=>{
    if(depth>5)throw new Error("HLS playlist nesting is too deep.");
    let text=await file.text(), path=localFilePath(file);
    if(text.includes("#EXT-X-KEY"))throw new Error("Encrypted local HLS playback is not supported.");
    const lines=text.split(/\r?\n/), out=[];
    for(const raw of lines){
      const line=raw.trim();
      if(!line){out.push(raw);continue;}
      if(line.startsWith("#EXT-X-STREAM-INF")){
        out.push(raw);continue;
      }
      if(line.startsWith("#EXT-X-MAP:")){
        const attrs=parseAttributes(line), resolved=localResolve(attrs.URI,path);
        if(resolved.url){out.push(raw);continue;}
        const asset=map.get(resolved.path);
        if(!asset)throw new Error(`Missing local HLS file: ${resolved.path}`);
        const url=makeUrl(asset);
        out.push(raw.replace(/URI="[^"]*"/,`URI="${url}"`));
        continue;
      }
      if(line.startsWith("#")){out.push(raw);continue;}
      const resolved=localResolve(line,path);
      if(resolved.url){out.push(raw);continue;}
      const asset=map.get(resolved.path);
      if(!asset)throw new Error(`Missing local HLS file: ${resolved.path}. Select the folder containing the playlist and all segments.`);
      if(/\.m3u8?$/i.test(asset.name)){
        out.push(await build(asset,depth+1));
      }else{
        out.push(makeUrl(asset));
      }
    }
    return makeUrl(new Blob([out.join("\n")],{type:"application/vnd.apple.mpegurl"}));
  };
  try{return await build(playlistFile);}
  catch(e){created.forEach(URL.revokeObjectURL);throw e;}
}
async function loadLocalM3u(file) {
  const text=await file.text();
  const entries=text.split(/\r?\n/).map(x=>x.trim()).filter(x=>x&&!x.startsWith("#"));
  if(!entries.length)throw new Error("This M3U playlist has no media entries.");
  const target=entries[0];
  if(/^https?:\/\//i.test(target)){
    const ext=typeOf(target);
    if(ext==="hls")return loadHls(proxy(target),false);
    if(ext==="dash")return loadDash(proxy(target));
    video.src=proxy(target);await video.play();return;
  }
  const resolved=localResolve(target,localFilePath(file));
  const asset=selectedFiles.find(f=>localFilePath(f)===resolved.path);
  if(!asset)throw new Error(`M3U entry not found: ${resolved.path}. Select the playlist folder with its media files.`);
  video.src=URL.createObjectURL(asset);await video.play();
}
async function loadHls(source, local=false) {
  if(local) source=await buildLocalHlsUrl(selectedFile);
  if(window.Hls && Hls.isSupported()) {
    hls=new Hls({enableWorker:true,lowLatencyMode:false});
    hls.loadSource(source); hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED,(_e,data)=>{
      hlsLevels=data.levels.map((l,i)=>({index:i,height:l.height||0,bitrate:l.bitrate||0}));
      setQualityOptions(hlsLevels.map(l=>({value:l.index,label:l.height?`${l.height}p`:`${Math.round(l.bitrate/1000)} kbps`})),"hls");
      video.play().catch(()=>{});
    });
    hls.on(Hls.Events.ERROR,(_e,d)=>{if(d.fatal)setStatus(`HLS error: ${d.details}`);});
  } else {
    video.src=source; await video.play();
  }
}
async function loadDash(source) {
  if(!window.shaka) throw new Error("Shaka Player failed to load. Check your internet connection.");
  shaka.polyfill.installAll();
  if(!shaka.Player.isBrowserSupported()) throw new Error("This browser does not support DASH playback.");
  shakaPlayer=new shaka.Player();
  await shakaPlayer.attach(video); await shakaPlayer.load(source);
  const tracks=shakaPlayer.getVariantTracks();
  const unique=[...new Map(tracks.filter(t=>t.height).map(t=>[`${t.height}-${t.bandwidth}`,t])).values()];
  setQualityOptions(unique.map(t=>({value:t.id,label:`${t.height}p`})),"dash");
  await video.play();
}
$("playBtn").addEventListener("click",async()=>{
  const url=$("src").value.trim();
  if(!selectedFile&&!url){setStatus("Add a source URL or select a file.");return;}
  resetPlayer();
  const name=selectedFile?.name||url, kind=typeOf(name);
  activeSourceUrl=url; activeKind=kind;
  try{
    if(kind==="hls") await loadHls(selectedFile?null:proxy(url),Boolean(selectedFile));
    else if(kind==="dash"){
      if(selectedFile) throw new Error("Select a hosted MPD URL. A local MPD needs its referenced media files too.");
      await loadDash(proxy(url));
    } else if(kind==="m3u"){if(!selectedFile)throw new Error("Enter a hosted M3U URL instead.");await loadLocalM3u(selectedFile);}
    else {video.src=selectedFile?URL.createObjectURL(selectedFile):proxy(url);await video.play();}
    showLoaded(name,kind); setStatus("Playback started.");
  }catch(e){setStatus(`Playback error: ${e.message}`);}
});

$("quality").addEventListener("change",()=>{
  const v=$("quality").value, engine=$("quality").dataset.engine;
  if(engine==="hls"&&hls) hls.currentLevel=v==="auto"?-1:Number(v);
  if(engine==="dash"&&shakaPlayer){
    if(v==="auto") shakaPlayer.configure({abr:{enabled:true}});
    else {shakaPlayer.configure({abr:{enabled:false}});const t=shakaPlayer.getVariantTracks().find(x=>x.id===Number(v));if(t)shakaPlayer.selectVariantTrack(t,true);}
  }
});

function fmt(seconds) {
  if(!Number.isFinite(seconds)||seconds<0)return "00:00";
  const s=Math.floor(seconds), h=Math.floor(s/3600), m=Math.floor((s%3600)/60), sec=s%60;
  return h?`${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`:`${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`;
}
video.addEventListener("timeupdate",()=>{
  $("currentTime").textContent=fmt(video.currentTime);
  $("duration").textContent=fmt(video.duration);
  if(Number.isFinite(video.duration)&&video.duration>0)$("seekBar").value=Math.round(video.currentTime/video.duration*1000);
});
video.addEventListener("loadedmetadata",()=>{$("duration").textContent=fmt(video.duration);});
video.addEventListener("play",()=>{$("playPauseBtn").textContent="Ⅱ";});
video.addEventListener("pause",()=>{$("playPauseBtn").textContent="▶";});
$("playPauseBtn").addEventListener("click",()=>{if(video.paused)video.play().catch(()=>{});else video.pause();});
$("seekBar").addEventListener("input",()=>{if(Number.isFinite(video.duration)&&video.duration>0)video.currentTime=(Number($("seekBar").value)/1000)*video.duration;});
$("volumeBar").addEventListener("input",()=>{video.volume=Number($("volumeBar").value);video.muted=video.volume===0;$("muteBtn").textContent=video.muted?"🔇":"🔊";});
$("muteBtn").addEventListener("click",()=>{video.muted=!video.muted;$("muteBtn").textContent=video.muted?"🔇":"🔊";});
$("fullscreenBtn").addEventListener("click",async()=>{
  const stage=$("playerStage");
  try{if(!document.fullscreenElement)await stage.requestFullscreen();else await document.exitFullscreen();}catch(e){setStatus("Fullscreen is not available.");}
});

function saveBlob(blob,name){
  const a=document.createElement("a"),u=URL.createObjectURL(blob);a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),60000);
}
function progress(done,total,label){
  $("progressWrap").hidden=false;
  const pct=total?Math.round(done/total*100):0;
  $("progressBar").style.width=`${pct}%`; $("progressPct").textContent=`${pct}%`; $("progressText").textContent=label;
}
async function fetchBlob(url){
  const r=await fetch(url);if(!r.ok)throw new Error(`Request failed (${r.status})`);return r.blob();
}
function selectedHlsVariant(variants) {
  const q=$("quality").value;
  if(q==="auto") return variants.reduce((best,v)=>v.height>best.height?v:best,variants[0]);
  const level=hlsLevels.find(x=>String(x.index)===String(q));
  if(!level)return variants.reduce((best,v)=>v.height>best.height?v:best,variants[0]);
  return variants.reduce((best,v)=>{
    const score=Math.abs((v.height||0)-(level.height||0));
    const bestScore=Math.abs((best.height||0)-(level.height||0));
    return score<bestScore?v:best;
  },variants[0]);
}
async function downloadHls(masterUrl) {
  // Always download actual media segments; never save the .m3u8 manifest as the video.
  const response=await fetch(proxy(masterUrl));
  if(!response.ok)throw new Error(`Playlist request failed (${response.status})`);
  const manifest=await response.text();
  let mediaText=manifest, mediaUrl=masterUrl, chosenLabel="source quality";
  if(manifest.includes("#EXT-X-STREAM-INF")){
    const lines=manifest.split(/\r?\n/),variants=[];
    for(let i=0;i<lines.length;i++){
      if(lines[i].startsWith("#EXT-X-STREAM-INF")){
        const a=parseAttributes(lines[i]);let j=i+1;while(j<lines.length&&!lines[j].trim())j++;
        if(lines[j]&&!lines[j].startsWith("#"))variants.push({url:resolvePlaylistUri(lines[j].trim(),masterUrl),height:Number(a.RESOLUTION?.split("x")[1]||0),bandwidth:Number(a.BANDWIDTH||0)});
      }
    }
    if(!variants.length)throw new Error("No quality variants found in the HLS master playlist.");
    const chosen=selectedHlsVariant(variants);
    chosenLabel=chosen.height?`${chosen.height}p`:"selected";
    mediaUrl=chosen.url;
    const r=await fetch(proxy(mediaUrl));if(!r.ok)throw new Error("Could not load selected quality playlist.");
    mediaText=await r.text();
  }
  if(!mediaText.includes("#EXT-X-ENDLIST"))throw new Error("This is a live HLS stream. Download requires a completed VOD playlist.");
  if(mediaText.includes("#EXT-X-KEY"))throw new Error("Encrypted HLS is not supported by this browser-side downloader.");
  const lines=mediaText.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const segments=lines.filter(x=>!x.startsWith("#")).map(x=>resolvePlaylistUri(x,mediaUrl));
  if(!segments.length)throw new Error("No video segments found in the selected quality.");
  const mapLine=lines.find(x=>x.startsWith("#EXT-X-MAP:"));
  const mapUri=mapLine?parseAttributes(mapLine).URI:null;

  const firstResponse=await fetch(proxy(segments[0]));
  if(!firstResponse.ok)throw new Error("Could not fetch first video segment.");
  const firstBuffer=await firstResponse.arrayBuffer();
  const firstBytes=new Uint8Array(firstBuffer);
  const looksTs=firstBytes.length>188&&firstBytes[0]===0x47;

  if(looksTs){
    if(!window.muxjs)throw new Error("Browser muxer did not load. Check internet connection.");
    // One transmuxer instance receives every TS segment, then flushes once to produce an MP4 init segment and media fragments.
    const transmuxer=new muxjs.mp4.Transmuxer({remux:true});
    const mp4Parts=[];
    transmuxer.on("data",segment=>{
      if(segment.initSegment?.byteLength)mp4Parts.push(segment.initSegment);
      if(segment.data?.byteLength)mp4Parts.push(segment.data);
    });
    let muxError=null;
    transmuxer.on("error",err=>{muxError=err;});
    transmuxer.push(firstBytes);
    progress(1,segments.length,`Transmuxing ${chosenLabel} · segment 1/${segments.length}`);
    for(let i=1;i<segments.length;i++){
      const buf=await (await fetch(proxy(segments[i]))).arrayBuffer();
      transmuxer.push(new Uint8Array(buf));
      progress(i+1,segments.length,`Transmuxing ${chosenLabel} · segment ${i+1}/${segments.length}`);
    }
    transmuxer.flush();
    if(muxError)throw new Error(`MP4 muxing failed: ${muxError.message||muxError}`);
    if(!mp4Parts.length)throw new Error("The browser muxer could not create a playable MP4 from this stream's codecs.");
    saveBlob(new Blob(mp4Parts,{type:"video/mp4"}),`${titleFrom(masterUrl).replace(/\.m3u8$/i,"")||"video"}-${chosenLabel}.mp4`);
    return;
  }

  // Fragmented MP4 HLS: append initialization segment and every media fragment in order.
  if(!mapUri)throw new Error("Unknown HLS segment format; no EXT-X-MAP initialization segment was provided.");
  const chunks=[await fetchBlob(proxy(resolvePlaylistUri(mapUri,mediaUrl))),new Blob([firstBuffer])];
  progress(1,segments.length,`Downloading ${chosenLabel} · segment 1/${segments.length}`);
  for(let i=1;i<segments.length;i++){
    chunks.push(await fetchBlob(proxy(segments[i])));
    progress(i+1,segments.length,`Downloading ${chosenLabel} · segment ${i+1}/${segments.length}`);
  }
  saveBlob(new Blob(chunks,{type:"video/mp4"}),`${titleFrom(masterUrl).replace(/\.m3u8$/i,"")||"video"}-${chosenLabel}.mp4`);
}

function normalizeLocalPath(path) {
  const out=[];
  for(const part of String(path).replace(/\\/g,"/").split("/")){
    if(!part || part===".") continue;
    if(part==="..") out.pop(); else out.push(part);
  }
  return out.join("/");
}
function localPathOf(file) {
  return normalizeLocalPath(file.webkitRelativePath || file.name);
}
function resolveLocalUri(uri, playlistPath) {
  if(/^https?:\/\//i.test(uri)) return {remote:uri};
  if(uri.startsWith("data:")) throw new Error("Data URI segments are not supported.");
  const base=playlistPath.split("/"); base.pop();
  return {path:normalizeLocalPath([...base, ...uri.replace(/\\/g,"/").split("/")].join("/"))};
}
async function downloadLocalHls(playlistFile, fileList) {
  const fileMap=new Map(fileList.map(f=>[localPathOf(f),f]));
  const playlistPath=localPathOf(playlistFile);
  const readText=async path=>{
    const f=fileMap.get(path);
    if(!f) throw new Error(`Missing playlist/variant file: ${path}. Select the complete folder containing the playlist and all segments.`);
    return await f.text();
  };
  const getLocalBlob=async uri=>{
    if(uri.remote) return await fetchBlob(proxy(uri.remote));
    const f=fileMap.get(uri.path);
    if(!f) throw new Error(`Missing media segment: ${uri.path}. Select the complete folder containing all playlist segments.`);
    return new Blob([await f.arrayBuffer()]);
  };

  let mediaPath=playlistPath;
  let mediaText=await readText(mediaPath);
  let chosenLabel="source quality";
  if(mediaText.includes("#EXT-X-STREAM-INF")){
    const lines=mediaText.split(/\r?\n/), variants=[];
    for(let i=0;i<lines.length;i++){
      if(lines[i].trim().startsWith("#EXT-X-STREAM-INF")){
        const attrs=parseAttributes(lines[i]); let j=i+1;
        while(j<lines.length&&!lines[j].trim()) j++;
        if(lines[j]&&!lines[j].trim().startsWith("#")){
          const resolved=resolveLocalUri(lines[j].trim(),mediaPath);
          variants.push({path:resolved.path,remote:resolved.remote,height:Number(attrs.RESOLUTION?.split("x")[1]||0),bitrate:Number(attrs.BANDWIDTH||0)});
        }
      }
    }
    if(!variants.length) throw new Error("No media variants found in the local master playlist.");
    const chosen=selectedHlsVariant(variants);
    mediaPath=chosen.path; chosenLabel=chosen.height?`${chosen.height}p`:"selected";
    if(chosen.remote){
      // A local master playlist may reference a hosted child playlist.
      await downloadHls(chosen.remote);
      return;
    }
    mediaText=await readText(mediaPath);
  }
  if(!mediaText.includes("#EXT-X-ENDLIST")) throw new Error("This is a live HLS playlist. Download requires a completed VOD playlist.");
  if(mediaText.includes("#EXT-X-KEY")) throw new Error("Encrypted HLS is not supported by this browser-side downloader.");

  const lines=mediaText.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const segmentUris=lines.filter(x=>!x.startsWith("#")).map(x=>resolveLocalUri(x,mediaPath));
  if(!segmentUris.length) throw new Error("No media segments found in the local playlist.");
  const mapLine=lines.find(x=>x.startsWith("#EXT-X-MAP:"));
  const mapUri=mapLine?resolveLocalUri(parseAttributes(mapLine).URI,mediaPath):null;

  const firstBlob=await getLocalBlob(segmentUris[0]);
  const firstBuffer=await firstBlob.arrayBuffer();
  const firstBytes=new Uint8Array(firstBuffer);
  const looksTs=firstBytes.length>188&&firstBytes[0]===0x47;
  const baseName=titleFrom(playlistFile.name).replace(/\.m3u8?$/i,"")||"video";

  if(looksTs){
    if(!window.muxjs) throw new Error("Browser muxer did not load. Check your internet connection.");
    const transmuxer=new muxjs.mp4.Transmuxer({remux:true}), parts=[];
    let muxError=null;
    transmuxer.on("data",s=>{if(s.initSegment?.byteLength)parts.push(s.initSegment);if(s.data?.byteLength)parts.push(s.data);});
    transmuxer.on("error",e=>{muxError=e;});
    transmuxer.push(firstBytes);
    progress(1,segmentUris.length,`Transmuxing local ${chosenLabel} · 1/${segmentUris.length}`);
    for(let i=1;i<segmentUris.length;i++){
      const b=await (await getLocalBlob(segmentUris[i])).arrayBuffer();
      transmuxer.push(new Uint8Array(b));
      progress(i+1,segmentUris.length,`Transmuxing local ${chosenLabel} · ${i+1}/${segmentUris.length}`);
    }
    transmuxer.flush();
    if(muxError) throw new Error(`MP4 muxing failed: ${muxError.message||muxError}`);
    if(!parts.length) throw new Error("Could not create MP4 from these local segment codecs.");
    saveBlob(new Blob(parts,{type:"video/mp4"}),`${baseName}-${chosenLabel}.mp4`);
    return;
  }

  if(!mapUri) throw new Error("Unknown local HLS segment format. No EXT-X-MAP initialization segment was found.");
  const chunks=[await getLocalBlob(mapUri),firstBlob];
  progress(1,segmentUris.length,`Downloading local ${chosenLabel} · 1/${segmentUris.length}`);
  for(let i=1;i<segmentUris.length;i++){
    chunks.push(await getLocalBlob(segmentUris[i]));
    progress(i+1,segmentUris.length,`Downloading local ${chosenLabel} · ${i+1}/${segmentUris.length}`);
  }
  saveBlob(new Blob(chunks,{type:"video/mp4"}),`${baseName}-${chosenLabel}.mp4`);
}

$("downloadBtn").addEventListener("click",async()=>{
  try{
    $("progressWrap").hidden=true;
    if(selectedFile){
      if(typeOf(selectedFile.name)==="hls"){
        await downloadLocalHls(selectedFile, selectedFiles);
        setStatus("Local HLS segments assembled into a playable MP4. Download started.");
        return;
      }
      if(typeOf(selectedFile.name)==="m3u") {
        throw new Error("M3U text playlists are not video streams. Select an M3U8 HLS playlist.");
      }
      saveBlob(selectedFile,selectedFile.name);
      setStatus("Original selected video file download started.");
      return;
    }
    if(!activeSourceUrl)throw new Error("Load a video source first.");
    if(activeKind==="hls"){
      await downloadHls(activeSourceUrl);
      setStatus("Playable MP4 was assembled in your browser. Download started.");
      return;
    }
    if(activeKind==="dash"){
      throw new Error("DASH-to-MP4 merging is not included yet. No manifest download will be started.");
    }
    const blob=await fetchBlob(proxy(activeSourceUrl));
    saveBlob(blob,titleFrom(activeSourceUrl));
    setStatus("Video file download started.");
  }catch(e){setStatus(`Download error: ${e.message}`);}
});
$("localFile").addEventListener("change",e=>{
  selectedFiles=Array.from(e.target.files||[]);
  selectedFile=selectedFiles.find(f=>typeOf(f.name)==="hls")||selectedFiles[0]||null;
  if(selectedFile){
    $("src").value="";
    if(typeOf(selectedFile.name)==="hls" && selectedFiles.length>1)
      setStatus(`Selected playlist ${selectedFile.name} with ${selectedFiles.length-1} accompanying file(s).`);
    else setStatus(`Selected ${selectedFile.name}`);
  }
});
$("src").addEventListener("input",()=>{if($("src").value.trim()){selectedFile=null;selectedFiles=[];$("localFile").value="";}});
$("clearBtn").addEventListener("click",()=>{
  resetPlayer();selectedFile=null;selectedFiles=[];activeSourceUrl="";activeKind="";
  $("src").value="";$("localFile").value="";
  $("mediaTitle").textContent="No media loaded";$("mediaSub").textContent="Your source details will appear here.";
  $("emptyState").classList.remove("hidden");$("progressWrap").hidden=true;setStatus("Player cleared.");
});
