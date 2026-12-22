// The first-person eye during a takeover, without three: the drawing thread (worker.ts) and the
// headless timing check (tools/headless.ts) place the camera with this same code.
import type { FpPlayer, PoseMessage } from "../../world/src/snapshot.ts";

/** ev.io's camera heights (GameConstants): standing, crouched. */
export const EYE_HEIGHT = 1.8, EYE_HEIGHT_DUCKED = 1;

/** One frame of first person: the predicted ticks and the time between them. */
export interface FpFrame {
  cur: FpPlayer; prev: FpPlayer;
  /** cur's tick and the frame's place after it (ev.io: localTick, lerpTime; localTickExact = tick + lerp) */
  tick: number; lerp: number; newTick: boolean;
  /** our last tick hit, and the weapon's flinch multiplier (the camera's roll) */
  hurtTick?: number; flinch?: number;
  timeScale: number;
  /** look including the frame's own input */
  yaw: number; pitch: number;
  held: ReadonlySet<number>;
}

/**
 * Where the frame is between the pose's two ticks: ms since the epoch -> lerp(previous tick, last tick).
 * Past 1 (up to half a tick) the motion goes on at the tick's velocity: the next tick is computed on the
 * page's frame and handed over between threads, so it comes a few ms after a frame of ours wanted it;
 * capped at 1 the camera stood still for that frame and jumped the next (M4 4.4 stutter).
 */
export function poseLerp(pose: Pick<PoseMessage, "at" | "period">, now: number): number {
  return Math.min(1.5, Math.max(0, (now - pose.at) / pose.period));
}

/** What placeEye needs of a camera (three's Camera has it). */
export interface EyeCamera { position: { y: number; set(x: number, y: number, z: number): unknown }; rotation: { set(x: number, y: number, z: number): unknown } }

/** ev.io's setFPCam. crouchTick: the tick crouching last changed (kept by the caller). */
export function placeEye(camera: EyeCamera, f: FpFrame, crouchTick: number): void {
  const { cur, prev, lerp } = f;
  const tickExact = f.tick + lerp;
  if (cur.justTeleported) camera.position.set(...cur.position);
  else camera.position.set(prev.position[0] + (cur.position[0] - prev.position[0]) * lerp, prev.position[1] + (cur.position[1] - prev.position[1]) * lerp, prev.position[2] + (cur.position[2] - prev.position[2]) * lerp);
  const H = EYE_HEIGHT, HD = EYE_HEIGHT_DUCKED;
  const s = (tickExact - crouchTick) * f.timeScale;
  if (s <= 10) {
    const l = Math.sin(Math.min(s / Math.PI, 0.5 * Math.PI));
    camera.position.y += cur.crouching ? H - l * (H - HD) : HD + l * (H - HD);
  } else camera.position.y += cur.crouching ? HD : H;
  const c = ((cur.ticksSinceBounceGround + lerp) / 20) * 2 * f.timeScale;
  if (c < 0.6) {
    const u = c < 0.25 ? -Math.sin(2 * Math.PI * c) * cur.lastBounceGroundStrength : (0.5 * -Math.sin(3 * Math.PI * (c - 0.1)) - 0.5) * cur.lastBounceGroundStrength;
    camera.position.y -= u;
  }
  // ev.io's _rollCamFromGettingHit: a roll over 7 ticks after being hit, up to 0.04 rad × the weapon's flinch
  let roll = 0;
  const i = (f.timeScale * (tickExact - (f.hurtTick ?? -99999))) / 7;
  if (i >= 0 && i < 1) roll = 0.04 * (i < 0.3 ? 1 - (i / 0.3 - 1) ** 4 : 0.5 * Math.cos(Math.min(1.2 * (i - 0.3) * Math.PI, Math.PI)) + 0.5) * (f.flinch ?? 1);
  camera.rotation.set(f.pitch, f.yaw, roll);
}
