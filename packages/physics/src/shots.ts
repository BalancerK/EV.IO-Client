// A shot's rays, as ev.io's LocalWeaponHandler builds them (getBulletsForFiredWeapon, 1-7-1):
// - origin: the eye, lerp(previous tick, last tick, subtick) + camera height × scale;
// - one ray per projectile, spread on a disc seeded by the server tick (randOnDisc(10 × tick)), so
//   the server can rebuild it; a weapon with several projectiles (shotgun) fires two fixed rings;
// - each ray's id "<index>:<player id>:<server tick>": the sim keys its hit event by it.
// Projectile weapons (projectileSpeed) fire no rays here (they are entities, a later step).

export interface Ray { id: string; origin: XYZ; direction: XYZ; index: number }
interface XYZ { x: number; y: number; z: number }

/** ev.io's hashString: a deterministic number in [0, 1). */
export function hashString(s: string): number {
  let t = 4022871197;
  for (let a = 0; a < s.length; a++) {
    let n = 0.02519603282416938 * (t += s.charCodeAt(a));
    n -= t = n >>> 0;
    t = (n *= t) >>> 0;
    t += 4294967296 * (n -= t);
  }
  return 2.3283064365386963e-10 * (t >>> 0);
}

/** ev.io's randOnDisc: a point on the unit disc, from a seed. */
export function randOnDisc(seed: string): { x: number; y: number } {
  const n = hashString(seed), i = hashString("0" + seed), r = hashString("1" + seed);
  const o = 2 * Math.PI * n, s = i + r, l = s > 1 ? 2 - s : s;
  return { x: l * Math.cos(o), y: l * Math.sin(o) };
}

/** three's Euler(pitch, yaw, 0, "YXZ") applied to v: pitch about x, then yaw about y. */
export function rotateYawPitch(v: XYZ, yaw: number, pitch: number): XYZ {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const y = v.y * cp - v.z * sp, z = v.y * sp + v.z * cp;
  return { x: v.x * cy + z * sy, y, z: -v.x * sy + z * cy };
}

const normalize = (v: XYZ): XYZ => { const l = Math.hypot(v.x, v.y, v.z) || 1; return { x: v.x / l, y: v.y / l, z: v.z / l }; };

/**
 * The rays of one shot. weapon: ev.io's weapon data; spread: getSpread for the player now;
 * serverTick: the tick of the latest server state (the seed and the id).
 */
export function shotRays(weapon: Record<string, unknown>, playerId: string, serverTick: number, origin: XYZ, yaw: number, pitch: number, spread: number, zooming: boolean): Ray[] {
  if (typeof weapon.projectileSpeed === "number" && weapon.projectileSpeed > 0) return [];
  const count = typeof weapon.countProjectiles === "number" ? weapon.countProjectiles : 1;
  const dirs: XYZ[] = [];
  if (count === 1) {
    const c = randOnDisc((10 * serverTick).toString());
    dirs.push(rotateYawPitch(normalize({ x: spread * c.x, y: spread * c.y, z: -1 }), yaw, pitch));
  } else if (count > 1) {
    const h = Math.ceil(count / 2);
    const m = zooming && typeof weapon.sprayPatternSpreadADS === "number" ? weapon.sprayPatternSpreadADS
      : typeof weapon.sprayPatternSpread === "number" ? weapon.sprayPatternSpread : 0.1;
    for (const k of [0.5, 1]) {
      for (let f = 0; f < h; f++) {
        const g = (f / h) * Math.PI * 2;
        dirs.push(rotateYawPitch(normalize({ x: Math.cos(g) * m * k, y: Math.sin(g) * m * k, z: -1 }), yaw, pitch));
      }
    }
  }
  return dirs.map((direction, index) => ({ id: `${index}:${playerId}:${serverTick}`, origin: { ...origin }, direction, index }));
}

/** The text the sim reads a client's ray from (its enqueueClientRay; the UI Enhancer's patched client sends the same). */
export function shotMessage(r: Ray): string {
  const q = (n: number) => Math.round(n * 1000) / 1000;
  return `#SHOT#${q(r.origin.x)},${q(r.origin.y)},${q(r.origin.z)},${q(r.direction.x)},${q(r.direction.y)},${q(r.direction.z)},${r.id}`;
}
