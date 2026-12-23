// A map's teleporters (portals), as the server and ev.io's client run them in the player's tick, right
// after the movement step: without it every trip through one is a correction (docs/NETCODE.md: the
// position and justTeleported are compared).
//   - entered: the player's middle (1 up) within the radius + 1 of a portal that leads somewhere; it
//     acts once, and arriving counts as already inside the exit;
//   - of several exits, the one a hash of the player's x picks (so client and server agree);
//   - out: at the exit, yaw and velocity turned by the pair's angle, facing away from it. In battle
//     royale the portal throws the player 300 up instead;
//   - a portal to another game mode moves nobody (only raises justTeleported).

export interface Portal { x: number; y: number; z: number; /** radians */ rotation: number; radius: number; to: number[]; gameMode: string }
interface Moving { position: { x: number; y: number; z: number }; velocity: { x: number; y: number; z: number }; yaw: number }

/** The map file's teleporters in the game's space (ev.io mirrors x and turns the angle on loading). */
export const portalsOf = (list: { position: { x: number; y: number; z: number }; rotation: number; radius: number; destinationIndices: number[]; gameMode: string }[] | undefined): Portal[] =>
  (list ?? []).map((t) => ({ x: -t.position.x, y: t.position.y, z: t.position.z, rotation: ((270 - t.rotation) * Math.PI) / 180, radius: t.radius, to: t.destinationIndices, gameMode: t.gameMode }));

/** A string's hash in [0, 1), the same one as ev.io's hashString (Alea's "Mash"). */
export function hashString(s: string): number {
  let n = 0xefc8249d;
  for (let i = 0; i < s.length; i++) {
    let h = 0.02519603282416938 * (n += s.charCodeAt(i));
    n = h >>> 0; h -= n; h *= n;
    n = h >>> 0; h -= n;
    n += h * 0x100000000;
  }
  return (n >>> 0) * 2.3283064365386963e-10;
}

/** The portal the player stands in, −1 none. */
export function portalAt(p: { x: number; y: number; z: number }, portals: Portal[]): number {
  return portals.findIndex((t) => t.to.length > 0 && Math.hypot(p.x - t.x, p.y + 1 - t.y, p.z - t.z) <= t.radius + 1);
}

const THROW_UP = 300;
/** One tick's portal step. inside: the portal the player was in; returns the one they are in now, and whether justTeleported is raised. */
export function stepPortals(m: Moving, inside: unknown, portals: Portal[], battleRoyale: boolean): { inside: number; teleported: boolean; moved: boolean } {
  const at = portalAt(m.position, portals);
  if (at === inside || at < 0) return { inside: at, teleported: false, moved: false };
  const from = portals[at];
  if (from.gameMode) return { inside: at, teleported: true, moved: false };
  const exit = from.to[Math.floor(hashString(String(m.position.x)) * from.to.length)], to = portals[exit];
  if (!to) return { inside: at, teleported: false, moved: false };
  if (battleRoyale) m.position.y += THROW_UP;
  else { m.position.x = to.x; m.position.y = to.y; m.position.z = to.z; }
  const turn = to.rotation - from.rotation + Math.PI, c = Math.cos(turn), s = Math.sin(turn), { x, z } = m.velocity;
  m.yaw = to.rotation + (m.yaw - from.rotation) + Math.PI;
  m.velocity.x = x * c + z * s; m.velocity.z = z * c - x * s;
  return { inside: exit, teleported: true, moved: true };
}
