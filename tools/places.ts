// Where the things outside this repository are: environment variables first, then places.local.json (this computer's own,
// ignored by git: {"enhancer": "...", "bundle": "...", "names": "..."}, absolute or from this repository), then the defaults.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, ".."), file = path.join(root, "places.local.json");
const local: Record<string, string | undefined> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
const place = (env: string, key: string, normal: string) => path.resolve(root, process.env[env] || local[key] || normal);

/** the EV.IO UI Enhancer */
export const enhancer = place("EVIO_UI_ENHANCER", "enhancer", "../EV.IO-UI-Enhancer");
/** a copy of ev.io's 1-7-1 client bundle, only read by the tools */
export const bundle = place("EVIO_BUNDLE", "bundle", "work/bundle.js");
/** ev.io's obfuscated field names -> readable ones (extract-physics-names.ts) */
export const fieldNames = place("EVIO_FIELD_NAMES", "names", "work/q_names_171.json");
