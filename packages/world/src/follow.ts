/**
 * ev.io's _getNextFollowPlayerId (spectating): the next player that may be followed after the current
 * one in the state's order (back: the one before), else from the start (back: the last).
 */
export function nextFollowId<T extends { id: string }>(players: readonly T[], valid: (p: T) => boolean, current: string | null, back: boolean): string | null {
  let pass = false, prev: string | null = null, first: string | null = null;
  for (const p of players) {
    const ok = valid(p);
    if (first === null && ok) first = p.id;
    if (pass && ok) return p.id;
    if (p.id === current) { if (back && prev !== null) return prev; if (!back) pass = true; }
    if (ok) prev = p.id;
  }
  return back ? prev : first;
}
