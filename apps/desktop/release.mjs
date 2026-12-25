// A new version for the players:   npm run release -- 1.0.1 ["what is new"]        (--dry-run: all but the upload)
// Both projects must be committed, and this one pushed (the release is tagged on it). Builds, checks the built app, then puts it on GitHub ("publish" in package.json): first
// as a draft with all its files, then public in one step, so that no installed app ever sees half an update.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const here = import.meta.dirname, top = path.resolve(here, "../.."), enhancer = path.resolve(process.env.EVIO_UI_ENHANCER || path.join(top, "../research-notes/EV.IO UI Enhancer"));
const args = process.argv.slice(2), dry = args.includes("--dry-run"), [version, notes = "Fixes and improvements."] = args.filter((a) => a !== "--dry-run");
const run = (cmd, a, cwd = top) => execFileSync(cmd, a, { cwd, stdio: "inherit" }), read = (cmd, a, cwd = top) => execFileSync(cmd, a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const stop = (why) => { console.error(`Not released: ${why}`); process.exit(1); };
const file = path.join(here, "package.json"), text = fs.readFileSync(file, "utf8"), pkg = JSON.parse(text), { owner, repo } = pkg.build.publish[0], target = `${owner}/${repo}`;
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) stop(`give the new version, for example: npm run release -- 1.0.1   (now ${pkg.version})`);
if (!dry) {
  for (const d of [top, enhancer]) if (read("git", ["status", "--porcelain", "--untracked-files=no"], d)) stop(`${d} has changes that are not committed`);
  if (read("git", ["rev-parse", "HEAD"]) !== read("git", ["ls-remote", "origin", "refs/heads/main"]).split(/\s/)[0]) stop("the last commit is not pushed to origin main");
  let latest = ""; // (no release yet: gh says so with an error; so does a missing repository, told apart first)
  try { read("gh", ["repo", "view", target]); } catch { stop(`github.com/${target} is not there, or gh is not logged in`); }
  try { latest = read("gh", ["release", "view", "-R", target, "--json", "tagName", "-q", ".tagName"]).replace(/^v/, ""); } catch { /* the first one */ }
  if (latest && !newer(version, latest)) stop(`${version} is not newer than the published ${latest}: no installed app would take it`);
}
if (version !== pkg.version) {
  fs.writeFileSync(file, text.replace(`"version": "${pkg.version}"`, `"version": "${version}"`));
  if (!dry) { console.log(`apps/desktop/package.json is now ${version}: commit and push it, then run this again.`); process.exit(0); }
}
run("node", ["build.mjs"], here);
run("node", ["node_modules/electron-builder/cli.js", "--win", "--x64", "--publish", "never"], here);
run("node", ["tools/desktop-packaged-check.ts"]);
const exe = `EV.IO-Client-Setup-${version}.exe`, files = [exe, `${exe}.blockmap`, "latest.yml"].map((f) => path.join(here, "dist", f));
for (const f of files) if (!fs.existsSync(f)) stop(`${f} was not built`);
if (!fs.readFileSync(files[2], "utf8").includes(`version: ${version}`)) stop("latest.yml is of another version");
if (dry) { console.log(`Ready, not uploaded (--dry-run): ${target} v${version}\n${files.join("\n")}`); process.exit(0); }
run("gh", ["release", "create", `v${version}`, ...files, "-R", target, "--draft", "--title", `EV.IO Client ${version.replace(/\.0$/, "")}`, "--notes", notes]);
run("gh", ["release", "edit", `v${version}`, "-R", target, "--draft=false", "--latest"]);
console.log(`Released ${version}: github.com/${target}/releases/latest`);
