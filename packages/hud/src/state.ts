import { flashAlpha } from "../../world/src/projectiles.ts";
// What the HUD shows, worked out from ev.io's game state (M3 step 3.5) in the net worker, so the HUD
// worker gets a small plain object only when something it shows has changed. As ev.io's HUD module
// (updateStateOnTick, updateOwnHealthbar, updateOwnStamina, updateActiveAbilityCooldowns,
// updateWeaponIconVisibility, updateWpnState, updateReloadBar):
//   - the bars: health and armor 340 px per unit (the state's values are fractions of max health),
//     stamina (mana) likewise;
//   - ability cards: each active ability with points in the build (abilityBuild[id] > 0), in id
//     order; filled by energy / cost (cost: the ability's energy at its level), counting whole charges;
//   - weapons: one card per weapon with a hotkey action, in the weapon list's order reversed; shown
//     when carried with rounds left, or held; while carrying the flag only the flag's, which has no
//     card (no hotkey), so none;
//   - the round's time left (ticksLeftInRound, or roundEndAt - tick), "m:ss", none from 999999 ticks;
//     once it runs out, "Next game in m:ss" ("round" between sub-rounds, matchState 2), counting
//     ROUND_COMPLETE_MESSAGE_TICKS (400) past the end (step 3.7b);
//   - dead (joinState 4): no stamina (ev.io's own client shows its bar empty then; step 3.7b);
//   - the panels hide between rounds (matchState 1 or 2) and while spectating (joinState 2 or 3).
// Not here: game modes' own lines (survival waves, the circle, team scores, "Game starts in"), the
// mode's energy cost factor (energyCostMod) and god mode's, weapon tiers (Battle Royale).

/** The active abilities: energy per level, the state field it is paid from, its hotkey action, its
 *  icon (ev.io's icons/new_abilities_square/<icon>_l0.svg and _l1.svg) and hotkey colour. */
export interface AbilityDef { id: number; energy: number[]; field: string; action: number; icon: string; color: string }
const ORANGE = "rgb(255, 155, 38)", BLUE = "rgb(0, 209, 255)", GREEN = "rgb(80, 217, 29)";
export const ABILITIES: AbilityDef[] = [
  { id: 0, energy: [1, 0.5, 0.333, 0.25, 0.2], field: "mana5", action: 9, icon: "tp", color: ORANGE },
  { id: 8, energy: [0.5], field: "mana2", action: 19, icon: "grenade", color: BLUE },
  { id: 9, energy: [1], field: "mana3", action: 20, icon: "smoke", color: GREEN },
  { id: 10, energy: [1], field: "mana3", action: 21, icon: "flash", color: GREEN },
  { id: 13, energy: [1], field: "mana6", action: 22, icon: "sticky", color: BLUE },
  { id: 14, energy: [1], field: "mana7", action: 23, icon: "mine", color: BLUE },
  { id: 15, energy: [1], field: "mana4", action: 24, icon: "tripwire", color: "" },
  { id: 16, energy: [0.5], field: "mana8", action: 38, icon: "imp", color: BLUE },
];

/** A weapon's hotkey action (ev.io's getInputActionByWeaponID); 0: no card. */
export function weaponAction(id: number): number {
  switch (id) {
    case 4: case 5: case 9: case 336: case 701: return 12; // auto rifle, hand cannon, laser, burst rifle, sweeper
    case 7: return 13; case 6: return 14; case 687: return 43; case 8: return 15; case 129: return 32;
    case 262: return 33; case 282: return 34; case 281: return 35; case 283: return 36; case 635: return 41;
  }
  return 0;
}
export const FLAG_WEAPON = 523;

/** ev.io's names for key codes (humanReadableKeyMap). */
const KEY_NAMES: Record<string, string> = { "-1": "Leftmouse", "-3": "Rightmouse", "-10": "Mousewheel Up", "-11": "Mousewheel Down", 16: "Shift", 17: "Ctrl", 18: "Alt", 32: "Space", 187: "+", 188: ",", 189: "-", 190: ".", 191: "#" };
for (let c = 48; c <= 57; c++) KEY_NAMES[c] = String.fromCharCode(c);
for (let c = 65; c <= 90; c++) KEY_NAMES[c] = String.fromCharCode(c);
/** The key shown for an action: the first key bound to it (ev.io's getKeyCodeFromInputAction), "" none. */
export function keyLabel(action: number, keyCodeToActionMap: Record<string, number>): string {
  for (const k in keyCodeToActionMap) if (Math.floor(keyCodeToActionMap[k]) === Math.floor(action)) return KEY_NAMES[k] ?? "";
  return "";
}

export interface HudCard { id: number; fill: number; count: number }
export interface HudWeapon { id: number; ammo: string; active: boolean }
export interface HudState {
  /** the corner panels (bars, cards, weapons) */
  panels: boolean;
  health: number; armor: number; stamina: number;
  cards: HudCard[];
  /** top to bottom */
  weapons: HudWeapon[];
  /** the round's time left, "" none */
  timer: string;
  /** a reload in progress: ticks left of all, and a tick's length (ms); null none */
  reload: { left: number; total: number; tickMs: number } | null;
  /** a flash grenade's white (ev.io's #flashWhiteDiv, PlayerState.getFlashAlpha): null none (step 3.7a) */
  flash: { strength: number; since: number; timeScale: number; tickMs: number } | null;
}

/** The predicted values that replace the state's while we play (the HUD then answers at once). */
export interface HudPredicted { equippedWeaponId: number; clip: number; reloadCountdown: number; lastReloadDuration: number; health: number;
  /** stamina and the abilities' energy: mana, mana2 … mana8 */
  energy: Record<string, number> }
export const ENERGY_FIELDS = ["mana", "mana2", "mana3", "mana4", "mana5", "mana6", "mana7", "mana8"];

const ammoText = (w: { clip?: number; ammo?: number } | undefined) => {
  const clip = w?.clip ?? 0, ammo = w?.ammo ?? 0;
  return clip > 9999 ? "∞" : `${clip} / ${ammo > 999 ? "∞" : ammo}`;
};
/** ev.io's GameConstants.ROUND_COMPLETE_MESSAGE_TICKS: the wait after a round, in ticks. */
export const ROUND_COMPLETE_MESSAGE_TICKS = 400;
const formatTime = (s: number) => `${Math.floor(s / 60)}:${(Math.floor(s) % 60).toString().padStart(2, "0")}`;

/** The HUD for the local player; weaponOrder: the weapon list's ids in its own order. */
export function hudState(g: Record<string, any>, localId: string | null, weaponOrder: number[], predicted?: HudPredicted | null): HudState | null {
  const p = localId != null ? g.players?.[localId] : undefined;
  if (!p) return null;
  const room = g.roomParams ?? {}, ticksPerSec = room.ticksPerSec > 0 ? room.ticksPerSec : 20;
  const ticksLeft = g.roundEndAt == null ? g.ticksLeftInRound : g.roundEndAt - g.tick;
  const ended = typeof ticksLeft === "number" && ticksLeft <= 0 && (g.matchState === 1 || g.matchState === 2);
  const timer = ended ? `Next ${g.matchState === 1 ? "game" : "round"} in ${formatTime(Math.max(0, ROUND_COMPLETE_MESSAGE_TICKS + ticksLeft) / ticksPerSec)}`
    : typeof ticksLeft === "number" && ticksLeft < 999999 ? formatTime(Math.max(0, ticksLeft) / ticksPerSec) : "";
  const energyOf = (k: string) => Number(predicted?.energy[k] ?? p[k]) || 0;
  const health = predicted ? predicted.health : Number(p.health) || 0;
  const panels = g.matchState !== 1 && g.matchState !== 2 && p.joinState !== 2 && p.joinState !== 3;

  const cards: HudCard[] = [];
  const build: number[] = Array.isArray(p.abilityBuild) ? p.abilityBuild : [];
  for (const a of ABILITIES) {
    const level = build[a.id] ?? 0;
    if (!(level > 0)) continue;
    const cost = a.energy[level - 1] ?? 0, energy = energyOf(a.field);
    const v = cost > 0 ? energy / cost : 0;
    cards.push({ id: a.id, fill: Math.round(50 * Math.min(v, 1)) / 50, count: Math.floor(v) });
  }

  const weapons = p.weapons ?? {};
  const equipped = predicted?.equippedWeaponId ?? p.equippedWeaponId;
  const own = (id: number) => (id === equipped && predicted && weapons[id] ? { ...weapons[id], clip: predicted.clip } : weapons[id]);
  const flag = weapons[FLAG_WEAPON]?.clip > 0;
  const list: HudWeapon[] = [];
  for (let i = weaponOrder.length - 1; i >= 0; i--) {
    const id = weaponOrder[i];
    if (!weaponAction(id)) continue;
    const w = own(id);
    const shown = flag ? id === FLAG_WEAPON : (w && ((w.clip ?? 0) > 0 || (w.ammo ?? 0) > 0)) || id === equipped;
    if (shown) list.push({ id, ammo: ammoText(w), active: id === equipped && !!w });
  }

  const left = predicted ? predicted.reloadCountdown : p.weaponReloadingCooldownCountdown ?? 0;
  const total = predicted ? predicted.lastReloadDuration : p.lastWeaponReloadDuration ?? 0;
  const tickMs = 50 * (room.isDoubleTicks ? 0.5 : 1); // TICK_LENGTH_MILLIS
  const reload = left >= 1 && total > 0 && health > 0 && panels ? { left, total, tickMs } : null;

  const strength = Number(p.lastFlashStrength) || 0, since = Number(p.ticksSinceLastFlash), timeScale = Number(room.timeScale) || 1;
  const flash = strength > 0 && Number.isFinite(since) && flashAlpha(timeScale, strength, since, 0) > 0 ? { strength, since, timeScale, tickMs } : null;
  return { panels, health, armor: Number(p.armor) || 0, stamina: p.joinState === 4 ? 0 : energyOf("mana"), cards, weapons: list, timer, reload, flash };
}
