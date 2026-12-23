// ev.io 1-7-1's weapon rules for the local player's prediction (M3 step 3.4), on a physics player
// (shortened names, as the movement code keeps it). Nothing here is in physics_extracted.js:
//   - weapon switching in PlayerState.tick: the wheel (actions 10/11, held) steps through the
//     weapons with ammo, a weapon key (just pressed) picks one, action 12 cycles the primaries; a
//     switch starts switchWeaponCountdown and cancels a reload;
//   - LocalWeaponHandler: a frame whose fire pulse (18) is just pressed fires when canPlayerFire
//     says 0; the shot lands on the next tick (applyFiredWeaponStateChange: one round, the shot
//     counter to 0), then handleReloading (refill when the countdown reaches 0; start one when the
//     clip is empty or reload (30) is held);
//   - PlayerState.lateTick: a shot arms the recoil curve (camKnockbackMin/Max), which
//     physics_extracted's tickRecoilPitch then plays.
// Weapon data: field_weapon_data with numbers as numbers (weaponDataById).

type Ps = Record<string, any>;
export type WeaponData = Record<string, unknown>;
export type WeaponTable = { dataById: Record<number, WeaponData> };

// physics names (ev.io 1-7-1)
const N = {
  weapons: "Qwf7j5k", ammo: "Qwhxdz7", clip: "Qwhw4u9", tier: "Qwhlcdr", equipped: "Qslw9vf", oldEquipped: "Qsqzq8e",
  switchCountdown: "Q3igok2", reloadCountdown: "Qv7w1q0", lastReloadDuration: "Qip7nqm",
  attributes: "Qz8l93a", switchTicks: "Qhswtsz", clipMultiplier: "Qe2qk8v", reloadBonus: "Qvven1v",
  sinceShot: "Qezh4wz", sinceBurst: "Qwx5aeh", lastFired: "Qql6t28",
  knockMin: "Qq1azjr", knockMax: "Qq1azd5", yOffsetStack: "Qm2pxgr",
  dancing: "Qcdx4mh", examining: "Qkno30b", zooming: "Qgk2mcg", health: "Qq7zdfv", justUsedAbility: "Qjb047o",
} as const;

/** ev.io's weapon ids for the weapon keys (getWeaponIDByInputAction); 12 cycles the primaries. */
const WEAPON_BY_ACTION: Record<number, number> = { 12: 4, 13: 7, 14: 6, 43: 687, 15: 8, 32: 129, 33: 262, 34: 282, 35: 281, 36: 283, 41: 635 };
const FLAG_ID = 523;

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const slotOf = (ps: Ps, id: number) => ps[N.weapons]?.[id] as Ps | undefined;
const hasRounds = (s: Ps | undefined) => !!s && (s[N.ammo] > 0 || s[N.clip] > 0);

/** The counters ev.io's tickPlayerStateCounters steps that the movement code leaves alone. */
export function tickWeaponCounters(ps: Ps) {
  if (Number.isFinite(ps[N.switchCountdown])) ps[N.switchCountdown]--;
  if (Number.isFinite(ps[N.reloadCountdown])) ps[N.reloadCountdown]--;
}

/** ev.io's b(): equip `id` if carried, with rounds, and not already in hand. */
function equip(ps: Ps, id: number, timeScale: number) {
  const s = slotOf(ps, id);
  if (!s || ps[N.equipped] === id) return;
  if (s[N.ammo] < 1 && s[N.clip] < 1) return;
  ps[N.switchCountdown] = Math.floor(num(ps[N.attributes]?.[N.switchTicks], 0) / timeScale);
  ps[N.oldEquipped] = ps[N.equipped];
  ps[N.equipped] = id;
  ps[N.reloadCountdown] = -1;
}

/** Weapon switching in ev.io's PlayerState.tick: the wheel (held), then the weapon keys (just pressed). */
export function switchWeapons(ps: Ps, held: ReadonlySet<number>, pressed: ReadonlySet<number>, weapons: WeaponTable, timeScale: number) {
  const step = ps[N.examining] ? 0 : held.has(10) ? 1 : held.has(11) ? -1 : 0;
  const slots: Record<string, Ps> = ps[N.weapons] ?? {};
  if (FLAG_ID in slots) return; // carrying the flag: no switching (playerHasFlag)
  if (step !== 0) {
    const ids = Object.keys(slots).filter((k) => hasRounds(slots[k])); // ascending, as ev.io's object
    if (ids.length) {
      const i = ids.indexOf(String(ps[N.equipped]));
      const next = parseInt(ids[(ids.length + i + step) % ids.length]);
      if (next >= 0 && next !== ps[N.equipped]) equip(ps, next, timeScale);
    }
  }
  for (const action of pressed) {
    let id = action === 12 ? 4 : (WEAPON_BY_ACTION[action] ?? 0);
    if (action === 12) {
      // the primary key: the next carried primary with rounds
      const primaries = Object.keys(slots).filter((k) => weapons.dataById[+k]?.primaryWeapon && hasRounds(slots[k])).map(Number);
      if (primaries.length) id = primaries[(primaries.indexOf(ps[N.equipped]) + 1) % primaries.length];
    }
    if (id !== 0) equip(ps, id, timeScale);
  }
}

/** ev.io's getCooldown, in ticks. */
export const cooldownTicks = (w: WeaponData, timeScale: number, zooming: boolean) =>
  Math.ceil(num(zooming && w.cooldownZoom ? w.cooldownZoom : w.cooldown, 0) / timeScale);

/**
 * ev.io's canPlayerFire: 0 fires; 1 cooling down (or an ability, or no shooting in the room), 2 no
 * rounds at all, 3 dead, 4 switching, 5 reloading, 6 clip empty, 9 not a firearm (the bomb).
 */
export function canFire(ps: Ps, weapons: WeaponTable, timeScale: number, noShooting = false): number {
  if (ps[N.justUsedAbility] || noShooting) return 1;
  const w = weapons.dataById[ps[N.equipped]], s = slotOf(ps, ps[N.equipped]);
  if (!w || !s || w.isBomb) return 9;
  if (ps[N.switchCountdown] > 0) return 4;
  const bq = w.burstQuantity, bc = w.burstCooldown;
  const burst = typeof bq === "number" && typeof bc === "number" && ps[N.sinceShot] + 1 >= bc / timeScale && ps[N.sinceBurst] + 1 < (bc * bq) / timeScale;
  if (ps[N.equipped] === ps[N.lastFired] && ps[N.sinceShot] + 1 < cooldownTicks(w, timeScale, !!ps[N.zooming]) && !burst) return 1;
  if (s[N.clip] < 1 && s[N.ammo] < 1) return 2;
  if (s[N.clip] < 1) return 6;
  if (ps[N.health] <= 0) return 3;
  if (ps[N.reloadCountdown] > 0) return 5;
  return 0;
}

/** ev.io's applyFiredWeaponStateChange: the shot, on the tick after the frame that fired. */
export function applyShot(ps: Ps, weapons: WeaponTable, timeScale: number) {
  const s = slotOf(ps, ps[N.equipped]);
  if (s) s[N.clip]--;
  ps[N.sinceShot] = 0;
  ps[N.dancing] = false;
  ps[N.examining] = false;
  ps[N.lastFired] = ps[N.equipped];
  const w = weapons.dataById[ps[N.equipped]];
  if (w && typeof w.burstQuantity === "number" && typeof w.burstCooldown === "number" && ps[N.sinceBurst] > (w.burstCooldown * w.burstQuantity) / timeScale) ps[N.sinceBurst] = 0;
}

/** ev.io's handleReloading; returns whether a reload started. */
export function handleReloading(ps: Ps, weapons: WeaponTable, timeScale: number, reloadHeld: boolean): boolean {
  if (ps[N.health] <= 0) return false;
  const w = weapons.dataById[ps[N.equipped]];
  if (!w) return false;
  const s = slotOf(ps, ps[N.equipped]);
  if (!s) return true; // ev.io: no slot for the weapon in hand
  const attrs = ps[N.attributes] ?? {};
  const clipSize = Math.ceil(num(w.clipSize, 0) * num(attrs[N.clipMultiplier], 1));
  if (ps[N.reloadCountdown] === 0) {
    const n = Math.min(s[N.ammo], clipSize - s[N.clip]);
    s[N.clip] += n; s[N.ammo] -= n;
  }
  if (ps[N.switchCountdown] < 1 && ps[N.reloadCountdown] < 1 && s[N.clip] < 9999 && s[N.clip] < clipSize && s[N.ammo] > 0 && (s[N.clip] <= 0 || reloadHeld)) {
    ps[N.reloadCountdown] = Math.floor((num(w.cooldown2, 0) - num(attrs[N.reloadBonus], 0)) / timeScale);
    ps[N.lastReloadDuration] = ps[N.reloadCountdown];
    return true;
  }
  return false;
}

/** ev.io's PlayerState.lateTick: a shot this tick arms the recoil curve. */
export function armRecoil(ps: Ps, weapons: WeaponTable) {
  if (ps[N.sinceShot] !== 0) return;
  const w = weapons.dataById[ps[N.equipped]];
  if (!w) return;
  const max = num(w.knockbackMax, 2), k = num(w.knockback, 1);
  ps[N.knockMin] = 20 * num(ps[N.yOffsetStack], 0);
  ps[N.knockMax] = ps[N.knockMin] + 0.5 * (max - ps[N.knockMin]) * k * (ps[N.zooming] ? 0.6 : 1);
  if (ps[N.knockMin] > ps[N.knockMax]) ps[N.knockMin] = ps[N.knockMax];
}

/**
 * ev.io's _applyServerPlayerWeaponState, each tick before the player's own: the server says which weapons
 * we have (pickups, the flag, the bomb), their reserve and tier; its magazine count is taken when neither
 * side reloads or switches and it is lower, or higher with our last shot old enough for it to know.
 * ahead: ticks our prediction is ahead of that server state. server: readable names (a decoded player).
 */
export function syncWeapons(ps: Ps, server: Record<string, any>, ahead: number, translate: (slot: Record<string, unknown>) => Record<string, unknown>): void {
  const theirs = server.weapons as Record<string, Record<string, any>> | undefined;
  if (!theirs) return;
  const mine: Record<string, Ps> = (ps[N.weapons] ??= {});
  const settled = ps[N.reloadCountdown] < 1 && num(server.weaponReloadingCooldownCountdown, 0) < 1 && ps[N.switchCountdown] < 1 && num(server.switchWeaponCountdown, 0) < 1;
  for (const id in theirs) {
    const s = theirs[id], m = (mine[id] ??= translate(s) as Ps);
    m[N.ammo] = s.ammo; m[N.tier] = s.tier;
    if (settled && (m[N.clip] > s.clip || (ps[N.sinceShot] >= ahead && m[N.clip] < s.clip))) m[N.clip] = s.clip;
  }
  for (const id in mine) if (!(id in theirs)) delete mine[id];
}

/** The equipped weapon's rounds: [clip, ammo] (the HUD's numbers). */
export const roundsOf = (ps: Ps): [number, number] => { const s = slotOf(ps, ps[N.equipped]); return [num(s?.[N.clip], 0), num(s?.[N.ammo], 0)]; };
