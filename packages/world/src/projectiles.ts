// Projectiles (M3 step 3.7a): rockets, grenades, mines, as the server lists them each tick
// (fullGameState.projectiles), and what their weapon says about how they look and sound (ev.io's
// ProjectileRenderer reads the same fields). The render worker draws them; the live worker plays
// their sounds (sounds.ts).

/** A projectile weapon's look and sounds (its field_weapon_data). */
export interface ProjectileLook {
  /** the model in ev.io's public data folder (rpg.evobj without one), and its scale */
  model: string; scale: number;
  /** gravity > 0: thrown (tumbles, a faint trail); none: flies (wobbles, fire, a thick trail) */
  gravity?: number;
  aoe?: number; bounceStrength?: number; emitsSmoke: boolean; flash: boolean; beep: boolean; isMine: boolean; isTripMine: boolean;
  idleTimer?: number; timeTillLockOn?: number; radius: number; dieSound?: string; flyingSound?: string;
}

const flag = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
const num = (v: unknown) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

export function projectileLook(data: Record<string, unknown>): ProjectileLook | undefined {
  const speed = num(data.projectileSpeed);
  if (!speed) return undefined;
  return {
    model: typeof data.projectileModel === "string" && data.projectileModel ? data.projectileModel : "rpg.evobj",
    scale: num(data.projectileModelScale) ?? 2.2,
    gravity: num(data.gravity), aoe: num(data.aoe), bounceStrength: num(data.bounceStrength),
    emitsSmoke: flag(data.emitsSmoke), flash: flag(data.flash), beep: flag(data.beep), isMine: flag(data.isMine), isTripMine: flag(data.isTripMine),
    idleTimer: num(data.idleTimer), timeTillLockOn: num(data.timeTillLockOn), radius: num(data.projectileRadius) ?? 0.1,
    dieSound: typeof data.dieSound === "string" ? data.dieSound : undefined, flyingSound: typeof data.flyingSound === "string" ? data.flyingSound : undefined,
  };
}

/** Every projectile weapon of the list (weapons without a hand model too: grenades). */
export function projectileLooks(doc: any): Record<number, ProjectileLook> {
  const out: Record<number, ProjectileLook> = {};
  for (const w of doc?.data ?? []) {
    const id = w?.attributes?.drupal_internal__nid;
    if (w?.type !== "node--weapon" || typeof id !== "number") continue;
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(w.attributes.field_weapon_data ?? "{}"); } catch { continue; }
    const look = projectileLook(data);
    if (look) out[id] = look;
  }
  return out;
}

/** One projectile in one tick (the server's fields that change how it is drawn). */
export interface ProjectileState {
  id: string; owner: string; weaponId: number;
  x: number; y: number; z: number; vx: number; vy: number; vz: number;
  sticked: boolean; normal: [number, number, number] | null;
  bounces: number; bounceLen: number; smokeSince: number | null; active: boolean; countdown: number | null;
  noDmg: boolean; aoe: number | null; stickTo: string | null; rayEnd: [number, number, number] | null; teleported: boolean; spawnTick: number; target: string | null;
}

/** The state's projectiles, for the tick message. */
export function packProjectiles(state: Record<string, any>): ProjectileState[] {
  const out: ProjectileState[] = [];
  for (const [key, p] of Object.entries<any>(state.projectiles ?? {})) {
    if (!p?.position) continue;
    const v = p.vec ?? {}, n = p.stickNormal, r = p.rayEnd;
    out.push({
      id: String(p.id ?? key), owner: String(p.ownerId ?? ""), weaponId: Number(p.weaponId) || 0,
      x: p.position.x, y: p.position.y, z: p.position.z, vx: Number(v.x) || 0, vy: Number(v.y) || 0, vz: Number(v.z) || 0,
      sticked: !!p.isSticked, normal: n && (n.x || n.y || n.z) ? [n.x, n.y, n.z] : null,
      bounces: Number(p.countBounces) || 0, bounceLen: Number(p.lastBounceVecLen) || 0,
      smokeSince: typeof p.tickStartedEmittingSmoke === "number" ? p.tickStartedEmittingSmoke : null,
      active: !!p.active, countdown: typeof p.countdownTimer === "number" ? p.countdownTimer : null, noDmg: !!p.noDmgOnDeath,
      aoe: typeof p.aoe === "number" ? p.aoe : null, stickTo: typeof p.stickToPlayerID === "string" && p.stickToPlayerID ? p.stickToPlayerID : null,
      rayEnd: r && r.x !== 0 && r.y !== 0 ? [r.x, r.y, r.z] : null, teleported: !!p.justTeleported, spawnTick: Number(p.tickOfSpawn) || 0,
      target: p.targetId === null || p.targetId === undefined || p.targetId === "" ? null : String(p.targetId),
    });
  }
  return out;
}

/** ev.io's PlayerState.getFlashAlpha: the white over the screen after a flash grenade (0 … 1). */
export function flashAlpha(timeScale: number, strength: number, ticksSince: number, lerp: number): number {
  const n = Math.max(strength - 0.2 * (ticksSince + lerp) * 0.05 * timeScale, 0);
  return Math.min(0.5 * n * n, 1);
}

/** What a projectile's beep timer remembers between ticks (ev.io keeps it on its drawn entity). */
export interface BeepMemo { activeSince: number }
export const newBeepMemo = (p: ProjectileState): BeepMemo => ({ activeSince: p.active ? -Math.floor(200 + Math.random() * 300) : 99999999 });

/**
 * ev.io's _playBeepsAndBlinks for one new tick (not for trip mines): when a projectile beeps, blinks
 * (a red circle), and the flash grenade's and the homing rocket's own cues. tick: the server's tick.
 */
export function beepsAndBlinks(p: ProjectileState, look: ProjectileLook, memo: BeepMemo, tick: number, timeScale: number): { beep: number; blink: boolean; flashStart: boolean; rocketBeep: boolean } {
  const out = { beep: 0, blink: false, flashStart: false, rocketBeep: false };
  if (look.isTripMine) return out;
  const every = (n: number) => Math.max(1, Math.floor(n / timeScale));
  const s = tick - memo.activeSince;
  if (p.active && memo.activeSince > tick) { memo.activeSince = tick; out.beep++; }
  if (p.active && s % every(35) === 0) { out.beep++; out.blink = true; }
  if (s === Math.floor(3 / timeScale) || s === Math.floor(6 / timeScale)) out.beep++;
  if (look.idleTimer !== undefined && p.countdown !== null && memo.activeSince > tick) memo.activeSince = tick;
  if (p.countdown !== null && look.isMine) {
    if (tick % every(4) === 0) out.beep++;
    if (tick % every(8) === 0) out.blink = true;
  }
  if (p.countdown !== null && !look.isMine) {
    const u = p.countdown;
    if (look.flash && u === Math.floor(10 / timeScale)) out.flashStart = true;
    if (look.beep && u % every(10) === 0) { out.beep++; out.blink = true; }
  }
  if (look.timeTillLockOn !== undefined && tick - p.spawnTick === look.timeTillLockOn && p.target !== null) out.rocketBeep = true;
  return out;
}
