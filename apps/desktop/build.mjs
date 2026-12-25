// The UI Enhancer's release package (its own tools/package.mjs, with its checks), unpacked into build/extension.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const here = import.meta.dirname, enhancer = path.resolve(process.env.EVIO_UI_ENHANCER || path.join(here, "../../../research-notes/EV.IO UI Enhancer"));
execFileSync(process.execPath, ["tools/package.mjs"], { cwd: enhancer, stdio: "inherit" });
const { version } = JSON.parse(fs.readFileSync(path.join(enhancer, "manifest.json"), "utf8"));
const out = path.join(here, "build/extension");
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
// (Windows' own tar reads zip files; Git's does not)
execFileSync(path.join(process.env.SystemRoot, "System32/tar.exe"), ["-xf", path.join(enhancer, `dist/ev-io-ui-enhancer-${version}.zip`), "-C", out]);
fs.copyFileSync(path.join(enhancer, "icons/icon.png"), path.join(here, "build/icon.png"));
console.log(`build/extension: UI Enhancer ${version}, ${fs.readdirSync(out, { recursive: true }).length} entries`);
