// ev.io's full-screen effects while we play (its CustomPostFXRenderer and PersonalEffectsRenderer),
// drawn on the page over our canvas (ev.io's own renderer sleeps):
// - the hit direction: two red arcs around the middle (radius 0.5 and 0.45 of half the screen
//   height, 0.04 and 0.02 thick, π/4 wide) towards where the shot came from, fading over 0.5 s,
//   whiter while fresh; added on top (ev.io: additive);
// - an item or weapon pickup's white flash: alpha 0.5 × i², i fading from 1 over 0.5 s;
// - outside the battle royale zone: purple 0xA200FF at 0.6 (the pickup flash mixed in);
// - the zombie vignette: ev.io's own #vignetteDiv shown while we are a zombie.
// ev.io's red flash on getting hit is off in its build (ENABLE_RED_FLASH_ON_HIT), so not here.

const SVG = "http://www.w3.org/2000/svg";

export class ScreenEffects {
  private readonly flash: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly arcs: SVGPathElement[];
  private shotAngle = 0;
  private shot = 0;
  private pickup = 0;
  private outside = false;
  private zombie = false;
  private last = performance.now();

  constructor(doc: Document) {
    this.flash = doc.createElement("div");
    this.flash.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:none";
    this.svg = doc.createElementNS(SVG, "svg");
    this.svg.setAttribute("style", "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483646;display:none;mix-blend-mode:screen");
    this.arcs = [0, 1].map(() => {
      const p = doc.createElementNS(SVG, "path");
      p.setAttribute("fill", "none");
      this.svg.appendChild(p);
      return p;
    });
  }

  /** a damage event on us (ev.io's _handleGettingHit): the angle from our yaw to the shooter */
  shotFrom(angle: number) { this.shotAngle = angle; this.shot = 1; }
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
      if (canvas) canvas.after(this.flash, this.svg); else document.documentElement.append(this.flash, this.svg);
    }
    const now = performance.now(), dt = Math.min((now - this.last) / 1000, 0.1);
    this.last = now;
    this.pickup = Math.max(this.pickup - dt / 0.5, 0);
    this.shot = Math.max(this.shot - dt / 0.5, 0);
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
    if (this.shot > 0) {
      const w = innerWidth, h = innerHeight, unit = h / 2, cx = w / 2, cy = h / 2;
      const i = this.shot, white = 0.5 * Math.max(0, i - 0.8), bright = Math.min(1, 1.25 * i);
      const color = `rgb(255,${Math.round(255 * white)},${Math.round(255 * white)})`;
      [[0.5, 0.02], [0.45, 0.01]].forEach(([radius, half], k) => {
        const R = radius * unit, a0 = this.shotAngle - Math.PI / 8, a1 = this.shotAngle + Math.PI / 8;
        const p = (t: number) => `${(cx + R * Math.cos(t)).toFixed(1)} ${(cy - R * Math.sin(t)).toFixed(1)}`;
        const el = this.arcs[k];
        el.setAttribute("d", `M ${p(a0)} A ${R.toFixed(1)} ${R.toFixed(1)} 0 0 0 ${p(a1)}`);
        el.setAttribute("stroke", color);
        el.setAttribute("stroke-width", (2 * half * unit).toFixed(1));
        el.setAttribute("stroke-opacity", bright.toFixed(3));
      });
      this.svg.style.display = "";
    } else this.svg.style.display = "none";
  }

  off() {
    this.shot = 0; this.pickup = 0; this.outside = false;
    this.flash.style.display = "none"; this.svg.style.display = "none";
    this.setZombie(false);
  }
}
