/** The HUD's texts ev.io translates, in its own words ({0}, {1}: filled in). */
export const HUD_TEXTS = [
  "Game starts in {0} sec", "Waiting for {0} players", "Game starts in {0}", "Waiting for a human player to join", "Wave {0} spawns in {1}", "bots alive",
  "CIRCLE MOVES IN", "THE CIRCLE IS MOVING", "JUMP OFF THE SHIP!", "Next {0} in {1}", "game", "round", "Resurrecting player {0}", "Player {0} has been resurrected",
  "Press and hold {0} to resurrect player {1}", "Press and hold {0} to defuse the bomb!", "You placed {0}", "1st", "2nd", "3rd", "{0} left alive", "{0} left alive and {1} kills",
  "Out of ammo", "The bomb has been dropped. Pick it up!", "You have the bomb. Plant it at one of the bomb sites!", "Your team needs to plant the bomb!", "Prevent the other team from planting the bomb!",
  "Your team won", "Your team lost", "Get the enemy flag!", "Return your flag!", "You have the flag! Return to base!", "An enemy player has your flag. Get it back!", "Your teammate has the enemy flag!",
  "You are a zombie! Kill all humans!", "You are a human! Kill all zombies!",
] as const;
let phrases: Record<string, string> = {};
/** English text -> the player's language, where ev.io has it. */
export function setPhrases(p: Record<string, string>) { phrases = p; }
export function tr(text: string, ...args: (string | number)[]): string {
  return (phrases[text] ?? text).replace(/\{(\d)\}/g, (whole, i) => (args[+i] === undefined ? whole : String(args[+i])));
}
