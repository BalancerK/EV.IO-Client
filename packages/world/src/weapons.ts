// ev.io's weapon list (WeaponsData.parseRaw): a Drupal JSON:API document, sent by the game server in
// reply to the client's events "2" and "18" ({ rawWeaponsData, minigame }). We keep what drawing needs:
// each weapon's model files and its invisible/melee flags.

/**
 * The weapon in first person (ev.io's FirstPersonRenderer and camera read these from
 * field_weapon_data; numbers there are often strings). Missing offsets are undefined: ev.io then uses
 * its defaults (sprint pose) or adds nothing.
 */
export interface FirstPersonData {
  /** the weapon can aim (its zoom value itself is not the field of view) */
  zoom?: number;
  /** the player setting holding the zoomed field of view (zoomAr, zoomSniper...) */
  customZoomSetting?: string;
  fpModelScale?: number; singleHand: boolean; zoomImg: boolean; recoil?: number; spawnShells: boolean; playReloadAnimation: boolean; noDefaultCrosshair: boolean;
  /** the crosshair's gap (client/src/spread.ts), for a spectated player */
  spread?: { spreadMax?: unknown; spreadMin?: unknown; zoomSpreadMod?: unknown; spreadMinZoom?: unknown; primaryWeapon?: unknown };
  /** firing: the muzzle flash's size, or none */
  muzzleFlashScale?: number; disableMuzzleFlash: boolean;
  positionX?: number; positionY?: number; positionZ?: number;
  zoomPositionX?: number; zoomPositionY?: number; zoomPositionZ?: number;
  sprintRotX?: number; sprintRotY?: number; sprintRotZ?: number;
  sprintPosX?: number; sprintPosY?: number; sprintPosZ?: number;
  sprintMoveModPosX?: number; sprintMoveModPosZ?: number; sprintMoveModRotX?: number; sprintMoveModRotY?: number;
}
const FP_NUMBERS = ["zoom", "fpModelScale", "recoil", "muzzleFlashScale", "positionX", "positionY", "positionZ", "zoomPositionX", "zoomPositionY", "zoomPositionZ", "sprintRotX", "sprintRotY", "sprintRotZ", "sprintPosX", "sprintPosY", "sprintPosZ", "sprintMoveModPosX", "sprintMoveModPosZ", "sprintMoveModRotX", "sprintMoveModRotY"] as const;
export function firstPersonData(data: Record<string, unknown>): FirstPersonData {
  const flag = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
  const fp: FirstPersonData = { singleHand: flag(data.singleHand), zoomImg: flag(data.zoomImg), spawnShells: flag(data.spawnShells), playReloadAnimation: flag(data.playReloadAnimation), noDefaultCrosshair: flag(data.noDefaultCrosshair), disableMuzzleFlash: flag(data.disableMuzzleFlash) };
  if (typeof data.spreadMax === "number") fp.spread = { spreadMax: data.spreadMax, spreadMin: data.spreadMin, zoomSpreadMod: data.zoomSpreadMod, spreadMinZoom: data.spreadMinZoom, primaryWeapon: data.primaryWeapon };
  for (const k of FP_NUMBERS) {
    const v = data[k];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) fp[k] = n;
  }
  if (typeof data.customZoomSetting === "string") fp.customZoomSetting = data.customZoomSetting;
  return fp;
}

/** aoe: an area weapon (ev.io: data.aoe defined); shockDeath: kills with the electric death. */
export interface WeaponModels { model: string; lod: string; invisible: boolean; melee: boolean; primary: boolean; aoe?: boolean; shockDeath?: boolean; fp?: FirstPersonData; bullet?: BulletLook }
/**
 * How a hitscan weapon's bullets are drawn (ev.io's BulletRenderer): weapons with a
 * pseudoProjectileSpeed only. speed: metres per tick at time scale 1; color: the tracer's (ev.io
 * passes rayColor to three as is, so a bare "bff100" is not a colour and stays white); alpha: the
 * tracer's starting opacity.
 */
export interface BulletLook { speed: number; color: number; alpha: number; laser: boolean }
export function bulletLook(data: Record<string, unknown>): BulletLook | undefined {
  const speed = Number(data.pseudoProjectileSpeed);
  if (data.pseudoProjectileSpeed === undefined || !Number.isFinite(speed) || speed <= 0) return undefined;
  if (data.projectileSpeed !== undefined && Number(data.projectileSpeed) !== 0) return undefined; // a projectile: drawn as an entity
  const c = data.rayColor;
  const color = typeof c === "number" ? c : typeof c === "string" && /^\d+$/.test(c) ? Number(c) : typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? parseInt(c.slice(1), 16) : c === undefined ? 0xf8f4d4 : 0xffffff;
  const alpha = data.rayAlpha !== undefined && Number.isFinite(Number(data.rayAlpha)) ? Number(data.rayAlpha) : 0.4;
  const flag = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
  return { speed, color, alpha, laser: flag(data.isLaser) };
}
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

/**
 * Weapon skins' own sounds (ev.io's all-skins list: field_fire_sound, field_reload_sound, kept when
 * longer than 3 characters), by the skin's model (skinKey). ev.io plays them in place of the weapon's
 * shoot and reload sounds (getSkinDataForPlayer). Sound paths become ev.io URLs.
 */
export interface SkinSounds { shoot: string | null; reload: string | null }
/** A model URL without its origin and leading slashes (ev.io compares cmsBaseURL + field_model). */
export const skinKey = (url: string) => url.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
export function parseSkinSounds(list: unknown): Map<string, SkinSounds> {
  const out = new Map<string, SkinSounds>();
  if (!Array.isArray(list)) return out;
  const url = (v: unknown) => typeof v === "string" && v.length > 3 ? (/^https?:/.test(v) ? v : CMS_BASE + "/" + v.replace(/^\/+/, "")) : null;
  for (const v of list) {
    if (!v || typeof v.field_model !== "string") continue;
    const shoot = url(v.field_fire_sound), reload = url(v.field_reload_sound);
    if (shoot || reload) out.set(skinKey(v.field_model), { shoot, reload });
  }
  return out;
}
/** A player's skin sounds for a weapon, from their user info (the weapon skin's model URL). */
export function skinSoundsFor(weaponId: number, userInfo: Record<string, string> | undefined, sounds: Map<string, SkinSounds>): SkinSounds | null {
  const field = WEAPON_SKIN_FIELDS[weaponId], skin = field ? userInfo?.[field] : undefined;
  return skin ? sounds.get(skinKey(skin)) ?? null : null;
}

/**
 * Where a gun with a skin is held, aimed and carried in a sprint: the skin's own numbers (all-skins,
 * field_weapon_data), by the skin's model as ev.io writes it: its base address, slash and all, before a
 * path with a slash of its own ("https://ev.io//sites/..."). ev.io compares the whole text, so a player's
 * skin address written in another way keeps the weapon's own places; so does ours. ev.io takes each in place of the weapon's own
 * (_applyWeaponPositionOffsets, _applySprintRotationAndOffset); the ones a skin does not name stay the
 * weapon's. The list holds the plain weapons too. As in ev.io, a model's first entry counts.
 */
const POSE_NUMBERS = ["positionX", "positionY", "positionZ", "zoomPositionX", "zoomPositionY", "zoomPositionZ", "sprintRotX", "sprintRotY", "sprintRotZ", "sprintPosX", "sprintPosY", "sprintPosZ"] as const;
export const poseKey = (path: string) => CMS_BASE + "/" + path;
export type SkinPose = Partial<Record<(typeof POSE_NUMBERS)[number], number>>;
export function parseSkinPoses(list: unknown): Record<string, SkinPose> {
  const out: Record<string, SkinPose> = {}, seen = new Set<string>();
  if (!Array.isArray(list)) return out;
  for (const v of list) {
    if (!v || typeof v.field_model !== "string" || !v.field_model) continue;
    const key = poseKey(v.field_model);
    if (seen.has(key)) continue;
    seen.add(key);
    let data: any;
    try { data = JSON.parse(v.field_weapon_data); } catch { continue; }
    const pose: SkinPose = {};
    for (const k of POSE_NUMBERS) { const n = data?.[k] == null ? NaN : Number(data[k]); if (Number.isFinite(n)) pose[k] = n; }
    if (Object.keys(pose).length) out[key] = pose;
  }
  return out;
}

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
    out[id] = { model: CMS_BASE + model, lod: CMS_BASE + (file(w.relationships?.field_lod) ?? model), invisible: flag(data.invisible), melee: flag(data.melee), primary: flag(data.primaryWeapon), aoe: data.aoe !== undefined, shockDeath: flag(data.shockDeath), fp: firstPersonData(data) };
    const bullet = bulletLook(data);
    if (bullet) out[id].bullet = bullet;
  }
  return out;
}

/** The weapons in the list's own order with their HUD icon (field_icon, as ev.io's parseRaw); the HUD's cards. */
export function weaponIcons(doc: any): { id: number; icon: string; thumb?: string }[] {
  const files = new Map<string, string>();
  for (const i of doc.included ?? []) if (i?.attributes?.uri?.url) files.set(i.id, i.attributes.uri.url);
  const out: { id: number; icon: string; thumb?: string }[] = [];
  for (const w of doc.data ?? []) {
    const id = w?.attributes?.drupal_internal__nid, icon = files.get(w?.relationships?.field_icon?.data?.id);
    if (w?.type === "node--weapon" && typeof id === "number") {
      const thumb = files.get(w?.relationships?.field_weapon_skin_thumb?.data?.id); // shown in modes with weapon tiers
      out.push({ id, icon: icon ? CMS_BASE + icon : "", ...(thumb ? { thumb: CMS_BASE + thumb } : {}) });
    }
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

/** noGun: the mode's players start without a gun. In the others a primary weapon on the map is an ammo box. */
/** As ev.io's WeaponSpawnsRenderer; null: nothing to draw (empty spawn, unknown weapon). */
export function pickupLook(s: SpawnState, weapons: WeaponTable, noGun: boolean, publicDir: string): PickupLook | null {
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
  const ammo = w.primary && !noGun;
  return { model: ammo ? publicDir + "data/ammobox.evobj" : w.lod, lift: ammo ? 0.245 : 0, scale: 1, glow: { color: g.color, opacity: g.opacity } };
}
