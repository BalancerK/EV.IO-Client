// ev.io's results table (#performanceDiv) counts only the shots its own client fired, none while we
// play for it: ours are added to its rows (1-7-1 HUD.updateResults: the shotgun counts in none of them).
export interface Tally { shots: number; hits: number; damage: number }
const LABELS = ["Shots Fired", "Shots Missed", "Shots Hit", "Percent of shots landed", "Total damage done"];

/** ev.io's rows for its numbers and ours together; a row at 0 is left out, as ev.io does. */
export function statsRows(theirs: Tally, ours: Tally): [string, string][] {
  const shots = theirs.shots + ours.shots, hits = theirs.hits + ours.hits, damage = theirs.damage + ours.damage;
  const values = [shots || null, shots - hits || null, hits || null, shots > 0 ? Math.round((hits / shots) * 100) + "%" : null, damage ? damage.toFixed(0) : null];
  return LABELS.flatMap((l, i): [string, string][] => (values[i] === null ? [] : [[l, String(values[i])]]));
}

/** Rewrites the table ev.io just made. */
export function addToResults(div: HTMLElement, ours: Tally) {
  const table = div.querySelector("tbody") ?? div.querySelector("table");
  if (!table || !(ours.shots > 0)) return;
  const rows = [...table.querySelectorAll("tr")], label = (r: Element) => r.children[0]?.textContent?.trim() ?? "";
  const value = (l: string) => parseFloat(rows.find((r) => label(r) === l)?.children[1]?.textContent ?? "") || 0;
  const theirs = { shots: value(LABELS[0]), hits: value(LABELS[2]), damage: value(LABELS[4]) };
  const old = rows.filter((r) => LABELS.includes(label(r)));
  // (ev.io puts them after the match's K/D)
  const kd = rows.find((r) => label(r) === "K/D this match"), before = kd ? kd.nextSibling : old[0] ?? null;
  const fresh = statsRows(theirs, ours).map(([l, v]) => {
    const tr = document.createElement("tr"), a = document.createElement("td"), b = document.createElement("td");
    a.textContent = l; b.textContent = v; tr.append(a, b);
    return tr;
  });
  for (const r of fresh) table.insertBefore(r, before);
  for (const r of old) r.remove();
}
