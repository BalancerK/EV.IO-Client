// Writes packages/physics/names/<build>.json: for each field of a decoded player (and its attributes,
// weapon slots and last damage actor), the obfuscated name ev.io's movement code uses for it.
//
// ev.io 1-7-1's client predicts on the decoded player object itself (readable names), while the
// movement code the sim extracted from ev.io (sim/physics_extracted.js, loaded at runtime, never
// copied here) uses the older obfuscated names. The table is metadata, like the decoder schema.
//
// Input: research-notes/data/1-7-1/q_names_171.json (obfuscated -> readable) and our schema.
//   node tools/extract-physics-names.ts
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const re = path.resolve(root, "../research-notes/data/1-7-1/q_names_171.json");
const qNames: Record<string, string> = JSON.parse(fs.readFileSync(re, "utf8"));
const schema = JSON.parse(fs.readFileSync(path.join(root, "packages/protocol/schema/1-7-1.json"), "utf8"));

const byName = new Map<string, string[]>();
for (const [q, name] of Object.entries(qNames)) byName.set(name, [...(byName.get(name) ?? []), q]);

const players = schema.schema.find((e: any) => e.op === 244);
const wanted = new Set<string>();
const collect = (entries: any[]) => { for (const e of entries) { for (const seg of e.path.split(".")) wanted.add(seg.replace(/\[\]$/, "")); if (e.entries) collect(e.entries); } };
collect(players.entries);

const names: Record<string, string> = {};
const skipped: string[] = [];
for (const n of [...wanted].sort()) {
  const q = byName.get(n);
  if (q?.length === 1) names[n] = q[0];
  else skipped.push(`${n}${q ? ` (${q.length} names)` : ""}`);
}
const out = path.join(root, "packages/physics/names/1-7-1.json");
fs.writeFileSync(out, JSON.stringify({ build: "1-7-1", source: "research-notes/data/1-7-1/q_names_171.json", names }, null, 1) + "\n");
console.log(`${Object.keys(names).length} names -> ${path.relative(root, out)}; not mapped: ${skipped.join(", ")}`);
