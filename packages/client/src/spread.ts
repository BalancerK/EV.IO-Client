// ev.io's weapon spread (1-7-1 getSpread): how far shots may stray, which its crosshair shows as
// the gap between its four lines (312 px per unit). Read from the weapon's data (field_weapon_data)
// and the player: recently fired, recently stopped moving, in the air, aiming; a battle-royale
// tier tightens primary weapons.

/** ev.io's BRweaponTierAttributes, the spread part */
const BR_TIER = { baseSpread: 0.06, spreadReductionPerTier: 0.01, zoomCoefficient: 0.5 };

export interface SpreadWeapon { spreadMax?: unknown; spreadMin?: unknown; zoomSpreadMod?: unknown; spreadMinZoom?: unknown; primaryWeapon?: unknown }
export interface SpreadPlayer { zooming: boolean; grounded: boolean; ticksSinceLastMove: number; ticksSinceLastShot: number }

const num = (v: unknown, d: number) => (typeof v === "number" ? v : d);

export function weaponSpread(timeScale: number, w: SpreadWeapon, p: SpreadPlayer, tier = 0): number {
  let spread = 0;
  if (typeof w.spreadMax === "number" && w.spreadMax > 0) {
    const max = w.spreadMax;
    const mod = p.zooming && typeof w.zoomSpreadMod === "number" ? w.zoomSpreadMod : 1;
    spread = num(w.spreadMin, 1) * mod;
    const sinceMove = p.ticksSinceLastMove * timeScale, sinceShot = p.ticksSinceLastShot * timeScale;
    if (sinceShot <= 10) spread = Math.max(spread, (mod * max * (9 - sinceShot)) / 10);
    if (sinceMove >= 1) spread = Math.max(spread, (Math.min(1.33 * mod, 1) * max * 0.7 * (9 - sinceMove)) / 10);
    if (!p.grounded && !p.zooming) spread = Math.max(1.5 * max * Math.min(1.66 * mod, 1), 0.05);
    spread = Math.max(spread, num(w.spreadMinZoom, 1));
  }
  if (w.primaryWeapon && tier > 0) {
    if (p.ticksSinceLastShot / timeScale <= 10) spread = BR_TIER.baseSpread - BR_TIER.spreadReductionPerTier * tier;
    if (p.zooming) spread *= BR_TIER.zoomCoefficient;
    if (spread < 0) spread = 0;
  }
  return spread;
}
