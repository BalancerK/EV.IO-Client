import { tr } from "./texts.ts";
import { modeRules, tickMillis } from "../../world/src/modes.ts";
import { ABILITIES as RULES, energyCost } from "../../physics/src/abilities.ts";
import type { ModeRules } from "../../world/src/modes.ts";
import { flashAlpha } from "../../world/src/projectiles.ts";
import { BOMB_DEFUSE_DISTANCE, BOMB_PLANT_DISTANCE, DEFUSE_TICKS, distance, nearest, PLANT_TICKS, RESURRECTION_RANGE } from "../../physics/src/predictor.ts";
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
//   - what the game mode changes (its clock's lines, hidden weapon panel, energy costs): modes.ts.
//   - in modes with weapon tiers (battle royale, survival, infection) the cards are ev.io's smaller ones,
//     coloured by tier, all the same size, with the weapon's picture;
//   - planting, defusing, reviving: the prompt and the bar under it (updateChannelingUI).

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

/** the HUD's canvases, the last on top (what each shows: PARTS in worker.ts) */
export const HUD_PARTS = ["abilities", "bars", "weapons", "ammo", "top", "alive", "caption", "prompt", "flash"] as const;
export type HudPart = (typeof HUD_PARTS)[number];

export interface HudCard { id: number; fill: number; count: number }
/** tier: its card's colour (1 to 4), only in modes with weapon tiers */
export interface HudWeapon { id: number; ammo: string; active: boolean; tier?: number }
/** ev.io's #resurrect_div: a line, {0} the key of an action, and a bar filling (ticks done of all) */
export interface HudPrompt { text: string; key?: number; bar?: { done: number; total: number; tickMs: number } }
export interface HudState {
  /** the corner panels (bars, cards, weapons) */
  panels: boolean;
  health: number; armor: number; stamina: number;
  cards: HudCard[];
  /** top to bottom */
  weapons: HudWeapon[];
  /** the round's clock line (ev.io's #roundCountdown), "" none */
  timer: string;
  /** the clock icon before it (only a round's time left has one) */
  timerIcon: boolean;
  /** the smaller lines under it: survival's next wave and bots alive, the round counter */
  timerLines: string[];
  /** the teams' scores beside the clock (ev.io's #team_1_top_score, #team_2_top_score); ours green, theirs red */
  teams?: { left: string; right: string; ours: 1 | 2 };
  /** the goal under the clock (ev.io's #missionInfoDiv); big: infection's "you are a …" */
  goal?: { text: string; big: boolean };
  /** battle royale (ev.io's #left_alive): "{n} left alive and {k} kills" ("{n} left alive" when out),
   * and "You placed {n}" once we died */
  alive?: { text: string; placed: string | null; /** out of the match (watching): under the clock, else at the right under the minimap */ top: boolean };
  /** planting, defusing, reviving */
  prompt?: HudPrompt;
  /** a reload in progress: ticks left of all, and a tick's length (ms); null none */
  reload: { left: number; total: number; tickMs: number } | null;
  /** a flash grenade's white (ev.io's #flashWhiteDiv, PlayerState.getFlashAlpha): null none (step 3.7a) */
  flash: { strength: number; since: number; timeScale: number; tickMs: number } | null;
}

/** The predicted values that replace the state's while we play (the HUD then answers at once). */
export interface HudPredicted { equippedWeaponId: number; clip: number; reloadCountdown: number; lastReloadDuration: number; health: number;
  /** stamina and the abilities' energy: mana, mana2 … mana8 */
  energy: Record<string, number>;
  /** ticks of planting, defusing and reviving so far, and whom */
  planting?: number; defusing?: number; reviving?: number; revivingId?: string }
export const ENERGY_FIELDS = ["mana", "mana2", "mana3", "mana4", "mana5", "mana6", "mana7", "mana8"];

const ammoText = (w: { clip?: number; ammo?: number } | undefined) => {
  const clip = w?.clip ?? 0, ammo = w?.ammo ?? 0;
  return clip > 9999 ? "∞" : `${clip} / ${ammo > 999 ? "∞" : ammo}`;
};
/** ev.io's GameConstants.ROUND_COMPLETE_MESSAGE_TICKS: the wait after a round, in ticks. */
export const ROUND_COMPLETE_MESSAGE_TICKS = 400;
const formatTime = (s: number) => `${Math.floor(s / 60)}:${(Math.floor(s) % 60).toString().padStart(2, "0")}`;

// ev.io compares gameStartsIn with the previous state's: "Game starts in" only while it counts down
let lastGameStartsIn = 0;

/** ev.io's round clock (IngameUI.updateStateOnTick): the line, its icon, and the lines under it. */
export function roundClock(g: Record<string, any>, me: Record<string, any>, tps: number): { text: string; icon: boolean; lines: string[] } {
  const mode = modeRules(g.roomParams?.gameModeId);
  const y = g.roundEndAt == null ? Number(g.ticksLeftInRound) : g.roundEndAt - g.tick;
  const startsIn = Number(g.gameStartsIn) || 0, prevStartsIn = lastGameStartsIn;
  lastGameStartsIn = startsIn;
  const lines: string[] = [];
  if (mode.countSubRounds !== undefined && mode.countSubRounds > 1) lines.push(`Round ${g.subRoundCounter} / ${mode.countSubRounds}`);
  let text = Number.isFinite(y) && y < 999999 ? formatTime(Math.max(0, y) / tps) : "", icon = text !== "";
  const plain = (t: string) => { text = t; icon = false; };
  if (g.matchState === 3) {
    plain(startsIn > 0 && startsIn < prevStartsIn ? tr("Game starts in {0} sec", Math.ceil(startsIn / tps)) : tr("Waiting for {0} players", Math.max(mode.minPlayersToStartRound ?? 2, 2)));
  } else if (g.matchState === 4 && (mode.startDelayBR ?? 0) > 0) {
    const h = mode.startDelayBR! * tps - (999999 - Number(g.ticksLeftInRound));
    plain(h >= 0 ? tr("Game starts in {0}", formatTime(h / tps)) : tr("Waiting for a human player to join"));
  } else if (y > 0) {
    const since = g.tick - g.gameStartedAt;
    if (mode.survival && mode.survivalParams) {
      const z = mode.survivalParams.wavePeriod * tps, j = mode.survivalParams.waveInitialDelay * tps;
      const wave = Math.floor((since - j) / z) + 1, next = z - ((((since + z - j) % z) + z) % z);
      plain(formatTime(Math.max(0, since) / tps));
      lines.push(tr("Wave {0} spawns in {1}", wave, formatTime(next / tps)));
      let bosses = 0, bots = 0;
      for (const id in g.players ?? {}) { const q = g.players[id]; if (q.health > 0 && q.isBoss) bosses++; if (q.health > 0 && q.isBot) bots++; }
      void bosses; // killingBossEndsGame: no mode has it
      lines.push(`${bots} ${tr("bots alive")}`);
      if (me.joinCounter > 0) lines.push(`You will join in ${formatTime(me.joinCounter / tps)}`);
    } else if (mode.zoneInterval !== undefined) {
      const le = g.zoneStartTime - since;
      if (le > 0) plain(`${tr("CIRCLE MOVES IN")} ${formatTime(le / tps)}`);
      else if (g.zoneStartRadius !== g.zoneEndRadius) plain(tr("THE CIRCLE IS MOVING") + " ...");
      else if ((mode.shipDealsDmgAfter ?? 0) > 0) plain(le > -400 ? tr("JUMP OFF THE SHIP!") : "");
    }
  } else if (Number.isFinite(y)) plain(tr("Next {0} in {1}", tr(g.matchState === 1 ? "game" : "round"), formatTime(Math.max(0, ROUND_COMPLETE_MESSAGE_TICKS + y) / tps)));
  return { text, icon, lines };
}

const BOMB_WEAPON = 635, has = (p: Record<string, any>, id: number) => (p.weapons?.[id]?.clip ?? 0) > 0;

/** ev.io's line on the bomb (search and destroy): team 1 defends, team 2 plants. */
function bombGoal(g: Record<string, any>, me: Record<string, any>, mode: ModeRules, tps: number): string {
  const won = (yes: boolean) => tr(yes ? "Your team won" : "Your team lost");
  if (g.bombHasBeenDefused) return won(me.team === 1);
  if (g.bombHasBeenPlantedAt != null && mode.bombDetonationSec !== undefined) {
    const left = mode.bombDetonationSec - (g.tick - g.bombHasBeenPlantedAt) / (Number(g.roomParams?.timeScale) || 1) / tps;
    return left <= 0 ? won(me.team === 2) : `The bomb will detonate in ${Math.ceil(left)} sec`;
  }
  if (has(me, BOMB_WEAPON)) return tr("You have the bomb. Plant it at one of the bomb sites!");
  if (me.team === 2) return Object.values<any>(g.players ?? {}).some((q) => q.team === 2 && q !== me && q.joinState === 1 && has(q, BOMB_WEAPON)) ? tr("Your team needs to plant the bomb!") : tr("The bomb has been dropped. Pick it up!");
  return me.team === 1 ? tr("Prevent the other team from planting the bomb!") : "";
}

/** ev.io's line on the flags (capture the flag). */
function flagGoal(g: Record<string, any>, me: Record<string, any>, localId: string): string {
  const us = me.team === 1 ? 1 : 2, them = 3 - us, theirs = g[`team${them}FlagCarriedByPlId`];
  if (g[`team${us}FlagCarriedByPlId`] != null) return "An enemy player has your flag. Get it back!";
  if (!g[`team${us}FlagIsInDefaultSpot`]) return "Return your flag!";
  return theirs == null ? "Get the enemy flag!" : String(theirs) === localId ? "You have the flag! Return to base!" : "Your teammate has the enemy flag!";
}

// infection: what we are, for 9 s from when it is first known or changes
let infected: { zombie: boolean; since: number } | null = null;
const INFECTION_SECONDS = 9;

/** The teams' scores and the goal (IngameUI.updateStateOnTick: only while the round's time runs). */
export function teamLine(g: Record<string, any>, me: Record<string, any>, localId: string, tps: number): Pick<HudState, "teams" | "goal"> {
  const mode = modeRules(g.roomParams?.gameModeId), out: Pick<HudState, "teams" | "goal"> = {};
  const left = g.roundEndAt == null ? Number(g.ticksLeftInRound) : g.roundEndAt - g.tick;
  const running = left > 0 && g.matchState !== 3 && g.matchState !== 4 && !mode.survival && mode.zoneInterval === undefined;
  const flags = g.team1FlagPosX != null;
  let text = "";
  if (running) {
    if (mode.showTeamScore && mode.teams) {
      const size = (t: number) => Object.values<any>(g.players ?? {}).filter((q) => q.team === t).length;
      const score = (t: number) => String(g.teamScores?.[t]?.[flags ? "flags" : "kills"] ?? 0);
      out.teams = { ours: me.team === 2 ? 2 : 1, ...(mode.showTeamSizeInsteadOfScore ? { left: `${size(1)} Humans`, right: `${size(2)} Zombies` } : { left: score(1), right: score(2) }) };
    }
    if (flags) text = tr(flagGoal(g, me, localId));
    if (mode.defuseTheBomb) text = bombGoal(g, me, mode, tps);
  }
  if (mode.isInfection && me.joinState === 1) {
    const zombie = !!me.isZombie;
    if (!infected || infected.zombie !== zombie || g.tick < infected.since) infected = { zombie, since: g.tick };
    if (g.tick - infected.since < INFECTION_SECONDS * tps) return { ...out, goal: { text: zombie ? tr("You are a zombie! Kill all humans!") : tr("You are a human! Kill all zombies!"), big: true } };
  } else if (!mode.isInfection) infected = null;
  if (text) out.goal = { text, big: false };
  return out;
}

/** ev.io's updateChannelingUI: what we plant, defuse or revive, else what we could here. */
export function promptLine(g: Record<string, any>, me: Record<string, any>, now: HudPredicted | null | undefined, bombSites: { x: number; y: number; z: number }[]): HudPrompt | undefined {
  const room = g.roomParams ?? {}, mode = modeRules(room.gameModeId), tps = room.ticksPerSec > 0 ? room.ticksPerSec : 20, scale = Number(room.timeScale) || 1, tickMs = tickMillis(room);
  const alive = (now?.health ?? me.health) > 0, at = me.position, playing = me.joinState === 1;
  const going = (done: number, total: number, doing: string, finished: string): HudPrompt => done < total ? { text: doing, bar: { done, total, tickMs } } : { text: finished };
  let out: HudPrompt | undefined;
  const reviving = now?.reviving ?? (Number(me.resurrectingTimer) || 0), planting = now?.planting ?? (Number(me.plantingBombTimer) || 0), defusing = now?.defusing ?? (Number(me.defuseTimer) || 0);
  if (mode.resurrectionTime !== undefined && reviving > 0 && alive) {
    const who = g.players?.[now?.revivingId ?? me.resurrectingPlayerId];
    if (who) out = going(reviving, mode.resurrectionTime * tps, tr("Resurrecting player {0}", who.displayName), tr("Player {0} has been resurrected", who.displayName));
  } else if ((mode.resurrectionTime ?? 0) > 0 && playing && at) {
    const dead = Object.values<any>(g.players ?? {}).filter((q) => q.health <= 0 && q.team === me.team && q.position), i = nearest(dead.map((q) => q.position), at, RESURRECTION_RANGE);
    if (i >= 0) out = { text: tr("Press and hold {0} to resurrect player {1}", "{0}", dead[i].displayName), key: 37 };
  }
  const planted = g.bombHasBeenPlantedAt !== null && g.bombHasBeenPlantedAt !== undefined;
  if (planting > 0 && alive) out = going(planting, PLANT_TICKS / scale, "Planting bomb ...", "Bomb has been planted.");
  else if (!planted && me.team === 2 && playing && at && has(me, BOMB_WEAPON) && nearest(bombSites, at, BOMB_PLANT_DISTANCE) >= 0) out = { text: "Select the bomb and hold the fire button to plant it!" };
  if (defusing > 0 && alive) out = going(defusing, DEFUSE_TICKS / scale, "Defusing bomb ...", "Bomb has been defused.");
  else if (planted && me.team === 1 && playing && at && g.bombPosX != null && distance({ x: g.bombPosX, y: g.bombPosY, z: g.bombPosZ }, at) <= BOMB_DEFUSE_DISTANCE) out = { text: tr("Press and hold {0} to defuse the bomb!", "{0}"), key: 40 };
  return out;
}

/** ev.io's battle royale line (IngameUI): players alive in the game, our kills, our place once dead. */
export function battleRoyaleLine(g: Record<string, any>, me: Record<string, any>): Pick<HudState, "alive"> {
  if (!modeRules(g.roomParams?.gameModeId).battleRoyale) return {};
  let alive = 0;
  for (const id in g.players ?? {}) { const q = g.players[id]; if (q.health > 0 && q.joinState === 1) alive++; }
  const kills = Number(me.playerScore?.kills) || 0, out = me.joinState === 4 || me.joinState === 3;
  // ev.io writes the place once, when we die, and keeps it
  if (me.health > 0) placedText = null;
  else if (placedText === null) {
    const place = alive + 1;
    placedText = tr("You placed {0}", place <= 3 ? tr(["1st", "2nd", "3rd"][place - 1]) : `${place}th`);
  }
  return { alive: { text: out ? tr("{0} left alive", alive) : tr("{0} left alive and {1} kills", alive, kills), placed: placedText, top: out } };
}
let placedText: string | null = null;

/** The HUD for the local player; weaponOrder: the weapon list's ids in its own order. */
export function hudState(g: Record<string, any>, localId: string | null, weaponOrder: number[], predicted?: HudPredicted | null, bombSites: { x: number; y: number; z: number }[] = []): HudState | null {
  const p = localId != null ? g.players?.[localId] : undefined;
  if (!p) return null;
  const room = g.roomParams ?? {}, ticksPerSec = room.ticksPerSec > 0 ? room.ticksPerSec : 20;
  const { text: timer, icon: timerIcon, lines: timerLines } = roundClock(g, p, ticksPerSec);
  const energyOf = (k: string) => Number(predicted?.energy[k] ?? p[k]) || 0;
  const health = predicted ? predicted.health : Number(p.health) || 0;
  const panels = g.matchState !== 1 && g.matchState !== 2 && p.joinState !== 2 && p.joinState !== 3;

  const mode = modeRules(room.gameModeId), cards: HudCard[] = [];
  const build: number[] = Array.isArray(p.abilityBuild) ? p.abilityBuild : [];
  for (const a of ABILITIES) {
    const level = build[a.id] ?? 0;
    if (!(level > 0) || (mode.disableImpulse && a.id === 16) || (mode.noGrenades && a.id !== 0)) continue; // (ev.io's refreshAbilityIcons)
    const rule = RULES.find((r) => r.id === a.id), cost = rule ? energyCost((k) => p[k], rule, mode) : a.energy[level - 1] ?? 0, energy = energyOf(a.field);
    const v = cost > 0 ? energy / cost : 0;
    cards.push({ id: a.id, fill: Math.round(50 * Math.min(v, 1)) / 50, count: Math.floor(v) });
  }

  const weapons = p.weapons ?? {};
  const equipped = predicted?.equippedWeaponId ?? p.equippedWeaponId;
  const own = (id: number) => (id === equipped && predicted && weapons[id] ? { ...weapons[id], clip: predicted.clip } : weapons[id]);
  const flag = weapons[FLAG_WEAPON]?.clip > 0;
  const list: HudWeapon[] = [];
  if (!mode.hideWeaponUI) for (let i = weaponOrder.length - 1; i >= 0; i--) {
    const id = weaponOrder[i];
    if (!weaponAction(id)) continue;
    const w = own(id);
    const shown = flag ? id === FLAG_WEAPON : (w && ((w.clip ?? 0) > 0 || (w.ammo ?? 0) > 0)) || id === equipped;
    if (shown) list.push({ id, ammo: ammoText(w), active: id === equipped && !!w, ...(mode.useWeaponTiers ? { tier: Math.max(1, Math.min(4, Number(w?.tier) || 1)) } : {}) });
  }

  const left = predicted ? predicted.reloadCountdown : p.weaponReloadingCooldownCountdown ?? 0;
  const total = predicted ? predicted.lastReloadDuration : p.lastWeaponReloadDuration ?? 0;
  const tickMs = tickMillis(room); // TICK_LENGTH_MILLIS
  const reload = left >= 1 && total > 0 && health > 0 && panels ? { left, total, tickMs } : null;

  const strength = Number(p.lastFlashStrength) || 0, since = Number(p.ticksSinceLastFlash), timeScale = Number(room.timeScale) || 1;
  const flash = strength > 0 && Number.isFinite(since) && flashAlpha(timeScale, strength, since, 0) > 0 ? { strength, since, timeScale, tickMs } : null;
  const prompt = promptLine(g, p, predicted, bombSites);
  return { ...(prompt ? { prompt } : {}), panels, health, armor: Number(p.armor) || 0, stamina: p.joinState === 4 ? 0 : energyOf("mana"), cards, weapons: list, timer, timerIcon, timerLines, reload, flash, ...teamLine(g, p, localId!, ticksPerSec), ...battleRoyaleLine(g, p) };
}
