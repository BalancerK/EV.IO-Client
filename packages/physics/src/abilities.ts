// ev.io's active abilities (1-7-1 abilities: the ones with a key) and its playerCanUseAbility /
// getEnergyCostForPlayer, read through a field getter (readable names), so the takeover can tell the
// page which ability keys work now: ev.io's pressButton refuses the others with its "negative" sound.

export interface Ability {
  id: number; action: number; energy: number[]; energyType: string; flagBlocks?: boolean; impulse?: boolean; tripMine?: boolean;
  /** a throwable (ev.io's throwGrenadeResult): its key arms the throw arc while held */
  grenade?: boolean; attribute?: string; weaponId?: number; teleport?: boolean;
}

export const ABILITIES: Ability[] = [
  { id: 0, action: 9, energy: [1, 0.5, 0.333, 0.25, 0.2], energyType: "mana5", flagBlocks: true, teleport: true },
  { id: 8, action: 19, energy: [0.5], energyType: "mana2", grenade: true, attribute: "hasHe", weaponId: 46 },
  { id: 9, action: 20, energy: [1], energyType: "mana3", grenade: true, attribute: "hasSmoke", weaponId: 52 },
  { id: 10, action: 21, energy: [1], energyType: "mana3", grenade: true, attribute: "hasFlash", weaponId: 53 },
  { id: 13, action: 22, energy: [1], energyType: "mana6", grenade: true, attribute: "hasSticky", weaponId: 172 },
  { id: 14, action: 23, energy: [1], energyType: "mana7", grenade: true, attribute: "hasMine", weaponId: 173 },
  { id: 15, action: 24, energy: [1], energyType: "mana4", tripMine: true, grenade: true, attribute: "hasTripMine", weaponId: 176 },
  { id: 16, action: 38, energy: [0.5], energyType: "mana8", flagBlocks: true, impulse: true, grenade: true, attribute: "hasImpulse", weaponId: 355 },
];
/** ev.io's isAnnoyingAbility: the room's energy cost change does not apply to these */
const ANNOYING = new Set([9, 15, 10, 14]);
/** ev.io's god mode discount (the teleport's godModeEnergyMultiplier) */
const GOD_MODE_DISCOUNT: Record<number, number> = { 0: 0.2 };
export const WPN_ID_FLAG = 523;

type Get = (field: string) => any;
/** names: the obfuscated names of nested fields (a predictor's state), none for a decoded player */
const key = (names: Record<string, string> | undefined, k: string) => names?.[k] ?? k;
type Weapons = Record<number, Record<string, unknown> | undefined>;

export function energyCost(get: Get, a: Ability, room: any): number {
  const level = Number(get("abilityBuild")?.[a.id]) || 0;
  if (level === 0) return 0;
  const r = a.energy[level - 1];
  if (r === undefined) return 0;
  if (typeof room?.energyCostMod === "number" && !ANNOYING.has(a.id)) return r * room.energyCostMod;
  return get("godMode") && GOD_MODE_DISCOUNT[a.id] !== undefined ? r * GOD_MODE_DISCOUNT[a.id] : r;
}

/** ev.io's playerCanUseAbility */
export function canUseAbility(get: Get, a: Ability, room: any, weapons: Weapons, names?: Record<string, string>): boolean {
  if (!((Number(get("abilityBuild")?.[a.id]) || 0) > 0)) return false;
  if ((Number(get(a.energyType)) || 0) < energyCost(get, a, room)) return false;
  if (a.flagBlocks && Number(get("weapons")?.[WPN_ID_FLAG]?.[key(names, "clip")]) > 0) return false;
  const held = weapons[Number(get("equippedWeaponId"))];
  if (a.impulse && (room?.disableImpulse || held?.noImpulse)) return false;
  if (a.tripMine && room?.noTripMines) return false;
  if (a.grenade && room?.noGrenades) return false;
  if (a.attribute && !(Number(get("attributes")?.[key(names, a.attribute)]) > 0)) return false;
  if (a.weaponId !== undefined && !weapons[a.weaponId]) return false;
  if (a.teleport && (held?.noTP || get("crouching"))) return false;
  return true;
}
