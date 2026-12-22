// Live check: ev.io's own client plays a harness custom lobby with bots, while our client (the
// overlay: socket tap -> live net worker -> render worker) draws the same game in the same page
// from ev.io's camera. Uses the built client in dist/viewer (`npm run viewer:build`). The overlay loads
// its workers from https://ev.io/__evio_client/, which this harness answers from dist/viewer inside the
// browser: nothing goes to ev.io, and ev.io's page never connects to this machine (no permission prompt).
//
//   EVIO_BROWSER=".../opera.exe" node tools/live-check.ts
//   EVIO_MAP (Winter-Evasion)  EVIO_BOTS (8)  EVIO_SAMPLES (8)  EVIO_SHADER  EVIO_KILL
//
// For each sample the packets are held back from both clients for a moment (the same state on both
// sides), then four screenshots: ev.io with and without its players, ours with and without. The
// players' pixels on each side are what changes when they are hidden; their overlap (IoU) and centre
// offsets say whether we draw the same players at the same places with the same size and pose.
// Animation phase is not synchronised, so limbs differ a little even when everything is right.
import fs from "node:fs";
import path from "node:path";
import { changed, compare, load, matchedOverlap, overlap, writeMasks } from "./image-diff.ts";
import { aimAt, CAMERA_PATCH, colorShaderPatch, HARMLESS_BOTS, launchWithExtension, makeHarnessExtension, openCustomLobby, root, turnTo } from "./harness.ts";

const map = process.env.EVIO_MAP || "Winter-Evasion";
const bots = Number(process.env.EVIO_BOTS || 8);
const samples = Number(process.env.EVIO_SAMPLES || 8);
const dist = path.join(root, "dist/viewer");
const built = (f: string) => fs.readFileSync(path.join(dist, f), "utf8");
const outDir = path.join(root, "work/shots");
fs.mkdirSync(outDir, { recursive: true });
const codeBase = "https://ev.io/__evio_client/";
// top page only: init scripts also run in ev.io's iframes (ads), which must not start a client each
const initScript = `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify({ codeBase, mirrorCamera: true, mode: "off" })};\n${built("overlay.js")}\n}`;

// EVIO_SHADER=<allColorShaders value>: every player wears that colour shader
const ext = makeHarnessExtension("harness-ext-live", [CAMERA_PATCH], [HARMLESS_BOTS, ...(process.env.EVIO_SHADER ? [colorShaderPatch(process.env.EVIO_SHADER)] : [])]);
const { ctx, profile } = await launchWithExtension(ext, false);
await ctx.route(codeBase + "*", (route) => {
  const name = new URL(route.request().url()).pathname.split("/").pop()!;
  if (!/^(live|render|hud)-worker\.js$/.test(name)) return route.fulfill({ status: 404 });
  return route.fulfill({ status: 200, contentType: "text/javascript", body: built(name) });
});
const skip = (x: number, y: number) => x > 620 && y > 400; // ev.io's gun
try {
  const { page, worker } = await openCustomLobby(ctx, "evio-client-live", map, initScript);
  page.on("console", (m) => { if (/evio-client|error/i.test(m.text())) console.error("[page]", m.text().slice(0, 300)); });
  await page.locator("#canvas").click();
  await page.waitForFunction(() => !!(globalThis as any).__evioCam && !!(globalThis as any).__EVIO_EXT_GAME_SOCKET__, null, { timeout: 60000 });
  // in the game, not its menu (the menu has a blurred, turning camera): pointer lock taken
  for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.pointerLockElement)); i++) {
    await page.waitForTimeout(1000);
    await page.bringToFront();
    await page.mouse.click(640, 360);
  }
  if (!(await page.evaluate(() => !!document.pointerLockElement))) throw new Error("ev.io did not enter the game (no pointer lock)");
  // harmless bots: no deaths, so ev.io's camera stays the player's own and nobody turns into a ragdoll
  await worker.evaluate(`sim.gameServer.settings.set("botDamageMult", 0, "evio-client-live"); for (let i = 0; i < ${bots}; i++) sim.gameServer.spawnBot({});`);
  await page.waitForFunction((want) => {
    const s = (globalThis as any).__evioClient?.stats;
    return s?.render?.status === "map ready" && s.render.players >= want && s.live?.packets > 40;
  }, Math.min(2, bots + 1), { timeout: 120000 }).catch(async (e) => {
    const g = await page.evaluate(() => { const g = globalThis as any; return { stats: g.__evioClient?.stats, error: g.__evioClientError, started: !!g.__EVIO_CLIENT__ }; });
    console.error("our client did not get ready:", JSON.stringify(g));
    throw e;
  });
  // only the two canvases: hide ev.io's DOM HUD and menus, and our label
  await page.addStyleTag({ content: "*{visibility:hidden!important} #canvas,#evio-client-canvas{visibility:visible!important}" });
  // hold packets back from both clients (they share the socket's message events)
  await page.evaluate(() => {
    const g = globalThis as any, sock = g.__EVIO_EXT_GAME_SOCKET__, dispatch = sock._dispatch;
    sock._dispatch = function (type: string, evt: unknown) { if (type === "message" && g.__holdPackets) return; return dispatch.call(this, type, evt); };
  });
  // ev.io's players off and on, taken out of the camera's layers (ev.io sets "visible" itself every frame).
  const evioPlayers = (visible: boolean, particles = false) => page.evaluate(([v, particles]) => {
    // the scenes ev.io's game renderer holds (found by type, not by ev.io's field names)
    const g = (globalThis as any).__evioGame, scenes = new Set<any>(), seen = new Set<any>();
    const look = (o: any, depth: number) => {
      if (!o || typeof o !== "object" || seen.has(o) || depth > 2) return;
      seen.add(o);
      if (o.isScene) { scenes.add(o); return; }
      for (const k of Object.keys(o)) look(o[k], depth + 1);
    };
    look(g?._renderer, 0);
    let n = 0;
    if (particles) {
      // particles drawn as points: not drawn by us yet, and they move between shots. (Snow is sprites,
      // like the map's light glows: those stay, and matchedOverlap below sets snowflakes aside.)
      for (const sc of scenes) sc.traverse((o: any) => { if (o.isPoints) { o.layers.mask = v ? 1 : 0; n++; } });
      return n;
    }
    // a player is its skinned body and whatever hangs from its bones (the gun in hand). Weapon pickups
    // and other pooled objects have no bones and stay.
    // bones: the skinned meshes' skeleton nodes (ev.io's are not all THREE.Bone). ev.io sets the gun's
    // parent to the hand directly, so the parent chain (not the children lists) is what links them.
    const bones = new Set<any>();
    for (const sc of scenes) sc.traverse((o: any) => { if (o.isSkinnedMesh) for (const b of o.skeleton?.bones ?? []) bones.add(b); });
    const underBone = (o: any) => { for (let q = o.parent; q; q = q.parent) if (q.isBone || bones.has(q)) return true; return false; };
    // and its effects (jump smoke, jump jets, wall-jump circles): sprites and planes by their image
    const effect = (o: any) => /\/img\/(smoke|feet_propulsor|fullCircleThick)\.png/.test(o.material?.map?.image?.src ?? o.material?.map?.source?.data?.src ?? "");
    for (const sc of scenes) sc.traverse((o: any) => {
      if (!((o.isMesh || o.isSprite) && effect(o)) && (!o.isMesh || o.isSprite || !(o.isSkinnedMesh || underBone(o)))) return;
      if (!v) { o.userData.__layers ??= o.layers.mask; o.layers.mask = 0; n++; }
      else if (o.userData.__layers !== undefined) { o.layers.mask = o.userData.__layers; delete o.userData.__layers; }
    });
    return n;
  }, [visible, particles] as const);

  // ev.io's name tags and health bars: sprites drawing a canvas of class "canvas_healthbar". They are
  // left out of the player shots (on both sides) and compared on their own.
  const evioTags = (visible: boolean) => page.evaluate((v) => {
    const g = (globalThis as any).__evioGame, scenes = new Set<any>(), seen = new Set<any>();
    const look = (o: any, depth: number) => {
      if (!o || typeof o !== "object" || seen.has(o) || depth > 2) return;
      seen.add(o);
      if (o.isScene) { scenes.add(o); return; }
      for (const k of Object.keys(o)) look(o[k], depth + 1);
    };
    look(g?._renderer, 0);
    let n = 0;
    for (const sc of scenes) sc.traverse((o: any) => {
      if (!o.isSprite || o.material?.map?.image?.className !== "canvas_healthbar") return;
      if (!v) { o.userData.__tagLayers ??= o.layers.mask; o.layers.mask = 0; n++; }
      else if (o.userData.__tagLayers !== undefined) { o.layers.mask = o.userData.__tagLayers; delete o.userData.__tagLayers; n++; }
    });
    return n;
  }, visible);
  const results = [];
  for (let n = 0; n < samples; n++) {
    await page.waitForTimeout(1500);
    // face the nearest living bot
    const target = await page.evaluate(async (face) => {
      const g = globalThis as any, list = await g.__evioClient.players(), c = g.__evioCam.getWorldPosition(new g.__evioCam.position.constructor());
      const d = (p: any) => Math.hypot(p.x - c.x, p.z - c.z);
      if (face === "pickup") {
        // EVIO_FACE=pickup: the nearest pickup we draw (checks pickups instead of players)
        const spots = ((await g.__evioClient.probe()).pickups as number[][]).map(([x, y, z]) => ({ x, y, z })).filter((p) => d(p) > 2).sort((a, b) => d(a) - d(b));
        const p = spots[0];
        return p ? { yaw: Math.atan2(-(p.x - c.x), -(p.z - c.z)), name: "pickup", distance: d(p) } : null;
      }
      const bot = list.filter((p: any) => !p.local && p.health > 0 && d(p) > 3).sort((a: any, b: any) => d(a) - d(b))[0];
      return bot ? { yaw: Math.atan2(-(bot.x - c.x), -(bot.z - c.z)), name: bot.name, distance: d(bot) } : null;
    }, process.env.EVIO_FACE ?? "bot");
    if (target) await turnTo(page, target.yaw);
    // EVIO_KILL=1: shoot the target until it dies (our own lobby; the bots cannot hurt us), so the
    // shots show its ragdoll on both sides
    let killed: boolean | undefined, ragdolls: unknown, diedAt: number[] | undefined, evioFps: number | undefined;
    if (process.env.EVIO_KILL && target && target.name !== "pickup") {
      killed = false;
      const until = Date.now() + 9000;
      let at: any = null;
      while (Date.now() < until) {
        const t: any = await page.evaluate(async (name) => ((await (globalThis as any).__evioClient.players()) as any[]).find((p) => p.name === name), target.name);
        if (!t) break;
        if (t.health <= 0) { killed = true; break; }
        at = t;
        await aimAt(page, t.x, t.y + 1.3 * (t.scale ?? 1), t.z);
        await page.mouse.down();
        await page.waitForTimeout(120);
      }
      await page.mouse.up();
      if (killed && at) diedAt = [at.x, at.y, at.z].map((v: number) => +v.toFixed(2));
      evioFps = await page.evaluate(() => new Promise<number>((res) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 500) requestAnimationFrame(f); else res(Math.round(n / ((performance.now() - t0) / 1000))); }; requestAnimationFrame(f); }));
      // look at where it fell
      if (killed && at) for (let i = 0; i < 3; i++) { await aimAt(page, at.x, at.y + 0.3, at.z); await page.waitForTimeout(120); }
      await page.waitForTimeout(killed ? 700 : 100);
      // ragdolls on each side: ev.io (and our port) move the root bone "Bip001" into the scene
      ragdolls = await page.evaluate(async () => {
        const g = globalThis as any, r = g.__evioGame?._renderer, scenes = new Set<any>(), seen = new Set<any>();
        const look = (o: any, depth: number) => { if (!o || typeof o !== "object" || seen.has(o) || depth > 2) return; seen.add(o); if (o.isScene) { scenes.add(o); return; } for (const k of Object.keys(o)) look(o[k], depth + 1); };
        look(r, 0);
        const evio: number[][] = [];
        for (const sc of scenes) for (const c of sc.children) if (c.name === "Bip001") evio.push([c.position.x, c.position.y, c.position.z].map((v: number) => +v.toFixed(2)));
        const ours = (await g.__evioClient.probe()).ragdolls ?? [];
        return { evio, ours: ours.map((p: number[]) => p.map((v) => +v.toFixed(2))) };
      });
    }
    await page.evaluate(() => ((globalThis as any).__holdPackets = true));
    const particles = await evioPlayers(false, true);
    // ev.io's lights at this moment (diagnostic): type, intensity, distance; summed per kind
    const evioLights = process.env.EVIO_LIGHTS ? await page.evaluate(() => {
      const g = (globalThis as any).__evioGame, out: Record<string, number[]> = {}, seen = new Set<any>();
      const look = (o: any, depth: number) => {
        if (!o || typeof o !== "object" || seen.has(o) || depth > 2) return;
        seen.add(o);
        if (o.isScene) { o.traverse((l: any) => { if (l.isLight && l.visible) (out[l.type] ??= []).push(+l.intensity.toFixed(2), +(l.distance ?? 0).toFixed(2)); }); return; }
        for (const k of Object.keys(o)) look(o[k], depth + 1);
      };
      look(g?._renderer, 0);
      return out;
    }) : undefined;
    await page.waitForTimeout(1200); // both clients settle on the last state (and ev.io's hit shake fades)
    // diagnostic (EVIO_DIAG): the target as ev.io draws it, ev.io's own state for it, and ours
    const diag = process.env.EVIO_DIAG && target ? await page.evaluate(async (name) => {
      const g = globalThis as any, seen = new Set<any>();
      let pool: any = null, view: any = null;
      const look = (o: any, depth: number) => {
        if (!o || typeof o !== "object" || seen.has(o) || depth > 4 || (pool && view)) return;
        seen.add(o);
        if (!pool && o._modelsById && Object.values(o._modelsById).some((m: any) => m?.instance?.isObject3D && m.skinUrl)) pool = o;
        if (!view && o.curServerView?.fullGameState?.players) view = o;
        for (const k of Object.keys(o)) { try { look(o[k], depth + 1); } catch { /* getters */ } }
      };
      look(g.__evioGame, 0);
      const ours = (await g.__evioClient.players()).find((p: any) => p.name === name);
      const probe: any = await g.__evioClient.probe();
      const id = ours?.id, ep = view?.curServerView?.fullGameState?.players?.[id], pp = view?.prevServerView?.fullGameState?.players?.[id];
      const m = pool?._modelsById?.[id]?.instance;
      const r = (v: any) => (v ? [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)] : null);
      return {
        evioModel: r(m?.position), evioState: ep && { pos: r(ep.position), grounded: ep.grounded, crouching: ep.crouching, tsj: ep.ticksSinceLastJump, prevPos: r(pp?.position), lerpTime: view.lerpTime, tick: view.curServerView.fullGameState.serverTick },
        drawn: probe.players[ours?.id]?.pos, clock: probe.clock,
        ours: ours && { pos: [ours.x, ours.y, ours.z].map((v: number) => +v.toFixed(3)), grounded: ours.grounded, crouching: ours.crouching, tsj: ours.ticksSinceLastJump, tick: ours.tick },
        found: { pool: !!pool, view: !!view },
        camera: (() => { const c = g.__evioCam; const p = c.getWorldPosition(new c.position.constructor()); return [p.x, p.y, p.z].map((v: number) => +v.toFixed(2)).concat(+c.rotation.y.toFixed(3)); })(),
      };
    }, target.name) : undefined;
    const shot = (name: string) => page.screenshot({ path: path.join(outDir, `live-${n}-${name}.png`) });
    const evioTagCount = await evioTags(false);
    await page.evaluate(() => (globalThis as any).__evioClient.camera({ tags: false }));
    await page.waitForTimeout(120);
    await shot("evio");
    const hidden = await evioPlayers(false); await page.waitForTimeout(120); await shot("evio-empty"); await evioPlayers(true);
    await page.evaluate(() => (globalThis as any).__evioClient.setMode("full"));
    await page.waitForTimeout(250); await shot("ours");
    await page.evaluate(() => (globalThis as any).__evioClient.camera({ players: false }));
    await page.waitForTimeout(250); await shot("ours-empty");
    // tags alone: players hidden, tags shown (ev.io's, then ours)
    await page.evaluate(() => (globalThis as any).__evioClient.setMode("off"));
    await evioPlayers(false); await evioTags(true); await page.waitForTimeout(120); await shot("evio-tags");
    await page.evaluate(() => { const c = (globalThis as any).__evioClient; c.setMode("full"); c.camera({ players: false, tags: true }); });
    await page.waitForTimeout(250); await shot("ours-tags");
    await page.evaluate(() => { const c = (globalThis as any).__evioClient; c.camera({ players: true }); c.setMode("off"); });
    await evioPlayers(true); await evioPlayers(true, true);
    await page.evaluate(() => ((globalThis as any).__holdPackets = false));

    const img = (name: string) => load(path.join(outDir, `live-${n}-${name}.png`));
    const a = img("evio"), b = img("ours");
    const ma = changed(a, img("evio-empty"), skip), mb = changed(b, img("ours-empty"), skip);
    writeMasks(path.join(outDir, `live-${n}-players.png`), ma, mb, a.width, a.height);
    const ta = changed(img("evio-tags"), img("evio-empty"), skip), tb = changed(img("ours-tags"), img("ours-empty"), skip);
    writeMasks(path.join(outDir, `live-${n}-tags.png`), ta, tb, a.width, a.height);
    results.push({ sample: n, target, killed, ragdolls, diedAt, evioFps, evioTags: evioTagCount, tags: matchedOverlap(ta, tb, a.width), evioMeshesHidden: hidden, evioParticlesHidden: particles, evioLights, diag, players: overlap(ma, mb, a.width), matched: matchedOverlap(ma, mb, a.width), scene: compare(img("evio-empty"), img("ours-empty"), skip).meanAbsDiff });
  }
  if (process.env.EVIO_PICKUP_SHOTS) {
    // ours only: the camera 4 m from the nearest pickups we draw, looking at them (ev.io's camera is
    // the player's and cannot be placed). Images: work/shots/pickup-<n>.png
    await page.evaluate(() => { const g = globalThis as any; g.__evioNoMirror = true; g.__evioClient.setMode("full"); });
    const probe: any = await page.evaluate(async () => (globalThis as any).__evioClient.probe());
    console.error("pickup glow:", JSON.stringify(probe.glow));
    const spots: number[][] = probe.pickups;
    for (let i = 0; i < Math.min(3, spots.length); i++) {
      const [x, y, z] = spots[i], eye = [x + 2.5, y + 1.4, z + 2.5];
      const dx = x - eye[0], dy = y + 0.3 - eye[1], dz = z - eye[2];
      const yaw = Math.atan2(-dx, -dz), pitch = Math.atan2(dy, Math.hypot(dx, dz));
      const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2), cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
      await page.evaluate((pose) => (globalThis as any).__evioClient.camera({ pose }), { position: eye, quaternion: [cy * sp, sy * cp, -sy * sp, cy * cp], fov: 70 });
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(outDir, `pickup-${i}.png`) });
    }
    await page.evaluate(() => { const g = globalThis as any; g.__evioNoMirror = false; g.__evioClient.setMode("off"); });
  }
  const stats = await page.evaluate(() => (globalThis as any).__evioClient.stats);
  // samples with a player in view on both sides (a few hundred pixels at least)
  const seen = results.filter((r) => r.matched.pixelsA > 300 && r.matched.pixelsB > 300).map((r) => r.matched.iou).sort((x, y) => x - y);
  const summary = {
    samplesWithPlayers: seen.length, of: results.length, medianIoU: seen.length ? seen[seen.length >> 1] : null, minIoU: seen[0] ?? null,
    // pixels on one side with nothing on the other: snow on ev.io's side, or a player one side does not draw
    unmatchedA: results.reduce((t, r) => t + r.matched.unmatchedA, 0), unmatchedB: results.reduce((t, r) => t + r.matched.unmatchedB, 0),
    tagsIoU: (() => { const t = results.filter((r) => r.tags.pixelsA > 100 && r.tags.pixelsB > 100).map((r) => r.tags.iou).sort((x, y) => x - y); return t.length ? { samples: t.length, median: t[t.length >> 1], min: t[0] } : null; })(),
  };
  console.log(JSON.stringify({ map, bots, summary, results, live: stats.live, render: { ...stats.render, mapStats: undefined } }, null, 1));
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
