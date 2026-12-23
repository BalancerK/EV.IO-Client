// The crosshair and the sniper scope over our drawing while we play (M3 step 3.3), as ev.io's
// PersonalEffectsRenderer draws them: four white 2 px lines, 12 px long, 3 px + 312 px per unit of
// spread from the middle; the player's own crosshair image instead when they set one (ev.io swaps
// its canvas for <img id="custom_crosshair">); for a weapon with a scope image (zoomImg) the
// crosshair fades out and ev.io's sniper-zoom.png fades in, 2.9 m wide at 1 m in front of the eye.

/** What the render worker works out each frame; sent only when it changes. */
export interface CrosshairMessage {
  type: "crosshair";
  /** the default crosshair (lines or the player's image) */
  show: boolean;
  /** the lines' gap from the middle in px (3 + 312 × spread) and their opacity (1 - scope) */
  gap: number; alpha: number;
  /** the scope image's opacity, and its size in screen heights */
  scope: number; scopeSize: number;
  /** the weapon draws no default crosshair (the player's image is hidden too) */
  noDefault: boolean;
}

/** The crosshair state for a frame; null hides everything. */
export function crosshairState(o: { health: number; examining: boolean; spread: number; zoomImg: boolean; zooming: boolean; scopeLerp: number; noDefault: boolean; fov: number; /** no lines: the full map is open, or the mode has no shooting */ off?: boolean }): CrosshairMessage | null {
  if (o.examining) return null;
  let scope = 0;
  if (o.zoomImg) scope = o.zooming ? o.scopeLerp : 1 - o.scopeLerp;
  const scopeSize = 2.9 / (2 * Math.tan((o.fov * Math.PI) / 360));
  return {
    type: "crosshair", show: o.health > 0 && !o.noDefault && !o.off, gap: Math.round((3 + 312 * o.spread) * 2) / 2,
    alpha: Math.round((1 - scope) * 50) / 50, scope: Math.round(scope * 50) / 50, scopeSize: Math.round(scopeSize * 100) / 100, noDefault: o.noDefault,
  };
}

export const sameCrosshair = (a: CrosshairMessage | null, b: CrosshairMessage | null) =>
  a === b || (!!a && !!b && a.show === b.show && a.gap === b.gap && a.alpha === b.alpha && a.scope === b.scope && a.scopeSize === b.scopeSize && a.noDefault === b.noDefault);

/** The page side: elements over our canvas, redrawn only when a message arrives. */
export class CrosshairView {
  private readonly lines = document.createElement("canvas");
  private readonly scope = document.createElement("img");
  private custom: HTMLImageElement | null = null;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(scopeUrl: string, z: string) {
    const lines = this.lines, size = 200;
    lines.width = lines.height = size;
    Object.assign(lines.style, { position: "fixed", left: "50%", top: "50%", width: size + "px", height: size + "px", transform: "translate(-50%, -50%)", pointerEvents: "none", zIndex: z, display: "none" });
    this.ctx = lines.getContext("2d")!;
    Object.assign(this.scope.style, { position: "fixed", left: "50%", top: "50%", transform: "translate(-50%, -50%)", pointerEvents: "none", zIndex: z, display: "none", opacity: "0" });
    this.scope.src = scopeUrl;
    // the scope's shade under the HUD, as in ev.io (the same z-index: the order decides)
    const hud = document.getElementById("evio-client-hud");
    if (hud) hud.before(this.scope); else document.documentElement.append(this.scope);
    document.documentElement.append(lines);
  }

  /**
   * What ev.io's page shows: the player's own crosshair (its custom_crosshair image) if set, and the
   * crosshair's opacity (ev.io's style: .5; a UI mod may change it).
   */
  copyFromPage() {
    const canvas = document.getElementById("canvas_crosshair"), img = document.getElementById("custom_crosshair") as HTMLImageElement | null;
    const shown = canvas ?? img;
    const opacity = shown ? getComputedStyle(shown).opacity : "1";
    this.lines.style.opacity = opacity;
    this.useCustom(img?.src || null);
    if (this.custom) this.custom.style.opacity = opacity;
  }

  /** The player's own crosshair image, or none. */
  useCustom(src: string | null) {
    this.custom?.remove();
    this.custom = null;
    if (!src) return;
    const img = document.createElement("img");
    img.src = src;
    Object.assign(img.style, { position: "fixed", left: "50%", top: "50%", transform: "translate(-50%, -50%)", pointerEvents: "none", zIndex: this.lines.style.zIndex, display: "none" });
    document.documentElement.append(img);
    this.custom = img;
  }

  update(m: CrosshairMessage | null) {
    const c = this.ctx, w = this.lines.width, h = this.lines.height;
    c.clearRect(0, 0, w, h);
    if (this.custom) {
      this.lines.style.display = "none";
      this.custom.style.display = m && !m.noDefault ? "block" : "none";
    } else if (m?.show) {
      this.lines.style.display = "block";
      const x = 0.5 * w, y = 0.5 * h, g = m.gap, l = g + 12;
      c.globalAlpha = m.alpha;
      c.beginPath();
      c.moveTo(x, y - l); c.lineTo(x, y - g);
      c.moveTo(x, y + l); c.lineTo(x, y + g);
      c.moveTo(x - l, y); c.lineTo(x - g, y);
      c.moveTo(x + l, y); c.lineTo(x + g, y);
      c.lineWidth = 2;
      c.strokeStyle = "white";
      c.stroke();
      c.globalAlpha = 1;
    } else this.lines.style.display = "none";
    const s = this.scope.style;
    if (m && m.scope > 0) {
      s.display = "block";
      s.opacity = String(m.scope);
      s.height = s.width = `${m.scopeSize * 100}vh`; // a square sprite
    } else s.display = "none";
  }

  remove() { this.lines.remove(); this.scope.remove(); this.custom?.remove(); }
}
