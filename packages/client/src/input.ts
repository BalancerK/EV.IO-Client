// Keyboard and mouse -> ev.io input actions (main thread), as ev.io's own InputReader samples them
// (client bundle 1-7-1: InputReader, PlayerSettings, InputConfig):
//   - key codes map to actions through the player's ev.io settings (localStorage "ev_settings_k",
//     keyCodeToActionMap), defaults otherwise. Mouse buttons are codes -1 (left) and -3 (right), the
//     wheel -10 (up) / -11 (down);
//   - mouse movement accumulates as -movementX / -movementY; a jump over 100 px against the last
//     movement's direction is dropped (ev.io's filter);
//   - per sample, look = accumulated * 1/60 * sensitivity (ADS sensitivity while action 6 is held; a
//     weapon's own sensitivity when the player set one for it); invertY flips pitch.
// Not here yet (later M3 steps): the fire pulse (action 18), ability rules, one-click teleport.

export interface InputSample { held: number[]; pressed: number[]; released: number[]; look: [number, number] }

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
export interface ViewSettings { fov: number; horizontalFOV: boolean; zooms: Record<string, number>; lowDetailWeapons: boolean; disableGunVisibilityADS: boolean; disableMuzzleFlash: boolean; disableBulletShells: boolean; disableGunSmoke: boolean; disableBulletTracers: boolean; disableBulletImpactSmoke: boolean; disableBulletSparks: boolean }
const DEFAULT_ZOOMS = { zoomDEagle: 30, zoomSMG: 30, zoomAr: 30, zoomHandgun: 30, zoomLaser: 30, zoomShotgun: 30, zoomSniper: 40, zoomBR: 30 };
export function readViewSettings(stored: string | null): ViewSettings {
  const v: ViewSettings = { fov: 90, horizontalFOV: false, zooms: { ...DEFAULT_ZOOMS }, lowDetailWeapons: false, disableGunVisibilityADS: false, disableMuzzleFlash: false, disableBulletShells: false, disableGunSmoke: false, disableBulletTracers: false, disableBulletImpactSmoke: false, disableBulletSparks: false };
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
    for (const [k, n] of Object.entries(s)) if (/^zoom[A-Z]/.test(k) && Number.isFinite(n)) v.zooms[k] = n as number;
  } catch { /* corrupted: defaults */ }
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
  /** the equipped weapon (per-weapon sensitivity) */
  weaponId = -1;

  constructor(config: InputConfig) { this.config = config; }

  /** a key code or mouse code went down; returns false when it is not bound */
  down(code: number): boolean {
    const a = this.config.keyCodeToActionMap[String(code)];
    if (a === undefined) return false;
    if (!this.held.has(a)) { this.held.add(a); this.pressed.add(a); }
    return true;
  }

  up(code: number): boolean {
    const a = this.config.keyCodeToActionMap[String(code)];
    if (a === undefined) return false;
    if (this.held.delete(a)) this.released.add(a);
    return true;
  }

  /** the wheel: its action is held for the next sample only (ev.io releases -10/-11 after sampling) */
  wheel(deltaY: number) {
    const a = this.config.keyCodeToActionMap[String(deltaY < 0 ? -10 : -11)];
    if (a !== undefined) this.wheeled.add(a);
  }
  private wheeled = new Set<number>();

  move(mx: number, my: number) {
    if ((Math.abs(mx) > 100 && mx * this.lastX < 0) || (Math.abs(my) > 100 && my * this.lastY < 0)) return;
    this.dx -= mx; this.dy -= my;
    this.lastX = mx; this.lastY = my;
  }

  /** everything let go (focus lost) */
  releaseAll() { for (const a of this.held) this.released.add(a); this.held.clear(); }

  /** One frame's input; clears the frame's presses, releases and movement. */
  sample(): InputSample {
    const c = this.config, w = c.sensitivityByWpnId[String(this.weaponId)];
    const ads = this.held.has(6);
    const s = w?.active ? (ads ? w.adsSensitivity : w.sensitivity) : ads ? c.adsMouseSensitivity : c.sensitivity;
    const look: [number, number] = [this.dx * LOOK_SCALE * s.x, this.dy * LOOK_SCALE * s.y * (c.invertY ? -1 : 1)];
    const held = new Set([...this.held, ...this.wheeled]);
    const out = { held: [...held], pressed: [...this.pressed, ...this.wheeled], released: [...this.released], look };
    this.pressed = new Set(); this.released = new Set(); this.dx = 0; this.dy = 0;
    this.wheeled.clear();
    return out;
  }
}
