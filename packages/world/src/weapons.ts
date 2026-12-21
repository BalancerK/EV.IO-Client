// ev.io's weapon list (WeaponsData.parseRaw): a Drupal JSON:API document, sent by the game server in
// reply to the client's events "2" and "18" ({ rawWeaponsData, minigame }). We keep what drawing needs:
// each weapon's model files and its invisible/melee flags.

/** aoe: an area weapon (ev.io: data.aoe defined); shockDeath: kills with the electric death. */
export interface WeaponModels { model: string; lod: string; invisible: boolean; melee: boolean; primary: boolean; aoe?: boolean; shockDeath?: boolean }
export type WeaponTable = Record<number, WeaponModels>;

/** ev.io's cmsBaseURL; model paths in the list are relative to it. */
export const CMS_BASE = "https://ev.io";

/** Weapon ids with a per-player weapon skin, and the user-info field holding its model URL. */
export const WEAPON_SKIN_FIELDS: Record<number, string> = {
  4: "autoRifleSkinUrl", // WPN_ID_AR
  9: "laserRifleSkinUrl", // WPN_ID_LASER
  5: "handCannonSkinUrl", // WPN_ID_HAND_CANNON
  262: "swordSkinUrl", // WPN_ID_SWORD
  336: "burstRifleSkinUrl", // WPN_ID_BURST_RIFLE
  701: "sweeperSkinUrl", // WPN_ID_SWEEPER
};

/** The JSON:API document out of a game-server reply, if the reply is a weapon list. */
export function weaponListOf(reply: unknown): any | null {
  const r = reply as any;
  const doc = r && typeof r === "object" && "rawWeaponsData" in r ? r.rawWeaponsData : r;
  return doc && Array.isArray(doc.data) && doc.data.some((d: any) => d?.type === "node--weapon") ? doc : null;
}

/** As ev.io's parseRaw: model = field_model's file, lod = field_lod's file or the model. */
export function parseWeaponList(doc: any): WeaponTable {
  const files = new Map<string, string>();
  for (const i of doc.included ?? []) if (i?.attributes?.uri?.url) files.set(i.id, i.attributes.uri.url);
  const file = (rel: any) => (rel?.data?.id ? files.get(rel.data.id) : undefined);
  const out: WeaponTable = {};
  for (const w of doc.data ?? []) {
    if (w?.type !== "node--weapon") continue;
    const id = w.attributes?.drupal_internal__nid, model = file(w.relationships?.field_model);
    if (typeof id !== "number" || !model) continue;
    let data: any = {};
    try { data = JSON.parse(w.attributes.field_weapon_data ?? "{}"); } catch { /* keep defaults */ }
    const flag = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
    out[id] = { model: CMS_BASE + model, lod: CMS_BASE + (file(w.relationships?.field_lod) ?? model), invisible: flag(data.invisible), melee: flag(data.melee), primary: flag(data.primaryWeapon), aoe: data.aoe !== undefined, shockDeath: flag(data.shockDeath) };
  }
  return out;
}

/**
 * The model a player holds in third person (ev.io's GameRenderer): the weapon's LOD model, replaced
 * by the player's own weapon skin when they have one; none for invisible weapons.
 */
export function heldWeaponModel(weaponId: number, weapons: WeaponTable, userInfo: Record<string, string> | undefined): string | null {
  const w = weapons[weaponId];
  if (!w || w.invisible) return null;
  const skinField = WEAPON_SKIN_FIELDS[weaponId];
  const skin = skinField ? userInfo?.[skinField] : undefined;
  return skin || w.lod;
}

/** ev.io's pickup items (GameConstants items), by itemId: model files in the public data folder. */
export const ITEM_MODELS = ["HealthBoost.evobj", "ArmorBoost.evobj", "Teleport.evobj", "JumpBoost.evobj", "SpeedBoost.evobj", "FragUp.evobj", "SmokeUp.evobj", "FlashUp.evobj", "StickyUp.evobj", "LandmineUp.evobj", "TripwireUp.evobj"];
/** Game modes whose players spawn without a gun: there, primary weapons lie on the map as an ammo box. */
export const NO_GUN_MODES = new Set(["social", "swords", "sniper_shotgun", "last_man_standing"]);
/** Glow colour and opacity by weapon tier (ev.io's WeaponSpawnsRenderer; NFT tiers by name). */
export const TIER_GLOW: { color: number; opacity: number; tier: string }[] = [
  { color: 0xffffff, opacity: 0.7, tier: "default" }, { color: 0xffffff, opacity: 0.7, tier: "default" },
  { color: 0x4141cc, opacity: 0.7, tier: "default" }, { color: 0x9f1fbf, opacity: 0.65, tier: "default" },
  { color: 0xf7cd4d, opacity: 0.7, tier: "default" }, { color: 0xbe23e4, opacity: 0.7, tier: "Epic" },
  { color: 0xfdc23a, opacity: 0.7, tier: "Legendary" },
];

export interface SpawnState { weaponId: number; itemId: number; spawnTick: number; tier: number; nftNid: number | null; nftModelPath?: string; nftTier?: string }
/** What a weapon spawn shows: model URL (absolute, or a public-data path), lift above the spot, scale, glow. */
export interface PickupLook { model: string; lift: number; scale: number; glow: { color: number; opacity: number } | null }

/** As ev.io's WeaponSpawnsRenderer; null: nothing to draw (empty spawn, unknown weapon). */
export function pickupLook(s: SpawnState, weapons: WeaponTable, gameModeId: string, publicDir: string): PickupLook | null {
  if (s.weaponId < 0 && s.itemId < 0) return null;
  if (s.nftNid !== null && s.nftNid !== undefined) {
    const g = TIER_GLOW.find((t) => t.tier === s.nftTier);
    return { model: CMS_BASE + (s.nftModelPath ?? ""), lift: 0, scale: 0.5, glow: g ? { color: g.color, opacity: g.opacity } : null };
  }
  if (s.itemId >= 0) {
    const m = ITEM_MODELS[s.itemId];
    return m ? { model: publicDir + "data/" + m, lift: 0.545, scale: 1, glow: null } : null;
  }
  const w = weapons[s.weaponId];
  if (!w) return null;
  const g = TIER_GLOW[s.tier] ?? { color: 0xffffff, opacity: 0 };
  const ammo = w.primary && NO_GUN_MODES.has(gameModeId);
  return { model: ammo ? publicDir + "data/ammobox.evobj" : w.lod, lift: ammo ? 0.245 : 0, scale: 1, glow: { color: g.color, opacity: g.opacity } };
}
