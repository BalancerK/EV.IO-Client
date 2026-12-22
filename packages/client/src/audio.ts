// The game's sounds while we play (M3 step 3.6): the live worker decides them (world/src/sounds.ts)
// and places them from our camera; this plays them on the page with WebAudio. The files are ev.io's
// own, fetched from its server's sounds folder when first needed (nothing is shipped). The volume
// is ev.io's master volume (its Settings slider, Howler's volume) when ev.io's Howler can be read.

import { SOUND_FILES, type SoundPlay } from "../../world/src/sounds.ts";

/** ev.io's AudioLoader folder: dist_path_meta's content + "sounds/", or "../../sounds/" from the page. */
export function soundsBase(doc: Document, href: string): string {
  const meta = (doc.getElementById("dist_path_meta") as HTMLMetaElement | null)?.content ?? "";
  return new URL((meta !== "" && meta !== "DEV" ? meta : "../../") + "sounds/", href).href;
}

export class GameAudio {
  private ctx: AudioContext | null = null;
  private out: GainNode | null = null;
  private readonly buffers = new Map<string, Promise<AudioBuffer[]>>();
  private readonly loaded = new Map<string, AudioBuffer[]>();
  private readonly tagged = new Map<string, { src: AudioBufferSourceNode; gain: GainNode; pan: StereoPannerNode }>();
  readonly stats: Record<string, number> = {};
  lastError = "";

  private base = "";
  private readonly where: () => string;
  private readonly volume: () => number;
  private readonly ambientVolume: () => number;
  /**
   * where: the sounds folder, asked at the first start (ev.io's page sets it after we load);
   * ambientVolume: ev.io's ambient volume setting (a map's ambient track plays at twice it)
   */
  constructor(where: () => string, volume: () => number, ambientVolume: () => number = () => 0.5) { this.where = where; this.volume = volume; this.ambientVolume = ambientVolume; }

  /** On a user gesture (the takeover's key or click): make or wake the context, fetch the files. */
  start() {
    if (!this.ctx) {
      try { this.ctx = new AudioContext(); } catch { return; }
      this.out = this.ctx.createGain();
      this.out.connect(this.ctx.destination);
    }
    if (!this.base) this.base = this.where();
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    for (const name of Object.keys(SOUND_FILES)) this.load(name);
  }

  /** Our drawing stopped: hush what still plays (the reload, a switch). */
  stop() {
    for (const s of this.tagged.values()) { try { s.src.stop(); } catch { /* ended */ } }
    this.tagged.clear();
  }

  play(list: SoundPlay[]) {
    const ctx = this.ctx, out = this.out;
    this.stats["(received)"] = (this.stats["(received)"] ?? 0) + list.length;
    if (!ctx || !out) { this.stats["(no context)"] = (this.stats["(no context)"] ?? 0) + 1; return; }
    out.gain.value = Math.max(0, Math.min(1, this.volume()));
    for (const s of list) {
      if (s.stop) { this.stopTag(s.tag, s.fadeMs); continue; }
      if (s.update) {
        const t = s.tag ? this.tagged.get(s.tag) : undefined;
        if (t) { t.gain.gain.setTargetAtTime(s.volume * (s.ambient ? this.ambientVolume() : 1), ctx.currentTime, 0.02); t.pan.pan.value = s.pan; }
        continue;
      }
      const files = this.loaded.get(s.name);
      if (!files?.length) { this.stats["(not loaded) " + s.name] = (this.stats["(not loaded) " + s.name] ?? 0) + 1; this.load(s.name); continue; } // not fetched yet: ev.io's first play waits too, ours skips
      const src = ctx.createBufferSource();
      src.buffer = files[Math.floor(Math.random() * files.length)];
      src.loop = !!s.loop;
      const gain = ctx.createGain();
      gain.gain.value = s.volume * (s.ambient ? this.ambientVolume() : 1);
      let node: AudioNode = gain, pan: StereoPannerNode | null = null;
      // a tagged sound gets a panner even centred: its place can change while it plays
      if (s.pan || s.tag) { pan = ctx.createStereoPanner(); pan.pan.value = s.pan; gain.connect(pan); node = pan; }
      src.connect(gain); node.connect(out);
      if (s.tag) {
        this.stopTag(s.tag);
        const entry = { src, gain, pan: pan! };
        this.tagged.set(s.tag, entry);
        src.onended = () => { if (this.tagged.get(s.tag!) === entry) this.tagged.delete(s.tag!); };
      }
      src.start(ctx.currentTime + (s.delayMs ?? 0) / 1000);
      this.stats[s.name] = (this.stats[s.name] ?? 0) + 1;
    }
  }

  private stopTag(tag: string | undefined, fadeMs = 0) {
    const t = tag ? this.tagged.get(tag) : undefined;
    if (!t) return;
    const ctx = this.ctx;
    try {
      if (fadeMs > 0 && ctx) { t.gain.gain.setTargetAtTime(0, ctx.currentTime, fadeMs / 3000); t.src.stop(ctx.currentTime + fadeMs / 1000); }
      else t.src.stop();
    } catch { /* ended */ }
    this.tagged.delete(tag!);
  }

  private load(name: string) {
    const ctx = this.ctx, files = SOUND_FILES[name] ?? (/^https?:\/\//.test(name) ? [name] : undefined);
    if (!ctx || !files || this.buffers.has(name)) return;
    const p = Promise.all(files.map(async (f) => ctx.decodeAudioData(await (await fetch(/^https?:/.test(f) ? f : this.base + f)).arrayBuffer())));
    this.buffers.set(name, p);
    p.then((b) => this.loaded.set(name, b), (e) => { this.buffers.delete(name); this.lastError = name + " (" + this.base + files[0] + "): " + e; }); // a failed fetch is tried again next time
  }
}

/**
 * While we play, ev.io's sleeping game still runs its ticks, and with them some of its sounds:
 * those of the files we play are silenced so none plays twice (ev.io's Howl, when the page shows it).
 */
export function silenceEvioDoubles(win: any, asleep: () => boolean, onPlay: (file: string) => void = () => {}): boolean {
  const H = win.Howl?.prototype;
  if (!H || H.__evioClientSilenced) { if (H) H.__evioClientOnPlay = onPlay; return !!H; }
  H.__evioClientOnPlay = onPlay;
  const ours = new Set(Object.values(SOUND_FILES).flat());
  const play = H.play;
  H.__evioClientSilenced = true;
  H.play = function (this: any, ...a: unknown[]) {
    if (asleep()) {
      const src = String(Array.isArray(this._src) ? this._src[0] : this._src);
      const file = src.slice(src.indexOf("/sounds/") + 8);
      try { H.__evioClientOnPlay?.(file); } catch { /* the page's own */ }
      if (src.includes("/sounds/") && ours.has(file)) return undefined;
    }
    return play.apply(this, a);
  };
  return true;
}
