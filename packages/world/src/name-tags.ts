// Name tags and health bars: ev.io 1-7-1's rules (its player-info canvases, _refreshPlayerInfoCanvasses).
// Who gets a tag:
// - every player whose joinState was 1 (in game) at some tick, from then until they leave the room;
// - never the local player;
// - nobody when roomParams.hideHealthBars, and only bosses and teammates when
//   hideEnemyNonBossHealthBars.
// The tag is hidden while health is 0.
// What it shows: the display name; under it a bar of health / maxHealth, red for enemies and green
// for teammates; armour is drawn over it in blue. The bar is left out within 3 m of the camera.
// Health and armour rises are eased over the tick, drops are immediate.
// Depth test: off (seen through walls) for teammates; for everyone while the local player is dead
// (joinState 2) or spectating (3) a room without teams; for enemies after roomParams.showEnemyBarsAfter
// seconds are left in the round.
// ev.io's predicted damage (the local player's own shots, before the server confirms them) is not
// applied: we only draw what the server says.

export interface TagPlayer {
  health0: number; health1: number; armor0: number; armor1: number; maxHealth: number;
  team: number; boss: boolean;
}
export interface TagRoom {
  teams: boolean; hideHealthBars: boolean; hideEnemyNonBossHealthBars: boolean;
  /** seconds; negative = off */
  showEnemyBarsAfter: number; ticksLeftInRound: number; ticksPerSec: number;
  /** the local player's team and joinState (-1 when there is no local player, as in a replay) */
  localTeam: number; localJoinState: number;
}
export interface TagLook {
  /** health / maxHealth, eased; the tag is hidden at 0 */
  health: number;
  armor: number;
  /** the bar is green (teammate) rather than red */
  friend: boolean;
  /** drawn over walls */
  throughWalls: boolean;
}

/** Whether a player gets a tag at all (ev.io decides once, when the tag is made). */
export function wantsTag(p: { team: number; boss: boolean; joinState: number }, room: TagRoom, isLocal: boolean): boolean {
  if (isLocal || room.hideHealthBars || p.joinState !== 1) return false;
  return !(room.hideEnemyNonBossHealthBars && p.team !== room.localTeam && !p.boss);
}

/** lerp: the fraction of the tick (ev.io's lerpTime). Null while the tag is hidden (no health). */
export function tagLook(p: TagPlayer, room: TagRoom, lerp: number): TagLook | null {
  const ease = (a: number, b: number) => (b > a ? a + (b - a) * lerp : b);
  const health = ease(p.health0, p.health1) / (p.maxHealth || 1);
  if (health <= 0) return null;
  const armor = ease(p.armor0, p.armor1);
  const lateRound = room.showEnemyBarsAfter >= 0 && room.ticksLeftInRound / (room.ticksPerSec || 20) < room.showEnemyBarsAfter;
  const deadOrSpectating = room.localJoinState === 2 || room.localJoinState === 3;
  const watching = deadOrSpectating && ((room.localJoinState !== 4 && room.localJoinState !== 3) || !room.teams);
  const sameTeam = p.team !== 0 && p.team === room.localTeam;
  // ev.io: a local team above 2 counts as team 1 for the colour (not for the depth test)
  const colourTeam = room.localTeam > 2 ? 1 : room.localTeam;
  return { health, armor, friend: !(p.team === 0 || p.team !== colourTeam), throughWalls: lateRound || watching || sameTeam };
}

/**
 * The tag's size (ev.io's _refreshPlayerInfoScale): sprite scale (2a, a) without size attenuation,
 * so it keeps about the same size on screen, growing up to 8x as the player gets closer than 30 m.
 */
export function tagScale(fov: number, distance: number): number {
  return (0.08 / (100 / fov)) * Math.min(Math.max(30 / distance, 0.9), 8);
}

/** Height of the tag over the player's feet (ev.io: 0.62 m over the head). */
export const tagHeight = (scale: number, playerHeight: number) => 0.62 + scale * playerHeight;

/** ev.io clears the bar within this distance (m) of the camera. */
export const BAR_MIN_DISTANCE = 3;
/** The bar's height (0-1). ev.io's bar is on or off at 3 m, and blinks in a close fight; ours shrinks away down to 2.2 m. */
export const barHeight = (distance: number) => Math.min(1, Math.max(0, (distance - 2.2) / (BAR_MIN_DISTANCE - 2.2)));
