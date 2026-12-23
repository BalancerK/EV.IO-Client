// Damage numbers (M3 step 3.5b), as ev.io's renderer shows them (_handleDmgEvent, _updateDmgTexts):
//   - for our own hits as we predict them (several in one frame, a shotgun's pellets: one number per
//     target, their sum, as without a headshot) and for the server's damage events marked
//     renderNumber, not on us, not "for spectators only" while we play, and only if the target can be
//     seen from the camera; only on enemies (no team, or another team than the shooter's);
//   - the number: damage × 100, rounded; red for a headshot, light blue if the target has armour,
//     else white; 70 px Arial in a 200 × 100 box, at its centre 80 px down;
//   - placed 1.25 m (× the target's scale) above the target's feet where it was hit, drifting from
//     there in a random direction, its box 200·h × 100·h px with h = max(0.15, 60 / fov · 10 / distance
//     · scale), scale = max(damage·100 / 15 · 0.3 + 0.5, 0.8); full for 0.27 s, gone at 0.6 s.

export interface DamageNumber { x: number; y: number; z: number; text: string; color: string; scale: number }
/** One number on the screen this frame: its box's centre and size h (CSS px), and its opacity. */
export interface ScreenNumber { x: number; y: number; h: number; alpha: number; text: string; color: string }

export const NUMBER_LIFE_MS = 600;
const HEAD_MOD = 1.5, HEAD_MOD_DEAGLE = 1.55, HEAD_MOD_SWEEPER = 1.3334;

/**
 * A hit's damage in fractions of health (ev.io's getDmg, getBulletsForFiredWeapon and
 * getLocalDamageEvents): the weapon's dmg (× dmgModifierZooming while zooming) × WEAPON_DAMAGE_MULTIPLIER
 * (0.01) × the headshot factor × the room's dmgMultiplier. room: battle royale's own damage
 * (brDmg, or 0.7 of it), and × 1.15 (or the weapon's dmgPerTier) per tier above the first. (No item of
 * ev.io's table has a dmgModifier.)
 */
const LASER = 9;
export function hitDamage(weaponId: number, weapon: Record<string, unknown>, zooming: boolean, headshot: boolean, roomDmgMultiplier: number, target: { instagib?: boolean; godMode?: boolean } = {}, room: { battleRoyale?: boolean; useWeaponTiers?: boolean; tier?: number } = {}): { damage: number; mult: number } {
  let damage = (Number(weapon.dmg) || 0) * 0.01;
  if (room.battleRoyale) damage = weapon.brDmg !== undefined ? Number(weapon.brDmg) * 0.01 : damage * 0.7;
  if (room.useWeaponTiers) damage *= Math.pow(weapon.dmgPerTier !== undefined ? Number(weapon.dmgPerTier) : 1.15, Math.max((room.tier || 0) - 1, 0));
  if (zooming && weapon.dmgModifierZooming) damage *= Number(weapon.dmgModifierZooming);
  const mult = headshot ? (weaponId === 281 ? HEAD_MOD_DEAGLE : weaponId === 701 ? HEAD_MOD_SWEEPER : HEAD_MOD) : 1;
  // ev.io: a god mode target takes a twentieth; in instagib the laser always kills
  if (target.instagib && weaponId === LASER) return { damage: 1, mult };
  if (target.godMode) damage *= 0.05;
  return { damage: damage * mult * (Number.isFinite(roomDmgMultiplier) ? roomDmgMultiplier : 1), mult };
}

/** The number for a hit on a target standing at (x, y, z). */
export function damageNumber(x: number, y: number, z: number, targetScale: number, damage: number, mult: number, targetArmor: number): DamageNumber {
  const value = damage * 100;
  return {
    x, y: y + 1.25 * (targetScale || 1), z, text: Math.round(value).toString(),
    color: targetArmor > 0 ? "#9ed3ff" : mult > 1 ? "#d82f2f" : "white",
    scale: Math.max((value / 15) * 0.3 + 0.5, 0.8),
  };
}

/**
 * Where a number is drawn: ndcX, ndcY its point projected; distance from the camera; fov the
 * camera's vertical fov (degrees); age (ms); angle its drift direction; null once gone.
 */
export function placeNumber(n: DamageNumber, ndcX: number, ndcY: number, distance: number, fov: number, width: number, height: number, ageMs: number, angle: number): ScreenNumber | null {
  if (ageMs > NUMBER_LIFE_MS) return null;
  const o = ageMs / 50, drift = 2 * (1 - 1 / (0.9 * o + 1));
  const x = ndcX + (Math.cos(angle) * drift) / distance, y = ndcY + (Math.sin(angle) * drift) / distance;
  const h = Math.max(0.15, (60 / fov) * (10 / distance) * n.scale);
  return { x: ((x + 1) * width) / 2, y: ((1 - y) * height) / 2, h, alpha: Math.max(3 * 0.6 - 0.15 * o, 0), text: n.text, color: n.color };
}
