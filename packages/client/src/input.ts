// Keyboard and mouse -> ev.io input actions (main thread), as ev.io's own InputReader samples them
// (client bundle 1-7-1: InputReader, PlayerSettings, InputConfig):
//   - key codes map to actions through the player's ev.io settings (localStorage "ev_settings_k",
//     keyCodeToActionMap), defaults otherwise. Mouse buttons are codes -1 (left) and -3 (right), the
//     wheel -10 (up) / -11 (down);
//   - mouse movement accumulates as -movementX / -movementY; a jump over 100 px against the last
//     movement's direction is dropped (ev.io's filter);
//   - per sample, look = accumulated * 1/60 * sensitivity (ADS sensitivity while action 6 is held; a
//     weapon's own sensitivity when the player set one for it); invertY flips pitch.
//   - ability keys as ev.io's pressButton: one that cannot be used now is refused (its "negative"
//     sound); a throwable's key arms its throw arc while held; the teleport key arms the teleport (its
//     landing shown) and the next fire click teleports, unless "one-click teleport" is on.
// The fire pulse (action 18) is the takeover's.
import { ABILITIES } from "../../physics/src/abilities.ts";

export interface InputSample { held: number[]; pressed: number[]; released: number[]; look: [number, number]; leash?: number[] }

interface Sens { x: number; y: number }
interface InputConfig {
  keyCodeToActionMap: Record<string, number>;
  sensitivity: Sens; adsMouseSensitivity: Sens; invertY: boolean;
  /** ev.io's "High Precision Mouse Input": mouse moves read from pointerrawupdate events, not mousemove */
  highPrecision: boolean;
  sensitivityByWpnId: Record<string, { sensitivity: Sens; adsSensitivity: Sens; active: boolean }>;
}

/** ev.io's defaults (InputConfig.createDefault). */
export const DEFAULT_KEYS: Record<string, number> = { 87: 0, 83: 1, 65: 2, 68: 3, 32: 4, "-1": 5, "-3": 6, "-10": 10, "-11": 11, 16: 7, 67: 8, 81: 9, 71: 19, 85: 20, 70: 21, 86: 22, 89: 23, 66: 24, 69: 38, 82: 30, 49: 12, 50: 13, 51: 14, 52: 15, 53: 32, 90: 33, 54: 34, 55: 35, 56: 36, 57: 43, 84: 37, 80: 39, 72: 40, 78: 41, 74: 42 };
const LOOK_SCALE = 1 / 60;

/** The player's ev.io input settings (ev.io stores them with a few names shortened). */
export function readInputConfig(stored: string | null): InputConfig {
  const config: InputConfig = { keyCodeToActionMap: { ...DEFAULT_KEYS }, sensitivity: { x: 0.1, y: 0.1 }, adsMouseSensitivity: { x: 0.05, y: 0.05 }, invertY: false, sensitivityByWpnId: {}, highPrecision: false };
  if (!stored) return config;
  try {
    const text = stored.replace(/Q103/g, "keyCodeToActionMap").replace(/QNR/g, "sensitivity").replace(/QUZ/g, "adsMouseSensitivity").replace(/Q13Q/g, "invertY");
    const all = JSON.parse(text);
    config.highPrecision = !!all?.enableHighPrecisionMouseInput;
    const inputs = all?.inputs;
    if (!inputs) return config;
    if (inputs.keyCodeToActionMap) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(inputs.keyCodeToActionMap)) map[k] = parseInt(String(v), 10);
      // as ev.io: an action the stored map lost keeps its default key
      for (const [k, a] of Object.entries(DEFAULT_KEYS)) if (!Object.values(map).includes(a)) map[k] = a;
      config.keyCodeToActionMap = map;
    }
    if (inputs.sensitivity) config.sensitivity = inputs.sensitivity;
    if (inputs.adsMouseSensitivity) config.adsMouseSensitivity = inputs.adsMouseSensitivity;
    config.invertY = !!inputs.invertY;
    if (inputs.sensitivityByWpnId) config.sensitivityByWpnId = inputs.sensitivityByWpnId;
  } catch { /* corrupted: ev.io resets to defaults too */ }
  return config;
}

/**
 * What drawing reads from the player's ev.io settings (PlayerSettings): the field of view (vertical,
 * or horizontal when horizontalFOV is set), the zoomed field of view per weapon class (a weapon names
 * its setting in customZoomSetting), low-detail weapons, and hiding the gun while aiming.
 */
export interface ViewSettings { fov: number; horizontalFOV: boolean; zooms: Record<string, number>; lowDetailWeapons: boolean; disableGunVisibilityADS: boolean; disableMuzzleFlash: boolean; disableBulletShells: boolean; disableGunSmoke: boolean; disableBulletTracers: boolean; disableBulletImpactSmoke: boolean; disableBulletSparks: boolean;
  /** "disable fairy" (also stops the rain), one-click teleport */
  disableFairy: boolean; oneClickTP: boolean;
  /** the drawing's resolution (0.01-1) and ev.io's automatic one; anti-aliasing (read at the page's start, as ev.io); shadows; the frame cap */
  resolution: number; autoResolution: boolean; enableAA: boolean; disableShadows: boolean; frameCap: number;
  /** the frame rate and ping lines; no HUD but the crosshair; the big explosion as a fading light (M5 5.2) */
  showFPS: boolean; showPing: boolean; enableCinematicMode: boolean; noBigAnimatedSprites: boolean }
const DEFAULT_ZOOMS = { zoomDEagle: 30, zoomSMG: 30, zoomAr: 30, zoomHandgun: 30, zoomLaser: 30, zoomShotgun: 30, zoomSniper: 40, zoomBR: 30 };
/** unlimited: the desktop app's "Unlimited FPS", over ev.io's own Frame Cap (0: none) */
export function readViewSettings(stored: string | null, unlimited = false): ViewSettings {
  const v: ViewSettings = { fov: 90, horizontalFOV: false, zooms: { ...DEFAULT_ZOOMS }, lowDetailWeapons: false, disableGunVisibilityADS: false, disableMuzzleFlash: false, disableBulletShells: false, disableGunSmoke: false, disableBulletTracers: false, disableBulletImpactSmoke: false, disableBulletSparks: false, disableFairy: false, oneClickTP: false, resolution: 0.8, autoResolution: true, enableAA: true, disableShadows: false, frameCap: 144, showFPS: false, showPing: false, enableCinematicMode: false, noBigAnimatedSprites: false };
  if (!stored) return v;
  try {
    const s = JSON.parse(stored) ?? {};
    if (Number.isFinite(s.fov)) v.fov = s.fov;
    v.horizontalFOV = !!s.horizontalFOV;
    v.lowDetailWeapons = !!s.lowDetailWeapons;
    v.disableGunVisibilityADS = !!s.disableGunVisibilityADS;
    v.disableMuzzleFlash = !!s.disableMuzzleFlash;
    v.disableBulletShells = !!s.disableBulletShells;
    v.disableGunSmoke = !!s.disableGunSmoke;
    v.disableBulletTracers = !!s.disableBulletTracers;
    v.disableBulletImpactSmoke = !!s.disableBulletImpactSmoke;
    v.disableBulletSparks = !!s.disableBulletSparks;
    v.disableFairy = !!s.disableFairy;
    v.oneClickTP = !!s.oneClickTP;
    if (Number.isFinite(s.resolution) && s.resolution > 0) v.resolution = s.resolution;
    if (s.autoResolution !== undefined) v.autoResolution = !!s.autoResolution;
    if (s.enableAA !== undefined) v.enableAA = !!s.enableAA;
    v.disableShadows = !!s.disableShadows;
    v.showFPS = !!s.showFPS;
    v.showPing = !!s.showPing;
    v.enableCinematicMode = !!s.enableCinematicMode;
    v.noBigAnimatedSprites = !!s.noBigAnimatedSprites;
    if (Number.isFinite(s.frameCap) && s.frameCap > 0) v.frameCap = s.frameCap;
    for (const [k, n] of Object.entries(s)) if (/^zoom[A-Z]/.test(k) && Number.isFinite(n)) v.zooms[k] = n as number;
  } catch { /* corrupted: defaults */ }
  if (unlimited) v.frameCap = 0;
  return v;
}

export class InputReader {
  private readonly held = new Set<number>();
  private pressed = new Set<number>();
  private released = new Set<number>();
  private dx = 0;
  private dy = 0;
  private lastX = 0;
  private lastY = 0;
  config: InputConfig;
  /** the weapon in our predicted player's hand (per-weapon sensitivity), told by the takeover */
  weaponId = -1;
  /** ev.io's oneClickTP setting */
  oneClickTP = false;
  /** the ability actions usable now (from the prediction); null: not known, all pass */
  usable: Set<number> | null = null;
  /** ev.io's lookingTo: the armed abilities by id (the teleport, a throwable whose key is held) */
  readonly armed = new Set<number>();
  /** a refused ability key (ev.io plays "negative") */
  onRefused: () => void = () => {};
  private readonly keysDown = new Set<number>();

  constructor(config: InputConfig) { this.config = config; }

  /** a key code or mouse code went down; returns false when it is not bound */
  down(code: number): boolean {
    const a = this.config.keyCodeToActionMap[String(code)];
    if (a === undefined) return false;
    if (this.keysDown.has(code)) return true; // a key's repeats (ev.io's would toggle the teleport again)
    this.keysDown.add(code);
    // ev.io: fire with the teleport armed teleports instead (action 9 held until the teleport key's release)
    if (a === 5 && this.armed.has(0)) { this.hold(9); this.armed.delete(0); return true; }
    const ability = ABILITIES.find((x) => x.action === a);
    if (ability && this.usable && !this.usable.has(a)) { this.onRefused(); return true; }
    if (a !== 9) {
      if (ability?.grenade) { this.armed.clear(); this.armed.add(ability.id); }
      this.hold(a);
    } else if (this.oneClickTP) this.hold(9);
    else if (this.armed.has(0)) this.armed.delete(0); else this.armed.add(0);
    return true;
  }

  private hold(a: number) { if (!this.held.has(a)) { this.held.add(a); this.pressed.add(a); } }

  up(code: number): boolean {
    const a = this.config.keyCodeToActionMap[String(code)];
    if (a === undefined) return false;
    this.keysDown.delete(code);
    if (this.held.delete(a)) this.released.add(a);
    const ability = ABILITIES.find((x) => x.action === a);
    if (ability?.grenade) this.armed.delete(ability.id);
    return true;
  }

  /**
   * The mouse buttons really down (a mouse event's `buttons`): lets go of those we still hold though their release
   * never came (a browser's mouse gestures, another window), else the weapon fires on. True when one was let go.
   */
  buttons(mask: number): boolean {
    let any = false;
    for (let b = 0; b < 5; b++) if (this.keysDown.has(-1 - b) && !(mask & [1, 4, 2, 8, 16][b])) { this.up(-1 - b); any = true; }
    return any;
  }

  /**
   * the wheel: its action is held for the next sample only (ev.io releases -10/-11 after sampling).
   * As ev.io's wheel handler, at most one a direction every 500 ms: a mouse can send several wheel
   * events for one notch (and smooth scrolling many), each of which switched the weapon again.
   * now: ms (tests)
   */
  wheel(deltaY: number, now = Date.now()) {
    if (deltaY === 0) return;
    const up = deltaY < 0;
    // ev.io: every wheel event moves the spectator camera (no 500 ms limit there)
    this.leash.push(up ? -1 : 1);
    if (this.leash.length > 20) this.leash.shift();
    if (now <= (up ? this.wheelUpAt : this.wheelDownAt) + 500) return;
    if (up) this.wheelUpAt = now; else this.wheelDownAt = now;
    const a = this.config.keyCodeToActionMap[String(up ? -10 : -11)];
    if (a !== undefined) this.wheeled.add(a);
  }
  private wheeled = new Set<number>();
  private leash: number[] = [];
  private wheelUpAt = -Infinity;
  private wheelDownAt = -Infinity;

  move(mx: number, my: number) {
    if ((Math.abs(mx) > 100 && mx * this.lastX < 0) || (Math.abs(my) > 100 && my * this.lastY < 0)) return;
    this.dx -= mx; this.dy -= my;
    this.lastX = mx; this.lastY = my;
  }

  /** everything let go (focus lost) */
  releaseAll() { for (const a of this.held) this.released.add(a); this.held.clear(); this.keysDown.clear(); this.armed.clear(); }

  /** One frame's input; clears the frame's presses, releases and movement. */
  sample(): InputSample {
    const c = this.config, w = c.sensitivityByWpnId[String(this.weaponId)];
    const ads = this.held.has(6);
    const s = (w?.active ? (ads ? w.adsSensitivity : w.sensitivity) : null) ?? (ads ? c.adsMouseSensitivity : c.sensitivity);
    const look: [number, number] = [this.dx * LOOK_SCALE * s.x, this.dy * LOOK_SCALE * s.y * (c.invertY ? -1 : 1)];
    const held = new Set([...this.held, ...this.wheeled]);
    const out: InputSample = { held: [...held], pressed: [...this.pressed, ...this.wheeled], released: [...this.released], look, ...(this.leash.length ? { leash: this.leash } : {}) };
    this.pressed = new Set(); this.released = new Set(); this.dx = 0; this.dy = 0; this.leash = [];
    this.wheeled.clear();
    return out;
  }
}
