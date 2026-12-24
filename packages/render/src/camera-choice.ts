// Which camera ev.io shows (SceneRenderer.renderFrame), by our joinState, the matchState and the mode's rules.
// joinState: 0 in the menu, 1 playing, 2 and 3 spectating, 4 dead. matchState: 0 play, 1 the match is over,
// 2 between two rounds (nothing is drawn anew), 3 waiting for players, 4 on the battle royale ship.
import { RF } from "../../world/src/snapshot.ts";

/** Its SpectatorController: out of the match (but not while it waits for players), or dead in survival. */
export function spectatorView(joinState: number, matchState: number, rules: number): boolean {
  if (joinState === 4) return !!(rules & RF.SURVIVAL);
  if (joinState === 1) return false;
  return !!(rules & RF.SOCIAL_CAM) || (joinState !== 0 && matchState !== 3);
}

/** The match is over: its victory camera, only for who played in it (in the menu: still the camera paths). */
export const victoryView = (joinState: number, rules: number): boolean => joinState === 1 || (joinState === 4 && !(rules & RF.SURVIVAL));
