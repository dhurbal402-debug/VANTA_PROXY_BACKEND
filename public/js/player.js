// Custom player UI around a <video>. Streaming engines (hls.js / Shaka) plug in through an "adapter":
//   { qualities():[{id,label}], quality(): id|'auto', setQuality(id), autoLabel?():string,
//     audios():[{id,label}], audio(): id, setAudio(id),
//     subs():[{id,label}], sub(): id|-1, setSub(id), destroy() }
import { fmtTime } from "./util.js";

const $ = id => document.getElementById(id);
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];
const icon = (name, cls = "") => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
const store = {
  get(k, d) { try { const v = localStorage.getItem("vanta." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("vanta." + k, JSON.stringify(v)); } catch {} },
};

export class Player {
  constructor({ onToast = () => {}, onRetry = () => {} } = {}) {
    this.toast = onToast; this.onRetry = onRetry;
    this.root = $("player"); this.v = $("video"); this.adapter = null; this.page = null;
    this.hideT = null; this.clickT = null; this.dragging = false; this.title = "";
    this.fit = false;
    this.v.volume = store.get("volume", 1); this.v.muted = store.get("muted", false);
    this.speed = store.get("speed", 1);
    this.root.classList.add("empty-on");
    this.bind();
    this.syncVolume(); this.syncPlay(); this.syncSpeed();
    if (!document.pictureInPictureEnabled) $("pipBtn").hidden = true;
    if (!document.fullscreenEnabled && !this.v.webkitEnterFullscreen) $("fsBtn").hidden = true;
  }

  // ---------- public ----------
  setAdapter(a) { this.adapter?.destroy?.(); this.adapter = a || null; this.refreshExtras(); }
  setTitle(t) { this.title = t; $("uiTitle").textContent = t; this.mediaSession(); }
  showEmpty(on) { $("empty").hidden = !on; this.root.classList.toggle("empty-on", on); }
  showError(msg) { $("errorText").textContent = msg; $("error").hidden = false; $("spinner").hidden = true; }
  clearError() { $("error").hidden = true; }
  busy(on) { $("spinner").hidden = !on; }
  reset() {
    this.setAdapter(null); this.v.pause(); this.v.removeAttribute("src"); this.v.load();
    this.clearError(); this.busy(false); this.closeMenu(); this.showEmpty(true); this.setTitle("");
    $("liveBadge").hidden = true; this.paint();
  }
  refreshExtras() {
    const subs = this.adapter?.subs?.() || []; const native = [...this.v.textTracks].filter(t => ["subtitles", "captions"].includes(t.kind));
    $("ccBtn").hidden = false;
    $("ccBtn").title = subs.length || native.length ? "Choose subtitles" : "Subtitles (no tracks detected)";
    $("audioBtn").title = (this.adapter?.audios?.() || []).length ? "Choose audio track" : "Audio tracks (default only)";
    if (this.page) this.renderMenu(this.page);
  }

  // ---------- helpers ----------
  get isLive() { return this.v.duration === Infinity; }
  range() {
    const v = this.v;
    if (Number.isFinite(v.duration)) return { start: 0, end: v.duration };
    if (v.seekable.length) return { start: v.seekable.start(0), end: v.seekable.end(v.seekable.length - 1) };
    return { start: 0, end: 0 };
  }
  seekTo(t) {
    const { start, end } = this.range();
    if (end <= start) return;
    const target = Math.max(start, Math.min(end, t));
    // fastSeek asks the browser to seek with low latency (slightly approximate);
    // fall back to exact currentTime where the API is unavailable.
    if (typeof this.v.fastSeek === "function") this.v.fastSeek(target);
    else this.v.currentTime = target;
  }
  skip(d) { this.seekTo(this.v.currentTime + d); this.flash(d < 0 ? "back" : "fwd", `${Math.abs(d)} s`); }
  flash(name, text = "") {
    const f = $("flash"); f.querySelector("use").setAttribute("href", `#i-${name}`); f.querySelector("span").textContent = text;
    f.hidden = false; f.classList.remove("go"); void f.offsetWidth; f.classList.add("go");
    clearTimeout(this.flashT); this.flashT = setTimeout(() => { f.hidden = true; }, 600);
  }
  toggle() {
    if (this.root.classList.contains("empty-on")) return;
    if (this.v.paused || this.v.ended) { this.v.play().catch(() => {}); this.flash("play"); } else { this.v.pause(); this.flash("pause"); }
  }
  setVolume(x) { this.v.volume = Math.max(0, Math.min(1, x)); this.v.muted = this.v.volume === 0; this.flash(this.v.muted ? "mute" : "vol", `${Math.round(this.v.volume * 100)}%`); }
  toggleMute() { this.v.muted = !this.v.muted; if (!this.v.muted && this.v.volume === 0) this.v.volume = .5; }
  setSpeed(s) { this.speed = s; this.v.playbackRate = s; store.set("speed", s); this.syncSpeed(); }
  stepSpeed(dir) { const i = SPEEDS.indexOf(this.speed); const n = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 3 : i) + dir))]; this.setSpeed(n); this.flash("play", `${n}×`); }
  async fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (this.root.requestFullscreen) await this.root.requestFullscreen();
      else this.v.webkitEnterFullscreen?.();
    } catch { this.toast("Fullscreen isn't available here."); }
  }
  async pip() {
    try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await this.v.requestPictureInPicture(); }
    catch { this.toast("Picture in picture isn't available for this video."); }
  }
  theater() { const on = $("wrap").classList.toggle("wide"); $("theaterBtn").classList.toggle("on", on); }
  snapshot() {
    if (!this.v.videoWidth) return;
    try {
      const c = document.createElement("canvas"); c.width = this.v.videoWidth; c.height = this.v.videoHeight;
      c.getContext("2d").drawImage(this.v, 0, 0);
      c.toBlob(b => {
        if (!b) return this.toast("Couldn't capture this frame.");
        const a = document.createElement("a"); a.href = URL.createObjectURL(b);
        a.download = `${(this.title || "frame").replace(/[^\w.-]+/g, "_")}-${fmtTime(this.v.currentTime).replace(/:/g, "-")}.png`;
        a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); this.flash("cam", "Saved");
      }, "image/png");
    } catch { this.toast("Couldn't capture this frame."); }
  }
  toggleSubs() {
    const subs = this.adapter?.subs?.() || [];
    if (subs.length) { const cur = this.adapter.sub(); this.adapter.setSub(cur === -1 ? (subs[0].id) : -1); this.flash("cc", cur === -1 ? subs[0].label : "Off"); }
    else { const tr = [...this.v.textTracks].filter(t => ["subtitles", "captions"].includes(t.kind)); if (!tr.length) return; const on = tr.some(t => t.mode === "showing"); tr.forEach((t, i) => { t.mode = !on && i === 0 ? "showing" : "disabled"; }); this.flash("cc", on ? "Off" : tr[0].label || "On"); }
    this.paint();
  }

  // ---------- painting ----------
  paint() {
    const v = this.v, { start, end } = this.range(), dur = end - start;
    const pos = dur > 0 ? (v.currentTime - start) / dur : 0;
    const p = Math.max(0, Math.min(1, pos)) * 100;
    $("playedBar").style.width = p + "%"; $("thumb").style.left = p + "%";
    let b = 0; for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + .5 && v.buffered.end(i) >= v.currentTime) b = v.buffered.end(i);
    $("bufBar").style.width = (dur > 0 ? Math.min(1, Math.max(0, (b - start) / dur)) * 100 : 0) + "%";
    const live = this.isLive;
    $("liveBadge").hidden = !live;
    $("time").textContent = live ? `−${fmtTime(Math.max(0, end - v.currentTime))}` : `${fmtTime(v.currentTime)} / ${fmtTime(v.duration)}`;
    const s = $("scrub"); s.setAttribute("aria-valuenow", Math.round(p)); s.setAttribute("aria-valuetext", fmtTime(v.currentTime - start));
  }
  syncPlay() {
    const ended = this.v.ended, paused = this.v.paused;
    $("playBtn").innerHTML = icon(ended ? "replay" : paused ? "play" : "pause");
    $("playBtn").title = paused ? "Play (k)" : "Pause (k)"; $("playBtn").setAttribute("aria-label", paused ? "Play" : "Pause");
    this.root.classList.toggle("paused", paused); this.wake();
  }
  syncVolume() {
    const v = this.v, lvl = v.muted ? 0 : v.volume;
    $("muteBtn").innerHTML = icon(lvl === 0 ? "mute" : lvl < .5 ? "vol-low" : "vol");
    $("volume").value = lvl; $("volume").style.setProperty("--v", lvl * 100 + "%");
    store.set("volume", v.volume || store.get("volume", 1)); store.set("muted", v.muted);
  }
  syncSpeed() { this.v.playbackRate = this.speed; $("speedBtn").textContent = `${this.speed}×`; }
  wake() {
    this.root.classList.remove("idle"); clearTimeout(this.hideT);
    if (!this.v.paused && !this.menuOpen && !this.dragging) this.hideT = setTimeout(() => this.root.classList.add("idle"), 2600);
  }
  mediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: this.title || "Vanta" });
      const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
      h("play", () => this.v.play()); h("pause", () => this.v.pause());
      h("seekbackward", () => this.skip(-10)); h("seekforward", () => this.skip(10));
      h("seekto", d => this.seekTo(d.seekTime));
    } catch {}
  }

  // ---------- menu ----------
  get menuOpen() { return !$("menu").hidden; }
  closeMenu() { $("menu").hidden = true; this.page = null; $("gearBtn").classList.remove("on"); this.wake(); }
  openMenu(page = "root") { $("menu").hidden = false; $("gearBtn").classList.add("on"); this.renderMenu(page); this.wake(); }
  renderMenu(page) {
    this.page = page; const m = $("menu"), a = this.adapter;
    const row = (label, val, act, sel) => `<button type="button" data-act="${act}" class="${sel ? "sel" : ""}"><span class="grow">${label}</span>${val !== undefined ? `<span class="val">${val}${icon("next")}</span>` : `${icon("check", "tick")}`}</button>`;
    const head = t => `<div class="m-head"><button type="button" data-act="root" aria-label="Back" style="width:auto;padding:4px">${icon("prev")}</button>${t}</div>`;
    const quals = a?.qualities?.() || [], auds = a?.audios?.() || [], subs = a?.subs?.() || [];
    const nativeSubs = [...this.v.textTracks].filter(t => ["subtitles", "captions"].includes(t.kind));
    const allSubs = subs.length ? subs : nativeSubs.map((t,i) => ({id:i,label:t.label || t.language || `Track ${i+1}`}));
    const subCurrent = subs.length ? a.sub() : nativeSubs.findIndex(t => t.mode === "showing");
    const curQ = a?.quality?.() ?? "auto";
    const qLabel = curQ === "auto" ? `Auto${a?.autoLabel?.() ? " · " + a.autoLabel() : ""}` : (quals.find(q => String(q.id) === String(curQ))?.label || "Auto");
    if (page === "root") {
      m.innerHTML =
        row("Speed", `${this.speed}×`, "p:speed") +
        (quals.length ? row("Quality", qLabel, "p:quality") : "") +
        row("Audio", auds.length ? (auds.find(x => String(x.id) === String(a.audio()))?.label || "Default") : "Default", "p:audio") +
        row("Subtitles", allSubs.find(x => String(x.id) === String(subCurrent))?.label || "Off", "p:subs") +
        row("Loop", this.v.loop ? "On" : "Off", "loop") + row("Fill the frame", this.fit ? "On" : "Off", "fit");
    } else if (page === "speed") {
      m.innerHTML = head("Speed") + SPEEDS.map(s => row(s === 1 ? "Normal" : `${s}×`, undefined, "s:" + s, s === this.speed)).join("");
    } else if (page === "quality") {
      m.innerHTML = head("Quality") + row("Auto", undefined, "q:auto", curQ === "auto") + quals.map(q => row(q.label, undefined, "q:" + q.id, String(q.id) === String(curQ))).join("");
    } else if (page === "audio") {
      m.innerHTML = head("Audio") + (auds.length ? auds.map(x => row(x.label, undefined, "a:" + x.id, String(x.id) === String(a.audio()))).join("") : row("Default audio (no alternate tracks)", undefined, "root", true));
    } else if (page === "subs") {
      m.innerHTML = head("Subtitles") + row("Off", undefined, "c:-1", subCurrent === -1) + (allSubs.length ? allSubs.map(x => row(x.label, undefined, "c:" + x.id, String(x.id) === String(subCurrent))).join("") : row("No subtitles available", undefined, "root", false));
    }
  }
  menuClick(e) {
    const b = e.target.closest("button[data-act]"); if (!b) return; const act = b.dataset.act, a = this.adapter;
    if (act === "root") return this.renderMenu("root");
    if (act.startsWith("p:")) return this.renderMenu(act.slice(2));
    if (act === "loop") { this.v.loop = !this.v.loop; store.set("loop", this.v.loop); return this.renderMenu("root"); }
    if (act === "fit") { this.fit = !this.fit; this.root.classList.toggle("fill", this.fit); return this.renderMenu("root"); }
    const val = act.slice(2);
    if (act.startsWith("s:")) this.setSpeed(Number(val));
    else if (act.startsWith("q:")) a.setQuality(val === "auto" ? "auto" : val);
    else if (act.startsWith("a:")) a.setAudio(val);
    else if (act.startsWith("c:")) {
      if (a?.subs?.().length) a.setSub(Number(val));
      else [...this.v.textTracks].filter(t => ["subtitles", "captions"].includes(t.kind)).forEach((t,i) => { t.mode = i === Number(val) ? "showing" : "disabled"; });
    }
    this.renderMenu("root");
  }

  // ---------- events ----------
  bind() {
    const v = this.v, r = this.root;
    ["timeupdate", "progress", "durationchange", "seeked", "loadedmetadata"].forEach(e => v.addEventListener(e, () => this.paint()));
    v.addEventListener("play", () => this.syncPlay()); v.addEventListener("pause", () => this.syncPlay()); v.addEventListener("ended", () => this.syncPlay());
    v.addEventListener("volumechange", () => this.syncVolume());
    v.addEventListener("ratechange", () => { if (v.playbackRate !== this.speed) v.playbackRate = this.speed; });
    v.addEventListener("loadedmetadata", () => { v.playbackRate = this.speed; this.refreshExtras(); });
    v.addEventListener("waiting", () => this.busy(true)); v.addEventListener("seeking", () => { if (!v.paused) this.busy(true); });
    ["playing", "canplay", "seeked"].forEach(e => v.addEventListener(e, () => this.busy(false)));
    v.addEventListener("enterpictureinpicture", () => $("pipBtn").classList.add("on")); v.addEventListener("leavepictureinpicture", () => $("pipBtn").classList.remove("on"));
    v.textTracks?.addEventListener?.("addtrack", () => this.refreshExtras());
    document.addEventListener("fullscreenchange", () => { const f = document.fullscreenElement === r; $("fsBtn").innerHTML = icon(f ? "exit" : "full"); });

    $("playBtn").onclick = () => this.toggle(); $("backBtn").onclick = () => this.skip(-10); $("fwdBtn").onclick = () => this.skip(10);
    $("muteBtn").onclick = () => this.toggleMute();
    $("volume").oninput = e => { v.volume = Number(e.target.value); v.muted = v.volume === 0; };
    $("fsBtn").onclick = () => this.fullscreen(); $("pipBtn").onclick = () => this.pip(); $("theaterBtn").onclick = () => this.theater();
    $("audioBtn").onclick = () => this.menuOpen && this.page === "audio" ? this.closeMenu() : this.openMenu("audio");
    $("snapBtn").onclick = () => this.snapshot(); $("ccBtn").onclick = () => this.menuOpen && this.page === "subs" ? this.closeMenu() : this.openMenu("subs");
    $("speedBtn").onclick = () => this.menuOpen && this.page === "speed" ? this.closeMenu() : this.openMenu("speed");
    $("gearBtn").onclick = () => this.menuOpen ? this.closeMenu() : this.openMenu("root");
    $("menu").addEventListener("click", e => this.menuClick(e));
    $("retryBtn").onclick = () => this.onRetry();
    document.addEventListener("pointerdown", e => { if (this.menuOpen && !e.target.closest("#menu,#gearBtn,#ccBtn,#audioBtn,#speedBtn")) this.closeMenu(); });

    // click = play/pause (delayed so a double click can seek or go fullscreen), double click zones
    r.addEventListener("click", e => {
      if (e.target.closest(".dock,.error,.ui-top")) return;
      if (this.menuOpen) return;
      clearTimeout(this.clickT); this.clickT = setTimeout(() => this.toggle(), 210);
    });
    r.addEventListener("dblclick", e => {
      if (e.target.closest(".dock,.error")) return; clearTimeout(this.clickT);
      const x = (e.clientX - r.getBoundingClientRect().left) / r.clientWidth;
      if (x < .32) this.skip(-10); else if (x > .68) this.skip(10); else this.fullscreen();
    });
    ["mousemove", "touchstart", "pointermove", "keydown"].forEach(e => r.addEventListener(e, () => this.wake(), { passive: true }));
    r.addEventListener("mouseleave", () => { if (!v.paused && !this.menuOpen) this.root.classList.add("idle"); });

    // scrubbing
    const sc = $("scrub"), ratio = e => { const b = sc.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)); };
    const tip = e => { const { start, end } = this.range(), x = ratio(e), t = $("tip"); t.textContent = fmtTime(start + (end - start) * x); t.style.left = x * 100 + "%"; };
    sc.addEventListener("pointermove", e => { tip(e); if (this.dragging) { const { start, end } = this.range(); this.seekTo(start + (end - start) * ratio(e)); } });
    sc.addEventListener("pointerdown", e => { this.dragging = true; sc.classList.add("drag"); sc.setPointerCapture(e.pointerId); tip(e); const { start, end } = this.range(); this.seekTo(start + (end - start) * ratio(e)); e.stopPropagation(); });
    const up = () => { this.dragging = false; sc.classList.remove("drag"); this.wake(); };
    sc.addEventListener("pointerup", up); sc.addEventListener("pointercancel", up);
    sc.addEventListener("click", e => e.stopPropagation());
    sc.addEventListener("keydown", e => { if (e.key === "ArrowLeft") { this.skip(-5); e.preventDefault(); e.stopPropagation(); } if (e.key === "ArrowRight") { this.skip(5); e.preventDefault(); e.stopPropagation(); } });

    document.addEventListener("keydown", e => this.key(e));
  }

  key(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest?.("input:not([type=range]),textarea,select,dialog,[contenteditable],summary")) return;
    if (e.target.closest?.("button,a") && (e.key === " " || e.key === "Enter")) return; // let focused buttons activate normally
    if (this.root.classList.contains("empty-on")) return;
    const k = e.key, v = this.v; let handled = true;
    if (k === " " || k === "k" || k === "K") this.toggle();
    else if (k === "j" || k === "J") this.skip(-10);
    else if (k === "l" || k === "L") this.skip(10);
    else if (k === "ArrowLeft") this.skip(-5); else if (k === "ArrowRight") this.skip(5);
    else if (k === "ArrowUp") this.setVolume((v.muted ? 0 : v.volume) + .05); else if (k === "ArrowDown") this.setVolume((v.muted ? 0 : v.volume) - .05);
    else if (k === "m" || k === "M") this.toggleMute();
    else if (k === "f" || k === "F") this.fullscreen();
    else if (k === "t" || k === "T") this.theater();
    else if (k === "i" || k === "I") this.pip();
    else if (k === "c" || k === "C") this.toggleSubs();
    else if (k === "s" || k === "S") this.snapshot();
    else if (k === "<") this.stepSpeed(-1); else if (k === ">") this.stepSpeed(1);
    else if (k === "," && v.paused) this.seekTo(v.currentTime - 1 / 30); else if (k === "." && v.paused) this.seekTo(v.currentTime + 1 / 30);
    else if (/^[0-9]$/.test(k)) { const { start, end } = this.range(); this.seekTo(start + (end - start) * Number(k) / 10); }
    else if (k === "Home") this.seekTo(0); else if (k === "End") this.seekTo(this.range().end);
    else if (k === "Escape" && this.menuOpen) this.closeMenu(); else handled = false;
    if (handled) { e.preventDefault(); this.wake(); }
  }
}
