// ev.io's own teleport rules (1-7-1 playerCanUseAbility, getEnergyCostForPlayer) for the movement
// code. The sim's physics_extracted.js stands in for them with its own (`ed`): when the player state
// has no loadout array, a teleport needs a full charge (1) and spends it all. ev.io spends
// energy[level - 1] of the teleport's level in abilityBuild (3 points: a third), so with the stand-in
// the prediction refused most teleports: the server moved us anyway (a correction) and no teleport
// was drawn or heard on our side. Both servers send abilityBuild (the sim mirrors its loadout there).

import { ABILITIES, WPN_ID_FLAG } from "./abilities.ts";

/** ev.io's Teleport ability (abilities, id 0): energy per level, the god mode discount. */
const TELEPORT = { id: 0, energy: ABILITIES[0].energy, godModeEnergyMultiplier: 0.2 };

type Ps = Record<string, any>;
/** The rule functions of the movement code's `ed` module that are replaced (obfuscated names). */
export interface AbilityModule { Q94ze8t: (...a: any[]) => boolean; Qai8iwi: (...a: any[]) => number }

export function useEvioAbilityRules(ed: AbilityModule, names: Record<string, string>): void {
  const sim = { can: ed.Q94ze8t, cost: ed.Qai8iwi };
  const build = (ps: Ps) => ps?.[names.abilityBuild];
  const level = (ps: Ps, id: number) => Number(build(ps)?.[id]) || 0;
  const cost = (ps: Ps, room: any) => {
    const l = level(ps, TELEPORT.id);
    if (l === 0) return 0;
    let r = TELEPORT.energy[l - 1] ?? 0;
    const mod = room?.energyCostMod;
    if (typeof mod === "number") return r * mod;
    if (ps[names.godMode]) r *= TELEPORT.godModeEnergyMultiplier;
    return r;
  };
  ed.Qai8iwi = function (ps: Ps, def: any, room: any) {
    if (def?.sessionId !== TELEPORT.id || !build(ps)) return sim.cost.apply(this, arguments as any);
    return cost(ps, room);
  };
  ed.Q94ze8t = function (ps: Ps, def: any, room: any, weapons: any) {
    if (def?.sessionId !== TELEPORT.id || !build(ps)) return sim.can.apply(this, arguments as any);
    if (level(ps, TELEPORT.id) <= 0) return false;
    if ((Number(ps[names.mana5]) || 0) < cost(ps, room)) return false;
    if (Number(ps[names.weapons]?.[WPN_ID_FLAG]?.[names.clip]) > 0) return false; // disabledWhenHavingFlag
    const w = weapons?.dataById?.[ps[names.equippedWeaponId]];
    if (w?.noTP) return false;
    return !ps[names.crouching];
  };
}
