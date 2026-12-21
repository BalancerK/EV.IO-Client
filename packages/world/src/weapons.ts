// ev.io's weapon list (WeaponsData.parseRaw): a Drupal JSON:API document, sent by the game server in
// reply to the client's events "2" and "18" ({ rawWeaponsData, minigame }). We keep what drawing needs:
// each weapon's model files and its invisible/melee flags.

export interface WeaponModels { model: string; lod: string; invisible: boolean; melee: boolean }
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
    out[id] = { model: CMS_BASE + model, lod: CMS_BASE + (file(w.relationships?.field_lod) ?? model), invisible: flag(data.invisible), melee: flag(data.melee) };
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
