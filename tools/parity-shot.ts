// Look check: the same map, from the same camera, drawn by ev.io's own client and by ours.
//
//   EVIO_BROWSER=".../opera.exe" node tools/parity-shot.ts        (needs node tools/viewer.ts running)
//   EVIO_MAP (Winter-Evasion)  EVIO_TURNS (4: views turned by 90° at the spawn)
//
// ev.io side: the harness lobby with no bots, ev.io's HUD hidden, ev.io's camera exposed by one
// harness-only bundle patch. Each view turns ev.io's camera by 90° with real mouse movement (pointer
// lock), and ev.io's camera pose is read back after ev.io renders. Our side: the viewer with players hidden
// and the camera set to that exact pose. Images go to work/shots/parity-<n>-{evio,ours}.png.
import fs from "node:fs";
import { compare, load } from "./image-diff.ts";
import path from "node:path";
import { enhancer, launchWithExtension, makeHarnessExtension, openCustomLobby, root } from "./harness.ts";

const map = process.env.EVIO_MAP || "Winter-Evasion";
const turns = Number(process.env.EVIO_TURNS || 4);
let mouseX = 640;
const outDir = path.join(root, "work/shots");
fs.mkdirSync(outDir, { recursive: true });

const ext = makeHarnessExtension("harness-ext-parity", [{
  name: "EV.IO-Client harness: expose the game camera",
  from: "this._camera=i,this._audioPlayer=new Mb.AudioPlayer(i,this._clientId)",
  to: "this._camera=i,globalThis.__evioCam=i,globalThis.__evioGame=this,this._audioPlayer=new Mb.AudioPlayer(i,this._clientId)",
}]);
const { ctx, profile } = await launchWithExtension(ext, false);
const poses: any[] = [];
try {
  const { page } = await openCustomLobby(ctx, "evio-client-parity", map);
  await page.locator("#canvas").click();
  await page.waitForFunction(() => !!(globalThis as any).__evioCam, null, { timeout: 60000 });
  await page.waitForTimeout(4000);
  // only ev.io's canvas: hide its DOM HUD and menus
  await page.addStyleTag({ content: "*{visibility:hidden!important} #canvas{visibility:visible!important}" });
  const startYaw = await yawOf(page);
  for (let n = 0; n < turns; n++) {
    if (n > 0) await turnTo(page, startYaw + (n * Math.PI) / 2);
    await page.waitForTimeout(700);
    const pose = await page.evaluate(() => {
      const c = (globalThis as any).__evioCam;
      c.updateMatrixWorld(true);
      const p = c.getWorldPosition(new c.position.constructor()), q = c.getWorldQuaternion(new c.quaternion.constructor());
      return { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w], fov: c.fov, near: c.near, far: c.far, aspect: c.aspect };
    });
    poses.push(pose);
    await page.locator("#canvas").screenshot({ path: path.join(outDir, `parity-${n}-evio.png`) });
  }
  // ours
  const viewer = await ctx.newPage();
  await viewer.goto("http://127.0.0.1:5178/?map=" + encodeURIComponent(mapPath(map)));
  await viewer.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 120000 });
  await viewer.addStyleTag({ content: "#stats{display:none}" });
  await viewer.evaluate(() => (globalThis as any).__viewer.camera({ players: false }));
  for (let n = 0; n < poses.length; n++) {
    await viewer.evaluate((pose) => (globalThis as any).__viewer.camera({ pose }), { position: poses[n].position, quaternion: poses[n].quaternion, fov: poses[n].fov });
    await viewer.waitForTimeout(600);
    await viewer.screenshot({ path: path.join(outDir, `parity-${n}-ours.png`) });
  }
  // difference per view; ev.io's gun (bottom right) is not part of the map
  const views = poses.map((_, n) => compare(load(path.join(outDir, `parity-${n}-evio.png`)), load(path.join(outDir, `parity-${n}-ours.png`)), (x, y) => x > 620 && y > 400));
  console.log(JSON.stringify({ map, views, poses, ours: await viewer.evaluate(() => (globalThis as any).__viewerStats) }, null, 1));
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

/** The map's .evmap path, from the UI Enhancer's copy of ev.io's map list. */
function mapPath(title: string): string {
  const list = JSON.parse(fs.readFileSync(path.join(enhancer, "sim/maps.json"), "utf8"));
  const entry = list.data.find((d: any) => d.attributes.title === title);
  // JSON:API: the map entry links to file entries in "included"; the .evmap is one of them
  const ids = new Set(Object.values(entry?.relationships ?? {}).flatMap((r: any) => [r?.data].flat()).filter((d: any) => d?.type === "file--file").map((d: any) => d.id));
  const file = (list.included ?? []).find((i: any) => ids.has(i.id) && /\.evmap$/.test(i.attributes?.uri?.url ?? ""));
  if (!file) throw new Error("map not found in the map list: " + title);
  return file.attributes.uri.url;
}

async function yawOf(page: import("playwright").Page): Promise<number> {
  return page.evaluate(() => {
    const c = (globalThis as any).__evioCam;
    const q = c.getWorldQuaternion(new c.quaternion.constructor());
    // yaw of the camera's forward (-Z) in the XZ plane, as three's YXZ euler
    const fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    return Math.atan2(-fx, -fz);
  });
}
/** Turns ev.io's view with mouse moves, measuring the pixels-per-radian as it goes. */
async function turnTo(page: import("playwright").Page, target: number) {
  let pxPerRad = 400;
  for (let i = 0; i < 25; i++) {
    const yaw = await yawOf(page);
    let d = target - yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    if (Math.abs(d) < 0.01) return;
    const dx = Math.max(-300, Math.min(300, -d * pxPerRad));
    // pointer lock: only relative movement counts, so the cursor position just keeps going
    mouseX += dx;
    await page.mouse.move(mouseX, 360, { steps: 4 });
    await page.waitForTimeout(150);
    const moved = Math.atan2(Math.sin((await yawOf(page)) - yaw), Math.cos((await yawOf(page)) - yaw));
    if (Math.abs(moved) > 0.005 && Math.abs(dx) > 2) pxPerRad = Math.min(5000, Math.max(20, Math.abs(dx / moved)));
  }
  console.error("turn did not converge to", target);
}
