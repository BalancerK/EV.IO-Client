// ev.io's game mode rules (its gameModes table, by roomParams.gameModeId). A room's own settings
// (gravity, time scale, damage, tick length ...) are in roomParams; what the MODE changes (teams, hidden
// health bars, the zone, resurrection times, energy costs ...) is only in this table, which the server
// never sends. The movement code we load at run time carries ev.io's whole table: `setModes` takes it
// (takeover.ts loadPhysics). Until then, or without it (the viewer), the rules below stand in.

export interface ModeRules {
  name?: string;
  teams?: boolean; hideHealthBars?: boolean; hideEnemyNonBossHealthBars?: boolean; showEnemyBarsAfter?: number;
  survival?: boolean; battleRoyale?: boolean; onlyTeamSpec?: boolean; allowFreeSpecCam?: boolean; resurrectionTime?: number;
  minimap?: boolean; minimapZoom?: number;
  zoneInterval?: number; zoneDuration?: number; shipDealsDmgAfter?: number;
  disableMapTeleporters?: boolean; enableGlide?: boolean;
  showTeamScore?: boolean; showTeamSizeInsteadOfScore?: boolean; isInfection?: boolean; defuseTheBomb?: boolean; bombDetonationSec?: number;
  /** weapons have tiers (their colour in the weapon list, damage per tier) */
  useWeaponTiers?: boolean;
  noShooting?: boolean; noGrenades?: boolean; disableImpulse?: boolean; noTripMines?: boolean; energyCostMod?: number;
  playersSpawnWithNoGun?: boolean; hideWeaponUI?: boolean; dontShowFPWeapons?: boolean; dontShowWeaponsOnPlayers?: boolean;
  alwaysUseSprintAnim?: boolean; allow3rdPersonCam?: boolean; useSocialCam?: boolean; distanceFalloffMultiplier?: number;
  minPlayersToStartRound?: number; startDelayBR?: number; countSubRounds?: number;
  survivalParams?: { waveInitialDelay: number; wavePeriod: number };
}

const FREE: ModeRules = { allowFreeSpecCam: true, allow3rdPersonCam: true };
const LTS: ModeRules = { allow3rdPersonCam: true, teams: true, onlyTeamSpec: true, resurrectionTime: 3, countSubRounds: 5, showEnemyBarsAfter: 30 };
const SURVIVAL: ModeRules = { ...FREE, teams: true, survival: true, useWeaponTiers: true, resurrectionTime: 10, startDelayBR: 30, disableImpulse: true, disableMapTeleporters: true, survivalParams: { waveInitialDelay: 2.5, wavePeriod: 25 } };
const FALLBACK: Record<string, ModeRules> = {
  social: { ...FREE, hideHealthBars: true, playersSpawnWithNoGun: true, noShooting: true, noGrenades: true, hideWeaponUI: true, dontShowFPWeapons: true, dontShowWeaponsOnPlayers: true, alwaysUseSprintAnim: true, useSocialCam: true },
  swords: { ...FREE, playersSpawnWithNoGun: true, hideWeaponUI: true }, sniper_shotgun: { ...FREE, playersSpawnWithNoGun: true },
  mayhem: { ...FREE, name: "Mayhem", energyCostMod: 0.3, distanceFalloffMultiplier: 4 },
  team_deathmatch: { ...FREE, teams: true, showTeamScore: true }, team_deathmatch_earn: { ...FREE, teams: true, showTeamScore: true }, capture_the_flag: { ...FREE, teams: true, showTeamScore: true },
  snipe_the_streamer: { ...FREE, teams: true, noTripMines: true }, infection: { ...FREE, teams: true, minPlayersToStartRound: 2, showTeamScore: true, showTeamSizeInsteadOfScore: true, isInfection: true, useWeaponTiers: true },
  last_man_standing: { allow3rdPersonCam: true, battleRoyale: true, useWeaponTiers: true, enableGlide: true, hideHealthBars: true, minimap: true, playersSpawnWithNoGun: true, zoneInterval: 80, zoneDuration: 25, shipDealsDmgAfter: 15, startDelayBR: 40, minPlayersToStartRound: 5, distanceFalloffMultiplier: 3 },
  last_team_standing: LTS, last_team_standing_earn: LTS,
  search_and_destroy: { allow3rdPersonCam: true, teams: true, onlyTeamSpec: true, minimap: true, minimapZoom: 2, countSubRounds: 6, defuseTheBomb: true, bombDetonationSec: 60 },
  survival: SURVIVAL, survival_earn: SURVIVAL,
};
let table: Record<string, ModeRules> | null = null;

/** ev.io's own table (null: back to the stand-in). */
export function setModes(t: Record<string, ModeRules> | null | undefined): void {
  table = t ?? null;
  // the movement code's copy has scrambled names inside survivalParams: the waves' times are the stand-in's
  // (the same in both survival modes)
  if (table) for (const [id, m] of Object.entries(table)) if (m.survivalParams && !Number.isFinite(m.survivalParams.wavePeriod)) table[id] = { ...m, survivalParams: { ...m.survivalParams, ...SURVIVAL.survivalParams! } };
}
/** The rules of a room's mode; an unknown mode plays as a plain deathmatch. */
export function modeRules(gameModeId: unknown): ModeRules {
  const id = String(gameModeId ?? "");
  return (table && Object.hasOwn(table, id) ? table[id] : undefined) ?? (Object.hasOwn(FALLBACK, id) ? FALLBACK[id] : undefined) ?? FREE;
}
/** ev.io's tick length: 50 ms, half in a "double ticks" room. */
export const tickMillis = (room: { isDoubleTicks?: unknown } | undefined) => (room?.isDoubleTicks ? 25 : 50);
