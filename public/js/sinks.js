// Output targets. FileSink streams to disk (File System Access API); BlobSink buffers in memory.
export class BlobSink {
  constructor() { this.chunks = []; this.starts = []; this.size = 0; }
  async write(u8) { this.starts.push(this.size); this.chunks.push(u8); this.size += u8.length; }
  async patch(off, data) {
    for (let i = this.chunks.length - 1; i >= 0; i--) if (this.starts[i] <= off) {
      const c = this.chunks[i].slice(); c.set(data, off - this.starts[i]); this.chunks[i] = c; return;
    }
  }
  async close() {}
  blob(type) { return new Blob(this.chunks, { type }); }
}
export class FileSink {
  constructor(writable) { this.w = writable; }
  write(u8) { return this.w.write(u8); }
  patch(off, data) { return this.w.write({ type: "write", position: off, data }); }
  close() { return this.w.close(); }
  abort() { return this.w.abort?.().catch(() => {}); }
}
export function saveBlob(blob, name) {
  const a = document.createElement("a"), u = URL.createObjectURL(blob);
  a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 120000);
}
export const canStreamToDisk = () => typeof window !== "undefined" && "showSaveFilePicker" in window;

// Must be called directly from a click handler (needs user activation).
// Returns { open(name, ext, mime) -> {sink, finish()} } where finish() delivers the file.
export async function chooseTarget({ jobs, suggestedName, ext, mime }) {
  const mimeOf = e => (e === "mp4" ? "video/mp4" : e === "m4a" ? "audio/mp4" : e === "ts" ? "video/mp2t" : e === "mp3" ? "audio/mpeg" : e === "aac" ? "audio/aac" : "application/octet-stream");
  if (jobs > 1 && "showDirectoryPicker" in window) {
    const dir = await window.showDirectoryPicker({ mode: "readwrite" });
    return { streaming: true, where: dir.name, async open(name, e) {
      const fh = await dir.getFileHandle(name, { create: true });
      const sink = new FileSink(await fh.createWritable());
      return { sink, name, async finish() { await sink.close(); }, async discard() { await sink.abort(); } };
    } };
  }
  if (jobs === 1 && "showSaveFilePicker" in window) {
    const fh = await window.showSaveFilePicker({ suggestedName: `${suggestedName}.${ext}`, types: [{ description: ext.toUpperCase(), accept: { [mime || mimeOf(ext)]: [`.${ext}`] } }] });
    return { streaming: true, where: fh.name, async open(name) {
      const sink = new FileSink(await fh.createWritable());
      return { sink, name: fh.name, async finish() { await sink.close(); }, async discard() { await sink.abort(); } };
    } };
  }
  return { streaming: false, where: "Downloads", async open(name, e) {
    const sink = new BlobSink();
    return { sink, name, async finish() { saveBlob(sink.blob(mime || mimeOf(e)), name); }, async discard() {} };
  } };
}
