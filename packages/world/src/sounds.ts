// The game's sounds while we play (M3 step 3.6), as ev.io's AudioPlayer decides them (onTick,
// playLocalPlayerSounds, playAllPlayerSounds, renderFrame; HUD.updateReloadBar for the reload).
// ev.io plays them with Howler from its public/sounds folder; here the page plays them with WebAudio
// (packages/client/src/audio.ts) from the same files on ev.io's server. Rules:
//   - a sound at a place: volume × (1 - distance / falloff), falloff 60 m unless said, at most 1, not
//     played at 0; panned by how much nearer it is to a point 1 m right of the camera than 1 m left
//     (Howler's stereo, -1 … 1); a sound without a place: centred, its volume as given (at most 1);
//   - ev.io plays every sound at its normal speed (ALLOW_AUDIO_PITCH_CHANGES is off) and no death
//     sound (ENABLE_DEATH_SOUND is off);
//   - a name with several files plays one at random.
// Not here (later): abilities' own sounds, pickups, the bomb, the slide loop,
// dancing, resurrection, lightning, the gliding wind, weapon skins' own sounds.

import { hashString } from "../../physics/src/shots.ts";

/** ev.io's soundLinks for the sounds played here: name -> files in public/sounds. */
export const SOUND_FILES: Record<string, string[]> = {
  step: ["step1.mp3", "step2.mp3", "step3.mp3"], jump: ["jump.mp3"], walljump: ["walljump7.mp3"], blink: ["blink.mp3"], regen: ["regen.mp3"],
  get_hit: ["get_hit.mp3"], switch_weapon: ["switch_weapon.mp3"], sword_unsheath: ["sword1.mp3", "sword2.mp3", "sword3.mp3"],
  shotgun_reload_short: ["shotgun_reload0.mp3"], enemyHit: ["hit_enemy.mp3"], enemyHitCritical: ["hit_enemy_crit.mp3"],
  mg: ["ar1z_lower2.mp3"], mg_me: ["ar1z_lower2.mp3"], reload_mg: ["mg_reload.mp3"],
  handgun: ["handgun1_lower.mp3"], handgun_me: ["handgun1_lower.mp3"], handgun_reload: ["handgun_reload.mp3"],
  sniper: ["sniper1.mp3", "sniper2.mp3"], reload_rl: ["sniper_reload.mp3"],
  shotgun: ["shotgun.mp3"], shotgun_reload_long: ["shotgun_reload.mp3"],
  rocketLaunch: ["rocket_launch.mp3"], laser: ["laser1.mp3", "laser2.mp3", "laser3.mp3", "laser4.mp3"], laser_me: ["laser1.mp3", "laser2.mp3", "laser3.mp3", "laser4.mp3"], laserRecharge: ["laser_reload.mp3"],
  sword: ["sword.mp3"], deagle: ["deagle.mp3", "deagle2.mp3"], deagle_reload: ["deagle_reload.mp3"], smg: ["smg.mp3"], smg_reload: ["smg_reload.mp3"],
  grenade_launch: ["grenade_launch.mp3"], burst_rifle: ["burst.mp3"], burst_rifle_me: ["burst.mp3"], bullup: ["bullup.mp3"], bullup_me: ["bullup.mp3"],
  // projectiles (step 3.7a)
  grenadeThrow: ["grenade_throw.mp3"], explosion: ["explo.mp3"], explosion_big: ["explo_big.mp3"], impulse_grenade: ["impulse_grenade.mp3"], rocketFly: ["rocket-fly.mp3"],
  grenadeBounce: ["grenade-bounce.mp3"], beep: ["beep.mp3"], flash: ["flash.mp3"], flash_start: ["flash_start.mp3"], smoke: ["smoke.mp3"], rocketBeep: ["rocket-beep.mp3"],
  sizzle1: ["sizzle_lower.mp3"], ear_ring: ["ear_ring.mp3"],
  zombie: ["halloween_sounds_chosen/zombie_sounds/zom1.mp3", "halloween_sounds_chosen/zombie_sounds/zom2.mp3", "halloween_sounds_chosen/zombie_sounds/zom3.mp3"],
};

export const DEFAULT_FALLOFF = 60, THIRD_PARTY_FIRE_VOLUME = 0.35, STEP_SOUND_PERIOD = 6, HEALTH_REGEN_PER_TICK = 0.01;

/** A sound to play: at a place (x, y, z) or not; tag: one that a later cue may stop ("reload"). */
export interface SoundCue { name: string; volume: number; x?: number; y?: number; z?: number; falloff?: number; delayMs?: number; tag?: string; stop?: boolean }
/** A sound ready for the page: its volume and pan worked out (the render worker's camera). */
export interface SoundPlay { name: string; volume: number; pan: number; delayMs?: number; tag?: string; stop?: boolean }

/** ev.io's getVolumeModifier and getSound's stereo for a camera at c looking along forward (fx, fz). */
export function placeSound(cue: SoundCue, cx: number, cy: number, cz: number, fx: number, fz: number): SoundPlay | null {
  if (cue.stop) return { name: cue.name, volume: 0, pan: 0, tag: cue.tag, stop: true };
  let volume = cue.volume, pan = 0;
  if (cue.x !== undefined) {
    const x = cue.x, y = cue.y ?? 0, z = cue.z ?? 0;
    const d = Math.hypot(x - cx, y - cy, z - cz);
    if (d > 0) volume *= 1 - d / (cue.falloff ?? DEFAULT_FALLOFF);
    // ev.io: left point (fz, -fx) and right point (-fz, fx) from the camera, normalised in the ground plane
    const n = Math.hypot(fx, fz) || 1, lx = fz / n, lz = -fx / n;
    const dl = Math.hypot(x - (cx + lx), y - cy, z - (cz + lz)), dr = Math.hypot(x - (cx - lx), y - cy, z - (cz - lz));
    pan = Math.max(-1, Math.min(1, 0.5 * (dl - dr)));
  }
  volume = Math.min(volume, 1);
  if (volume <= 0) return null;
  return { name: cue.name, volume, pan, ...(cue.delayMs ? { delayMs: cue.delayMs } : {}), ...(cue.tag ? { tag: cue.tag } : {}) };
}

/** What playAllPlayerSounds reads of a player (a state's player, or the predicted one). */
export interface SoundPlayer {
  id: string; health: number; joinState: number; position: { x: number; y: number; z: number }; velocity?: { y: number };
  grounded: boolean; sprinting: boolean; crouching: boolean; zooming: boolean; justTeleported: boolean; ticksSinceLastJump: number;
  lastWallJumpAngle?: { x: number; y: number; z: number };
}

/**
 * ev.io's playAllPlayerSounds for one player between two ticks: a jump, a wall jump, a teleport, a
 * landing (louder the faster it fell), steps (one every 6 ticks while moving on the ground, 0.9×
 * sprinting, 1.5× zoomed or crouched, each player on its own beat), the regeneration tick. local:
 * the player we play (no place: ev.io plays its own sounds centred). rand: Math.random (tests).
 */
export function playerSounds(prev: SoundPlayer | undefined, cur: SoundPlayer, tick: number, local: boolean, timeScale: number, regenAt: Map<string, number>, rand = Math.random): SoundCue[] {
  const out: SoundCue[] = [];
  if (cur.joinState !== 1 || !(cur.health > 0)) return out;
  const at = local ? {} : { x: cur.position.x, y: cur.position.y, z: cur.position.z };
  const r = (a: number, b: number) => a + (b - a) * rand();
  if (cur.justTeleported) out.push({ name: "blink", volume: 0.5, ...at });
  if (cur.ticksSinceLastJump === 0) out.push({ name: "jump", volume: 0.2, ...at });
  const w = cur.lastWallJumpAngle;
  if (w && w.x * w.x + w.y * w.y + w.z * w.z > 0) out.push({ name: "walljump", volume: 0.5, ...at });
  let period = STEP_SOUND_PERIOD;
  if (cur.sprinting) period = 0.9 * STEP_SOUND_PERIOD;
  if (cur.zooming || cur.crouching) period = 1.5 * STEP_SOUND_PERIOD;
  if (prev && !prev.grounded && cur.grounded) out.push({ name: "step", volume: Math.max(Math.min(1.7 * -(prev.velocity?.y ?? 0), 1), 0), ...at });
  period = Math.floor(period / timeScale);
  const moved = prev ? Math.hypot(cur.position.x - prev.position.x, cur.position.y - prev.position.y, cur.position.z - prev.position.z) : 0;
  if (prev && cur.grounded && moved > 1e-5 && period > 0 && (Math.floor(1000 * hashString(cur.id)) + tick) % period === 1) {
    const v = cur.zooming || cur.crouching ? 0.4 * r(0.49, 0.62) : cur.sprinting ? 0.4 * r(0.9, 1) : 0.4 * r(0.79, 0.95);
    out.push({ name: "step", volume: v, ...at });
  }
  if (prev && Math.abs(cur.health - (prev.health + HEALTH_REGEN_PER_TICK * timeScale)) < 1e-9 && !((regenAt.get(cur.id) ?? -Infinity) + 100 >= tick)) {
    out.push({ name: "regen", volume: 1, falloff: 15, ...at });
    regenAt.set(cur.id, tick);
  }
  return out;
}

/** A weapon's sounds from its data (field_weapon_data). */
export interface WeaponSounds { shoot?: string; shootVolume: number; reload?: string; primary: boolean; melee: boolean; pump: boolean }
export function weaponSounds(data: Record<string, unknown>): WeaponSounds {
  const flag = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
  return {
    shoot: typeof data.shootSound === "string" ? data.shootSound : undefined,
    shootVolume: data.shootSoundVolume !== undefined ? Number(data.shootSoundVolume) : 1,
    reload: typeof data.reloadSound === "string" ? data.reloadSound : undefined,
    primary: flag(data.primaryWeapon), melee: flag(data.melee), pump: flag(data.playReloadAnimation),
  };
}
