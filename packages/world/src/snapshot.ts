// What the net worker sends the render worker each tick: one Float32Array, transferred (no copy,
// no shared memory). Players sit in stable slots; the roster (slot -> id, name, team) is sent only
// when it changes.

export const PLAYER_STRIDE = 20;
export const P = {
  X: 0, Y: 1, Z: 2, YAW: 3, PITCH: 4, VX: 5, VZ: 6, SCALE: 7, HEALTH: 8, FLAGS: 9,
  TICKS_SINCE_RESPAWN: 10, BOUNCE_STRENGTH: 11, TICKS_SINCE_LAST_SHOT: 12, EQUIPPED_WEAPON: 13,
  /** jump effects: ticksSinceLastJump, airJumps, lastWallJumpAngle (zero unless a wall jump) */
  TICKS_SINCE_LAST_JUMP: 14, AIR_JUMPS: 15, WALL_X: 16, WALL_Y: 17, WALL_Z: 18,
} as const;
export const F = {
  PRESENT: 1, IN_GAME: 2, CROUCHING: 4, GROUNDED: 8, SPRINTING: 16, JUST_TELEPORTED: 32, IS_BOT: 64, ZOMBIE: 128,
} as const;
/** Header: [tick, timeScale, playerCount(slots used)]. */
export const HEADER = 4;

export interface RosterEntry { slot: number; id: string; name: string; team: number; isBot: boolean }

/** One server state. sync: the packet's clock channel ([sync, echoTick, body]); 0 when unknown. */
export interface TickMessage { type: "tick"; tick: number; buffer: Float32Array; sync: number }
export interface RosterMessage { type: "roster"; roster: RosterEntry[] }
export interface MapMessage { type: "map"; url: string; name: string }
/** The id of the player this client plays (the game socket's "ID" message). */
export interface LocalMessage { type: "local"; id: string | null }
/**
 * Per-player skins by player id (ev.io's per-user info, from the "~2"/"~3" notifications): the
 * character's "skinUrl" and the weapon skins ("autoRifleSkinUrl", ...), as model URLs.
 */
export interface ProfilesMessage { type: "profiles"; profiles: Record<string, Record<string, string>> }
/** ev.io's weapon list, reduced to what drawing needs (see weapons.ts). */
export interface WeaponsMessage { type: "weapons"; weapons: import("./weapons.ts").WeaponTable }
export type WorldMessage = TickMessage | RosterMessage | MapMessage | LocalMessage | ProfilesMessage | WeaponsMessage;

/** Packs ev.io's fullGameState.players into a snapshot. Slots are kept per id across calls. */
export class SnapshotPacker {
  private readonly slots = new Map<string, number>();
  private free: number[] = [];
  private rosterKey = "";

  pack(state: Record<string, any>): { buffer: Float32Array; roster: RosterEntry[] | null } {
    const players: Record<string, any> = state.players ?? {};
    for (const [id, slot] of this.slots) if (!(id in players)) { this.slots.delete(id); this.free.push(slot); }
    for (const id of Object.keys(players)) if (!this.slots.has(id)) this.slots.set(id, this.free.length ? this.free.pop()! : this.slots.size);
    const used = Math.max(0, ...[...this.slots.values()].map((s) => s + 1));
    const b = new Float32Array(HEADER + used * PLAYER_STRIDE);
    b[0] = state.tick ?? 0; b[1] = state.roomParams?.timeScale ?? 1; b[2] = used;
    const roster: RosterEntry[] = [];
    for (const [id, slot] of this.slots) {
      const p = players[id], o = HEADER + slot * PLAYER_STRIDE;
      const pos = p.position ?? { x: 0, y: 0, z: 0 }, vel = p.velocity ?? { x: 0, y: 0, z: 0 };
      b[o + P.X] = pos.x; b[o + P.Y] = pos.y; b[o + P.Z] = pos.z;
      b[o + P.YAW] = p.yaw ?? 0; b[o + P.PITCH] = p.pitch ?? 0;
      b[o + P.VX] = vel.x; b[o + P.VZ] = vel.z;
      b[o + P.SCALE] = p.scale ?? 1; b[o + P.HEALTH] = p.health ?? 0;
      b[o + P.TICKS_SINCE_RESPAWN] = p.ticksSinceRespawn ?? 0;
      b[o + P.BOUNCE_STRENGTH] = p.lastBounceGroundStrength ?? 0;
      b[o + P.TICKS_SINCE_LAST_SHOT] = p.ticksSinceLastShot ?? 0;
      b[o + P.EQUIPPED_WEAPON] = p.equippedWeaponId ?? -1;
      b[o + P.TICKS_SINCE_LAST_JUMP] = p.ticksSinceLastJump ?? 99999;
      b[o + P.AIR_JUMPS] = p.airJumps ?? 0;
      const wall = p.lastWallJumpAngle ?? { x: 0, y: 0, z: 0 };
      b[o + P.WALL_X] = wall.x; b[o + P.WALL_Y] = wall.y; b[o + P.WALL_Z] = wall.z;
      b[o + P.FLAGS] = F.PRESENT
        | (p.joinState === 1 || p.joinState === 4 ? F.IN_GAME : 0)
        | (p.crouching ? F.CROUCHING : 0) | (p.grounded ? F.GROUNDED : 0) | (p.sprinting ? F.SPRINTING : 0)
        | (p.justTeleported ? F.JUST_TELEPORTED : 0) | (p.isBot ? F.IS_BOT : 0) | (p.isZombie ? F.ZOMBIE : 0);
      roster.push({ slot, id, name: String(p.displayName ?? p.name ?? id), team: Number(p.team ?? 0), isBot: !!p.isBot });
    }
    roster.sort((a, b) => a.slot - b.slot);
    const key = JSON.stringify(roster);
    const changed = key !== this.rosterKey;
    this.rosterKey = key;
    return { buffer: b, roster: changed ? roster : null };
  }
}
