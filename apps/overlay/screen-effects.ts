// ev.io's full-screen effects while we play (its CustomPostFXRenderer and PersonalEffectsRenderer),
// drawn on the page over our canvas (ev.io's own renderer sleeps):
// (the hit direction's two red arcs are drawn with the picture: packages/render/src/screen-marks.ts)
// - an item or weapon pickup's white flash: alpha 0.5 × i², i fading from 1 over 0.5 s;
// - outside the battle royale zone: purple 0xA200FF at 0.6 (the pickup flash mixed in);
// - the zombie vignette: ev.io's own #vignetteDiv shown while we are a zombie.
// ev.io's red flash on getting hit is off in its build (ENABLE_RED_FLASH_ON_HIT), so not here.

export class ScreenEffects {
  private readonly flash: HTMLDivElement;
  private pickup = 0;
  private outside = false;
  private zombie = false;
  private last = performance.now();

  constructor(doc: Document) {
    this.flash = doc.createElement("div");
    this.flash.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:none";
  }

  pickedUp() { this.pickup = 1; }
  setOutsideZone(on: boolean) { this.outside = on; }
  setZombie(on: boolean) {
    if (on === this.zombie) return;
    this.zombie = on;
    const v = document.getElementById("vignetteDiv");
    if (v) v.style.display = on ? "" : "none";
  }

  /**
   * ev.io draws its minimap after these effects, so it keeps its colours: its place is cut out of the tint
   * (the render worker's: 150 px, 10 from the top right corner; the full map 3/4 of the height, in the middle).
   */
  setMinimap(shown: boolean, full: boolean) {
    const hole = (l: string, t: string, r: string, b: string) => `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${l} ${t}, ${r} ${t}, ${r} ${b}, ${l} ${b}, ${l} ${t})`;
    this.flash.style.clipPath = !shown ? "" : full ? hole("calc(50% - 37.5vh)", "12.5%", "calc(50% + 37.5vh)", "87.5%") : hole("calc(100% - 160px)", "10px", "calc(100% - 10px)", "160px");
  }

  /** every page frame while we play; off() when we stop */
  frame() {
    // added here, not when made: we are made at document start, before the page has any element
    // right after our canvas: over the drawing, under the HUD (the same z-index: the order decides)
    if (!this.flash.isConnected) {
      const canvas = document.getElementById("evio-client-canvas");
      if (canvas) canvas.after(this.flash); else document.documentElement.append(this.flash);
    }
    const now = performance.now(), dt = Math.min((now - this.last) / 1000, 0.1);
    this.last = now;
    this.pickup = Math.max(this.pickup - dt / 0.5, 0);
    const a = 0.5 * this.pickup * this.pickup;
    if (this.outside) {
      // mix(purple, white, a) at 0.6
      const r = 162 + (255 - 162) * a, g = 255 * a, b = 255;
      this.flash.style.display = "";
      this.flash.style.background = `rgba(${r | 0},${g | 0},${b},0.6)`;
    } else if (a > 0) {
      this.flash.style.display = "";
      this.flash.style.background = `rgba(255,255,255,${a})`;
    } else this.flash.style.display = "none";
  }

  off() {
    this.pickup = 0; this.outside = false;
    this.flash.style.display = "none";
    this.setZombie(false);
  }
}
