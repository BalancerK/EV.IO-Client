// Net worker for live games: decodes the game socket's packets (copied by socket-tap.ts in the
// page) with our own msgpack decoding and state decoder, and sends snapshots to the render worker.
// During a takeover (M3) it also plays: see takeover.ts.
//
// A network server's connection runs in this worker itself (worker-socket.ts), so the page being busy delays
// neither its packets nor ours; custom lobbies in the browser come through the page ("tap", "out").
//
// Messages in:  { type: "socket", ask }              ev.io's helper wants its socket opened, closed, or something sent
//               { type: "start", port }            port to the render worker
//               { type: "tap", event }              a TapEvent (binary data transferred)
//               { type: "debug", bodies: boolean }  also post every decoded body to the page
//               { type: "physics", sources }        the movement code's source files (takeover)
//               { type: "takeover", on }            start / stop playing instead of ev.io
//               { type: "input", sample }           one drawn frame's input (InputSample)
//               { type: "hud", port }               port to the HUD worker (HudPortIn)
// Messages out: { type: "socket", tell }           what its socket heard
//               { type: "out", packet }            an input packet to send on the page's game socket
//               { type: "takeover", started, stats }
//               { type: "sounds", list }            sounds to play now (SoundPlay[], step 3.6)
import { readStatePacket } from "./guards.ts";
import schema from "../../protocol/schema/1-7-1.json" with { type: "json" };
import { emptyStateView, StateDecoder, type Schema, type StateView } from "../../protocol/src/decode.ts";
import { SnapshotPacker, type WorldMessage } from "../../world/src/snapshot.ts";
import { CMS_BASE, parseSkinSounds, parseWeaponList, weaponIcons, weaponListOf } from "../../world/src/weapons.ts";
import { packProjectiles, projectileLooks } from "../../world/src/projectiles.ts";
import { hudState } from "../../hud/src/state.ts";
import { setPhrases } from "../../hud/src/texts.ts";
import type { HudPortIn } from "../../hud/src/worker.ts";
import type { TapEvent } from "./socket-tap.ts";
import { WorkerSockets, type SocketAsk } from "./worker-socket.ts";
import type { InputSample } from "./input.ts";
import names from "../../physics/names/1-7-1.json" with { type: "json" };
import { Takeover } from "./takeover.ts";

const takeover = new Takeover(names.names);

const decoder = new StateDecoder(schema as unknown as Schema);
let port: MessagePort | null = null;
let state: StateView = emptyStateView();
let lastMatchState: unknown, lastJoinState: unknown;
let packer = new SnapshotPacker();
let mapUrl = "";
let sinceOpen = 0;
const openLog: string[] = [];
let arrivedAt = 0;
const arrival = { gapMax: 0, gaps100: 0 };
let localId: string | null = null;
let postBodies = false;
const stats = { connections: 0, packets: 0, scansStopped: 0, notState: 0, decodeErrors: 0, projectilesMax: 0, lastFault: "" };
const pending: WorldMessage[] = [];

// the HUD: its state sent when it changes; the weapon list once (and on reconnects)
let hudPort: MessagePort | null = null, hudKey = "", hudWeapons: { id: number; icon: string; thumb?: string }[] = [];
const hudSend = (m: HudPortIn) => hudPort?.postMessage(m);
function updateHud() {
  if (!hudPort) return;
  const s = hudState(state.fullGameState, localId, hudWeapons.map((x) => x.id), takeover.hud(), takeover.bombSites);
  const key = JSON.stringify(s);
  if (key !== hudKey) { hudKey = key; hudSend({ type: "state", s }); }
}

const send = (m: WorldMessage, transfer: Transferable[] = []) => { if (port) port.postMessage(m, transfer); else pending.push(m); };
const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

// ev.io's per-user info ("additional user info"): "~3`[{user, field, value}...]" replaces all of it,
// "~2`{user, field, value}" sets one field. We keep the skins: fields "skinUrl" and "...SkinUrl", and
// the colour shaders ("allColorShaders").
let profiles: Record<string, Record<string, string>> = {};
// the weapon skins' own sounds: ev.io's all-skins list (it loads it too, when a game loads), once
let skinSoundsAsked = false;
function loadSkinSounds() {
  if (skinSoundsAsked) return;
  skinSoundsAsked = true;
  fetch(CMS_BASE + "/all-skins").then((r) => (r.ok ? r.json() : null)).then((list) => { takeover.skinSounds = parseSkinSounds(list); }).catch(() => { skinSoundsAsked = false; });
}
function onUserInfo(code: string, json: string) {
  let data: unknown;
  try { data = JSON.parse(json); } catch { return; }
  const entries = (code === "3" ? data : [data]) as { user?: unknown; field?: unknown; value?: unknown }[];
  if (!Array.isArray(entries)) return;
  const next: Record<string, Record<string, string>> = code === "3" ? {} : structuredClone(profiles);
  for (const e of entries) {
    if (!e || e.user == null || typeof e.field !== "string" || typeof e.value !== "string" || !(/(^s|S)kinUrl$/.test(e.field) || e.field === "allColorShaders")) continue;
    (next[String(e.user)] ??= {})[e.field] = e.value;
  }
  if (JSON.stringify(next) !== JSON.stringify(profiles)) { profiles = next; takeover.profiles = profiles; send({ type: "profiles", profiles }); }
}

// Replies to ev.io's own event requests ("`" + JSON): the weapon list comes in the replies to "2"
// and "18". Recognised by content; other replies are ignored.
function onEventReply(json: string) {
  if (json.length < 64) return; // pings and acknowledgements
  let reply: unknown;
  try { reply = JSON.parse(json); } catch { return; }
  const list = weaponListOf(reply);
  if (list) { send({ type: "weapons", weapons: parseWeaponList(list), projectiles: projectileLooks(list) }); takeover.setWeapons(list); hudWeapons = weaponIcons(list); hudSend({ type: "weapons", list: hudWeapons }); }
}

function reset() {
  state = emptyStateView(); lastMatchState = undefined;
  packer = new SnapshotPacker();
  mapUrl = "";
  send({ type: "roster", roster: [] });
}

let behind: number | null = null;
// the server's "start over" (ev.io's SERVER_SOFT_DISCONNECT, when a client runs too slowly): ev.io drops what
// came before its answer (!3) and decodes on from the empty state. Without this we kept the old one's values
let startingOver = false;
function onTap(e: TapEvent) {
  if (e.kind === "restart") { startingOver = false; state = emptyStateView(); sinceOpen = 0; if (takeover.active) takeover.serverRestarted(); return; }
  if (e.kind === "open") { startingOver = false; stats.connections++; reset(); takeover.official = e.official; sinceOpen = 0; openLog.length = 0; return; }
  if (e.kind === "close") { if (takeover.active) { takeover.stop(); post({ type: "takeover", started: false, stats: takeover.stats }); } return; }
  if (e.kind === "sent") {
    // how far ev.io's game is behind the newest state at its latest tick
    const at = takeover.onEvioSent(e.data, e.held), newest = state?.tick;
    if (at !== null && at > 0 && typeof newest === "number") behind = newest - at;
    return;
  }
  if (e.kind === "text") {
    if (e.data === "!0") { startingOver = true; return; }
    if (e.data.startsWith("ID")) { localId = e.data.slice(2); send({ type: "local", id: localId }); }
    else if (e.data.startsWith("~2`") || e.data.startsWith("~3`")) onUserInfo(e.data[1], e.data.slice(3));
    else if (e.data.startsWith("`")) onEventReply(e.data.slice(1));
    return;
  }
  if (startingOver) return;
  // M4 step 4.1: anything we cannot fully read gives the game back while we play
  // arrival (M4 4.4): the longest gap between two state packets since the last report, and gaps over 100 ms
  const at = performance.now();
  if (arrivedAt) { const gap = at - arrivedAt; arrival.gapMax = Math.max(arrival.gapMax, Math.round(gap)); if (gap > 100) arrival.gaps100++; }
  arrivedAt = at;
  const read = readStatePacket(decoder, state, new Uint8Array(e.data));
  // the first messages of a connection, and the first fault after it (M4 4.4: a tick lost)
  if (++sinceOpen <= 4 || (!read.ok && openLog.length < 8)) {
    const b = read.packet?.[2];
    openLog.push(`#${sinceOpen} ${read.ok ? "ok" : read.reason.slice(0, 60)} ${e.data.byteLength} bytes, body ${Array.isArray(b) ? b.length + " starting " + JSON.stringify(b.slice(0, 4)).slice(0, 60) : "-"}, tick ${read.result?.state.tick}`);
    (stats as any).openLog = openLog;
  }
  if (!read.ok) {
    if (read.result) stats.scansStopped++; else if (read.reason.startsWith("a message of a shape")) stats.notState++; else stats.decodeErrors++;
    stats.lastFault = read.reason;
    if (takeover.active) { takeover.stop(); post({ type: "error", message: "a game packet: " + read.reason }); }
    if (!read.result) return; // the passive viewer keeps what it could decode
  }
  const r = read.result!, packet = read.packet!, body = packet[2];
  stats.packets++;
  state = r.state;
  if (postBodies) post({ type: "body", body });
  const seen = pretend ? asOfficial(state) : state, g = seen.fullGameState;
  const url = g.roomParams?.mapUrl;
  // (as ev.io's MatchAssetsLoader: each round's map is loaded anew)
  if (url && (url !== mapUrl || g.roundCounter !== roundCounter)) { if (mapUrl) post({ type: "nextMap", url }); roundCounter = g.roundCounter; }
  if (url && url !== mapUrl) { mapUrl = url; send({ type: "map", url, name: g.roomParams?.mapName ?? "" }); collisionWorld(url); }
  takeover.onState(seen, typeof packet[1] === "number" ? packet[1] : -1, typeof packet[0] === "number" ? packet[0] : 0, localId);
  const { buffer, roster } = packer.pack(g);
  if (roster) send({ type: "roster", roster });
  const spawns = packer.spawns(g);
  if (spawns) send(spawns);
  const zone = packer.zone(g);
  if (zone) send(zone);
  const bullets = packer.bullets(g), numbers = packer.numbers(g, localId);
  const projectiles = packProjectiles(g);
  const pads = packer.pads(g), flags = packer.flags(g), bomb = packer.bomb(g), bombFx = packer.bombFx(g);
  if (projectiles.length > stats.projectilesMax) stats.projectilesMax = projectiles.length;
  takeover.stateSounds(g, bullets, localId, projectiles);
  send({ type: "tick", tick: buffer[0], buffer, sync: typeof packet[0] === "number" ? packet[0] : 0, ...(bullets.length ? { bullets } : {}), ...(numbers.length ? { numbers } : {}), ...(projectiles.length ? { projectiles } : {}), ...(packer.localHit ? { myHit: true } : {}), ...(pads.length ? { pads } : {}), ...(flags ? { flags } : {}), ...(bomb ? { bomb } : {}), ...(bombFx ? { bombFx } : {}) }, [buffer.buffer]);
  updateHud();
  // the match state when it changes (step 3.7b: the end of a match), else every 40 packets
  const matchChanged = g.matchState !== lastMatchState || takeover.stats.joinState !== lastJoinState; lastMatchState = g.matchState; lastJoinState = takeover.stats.joinState;
  if (matchChanged || stats.packets % 40 === 0) { post({ type: "live", ...stats, socket: sockets.here ? "worker" : "page", ...sending, arrivalGapMax: arrival.gapMax, arrivalGaps100: arrival.gaps100, localId, evioTick: takeover.stats.evioTick, joinState: takeover.stats.joinState, matchState: g.matchState ?? 0, ticksLeft: g.ticksLeftInRound, takeoverTick: takeover.stats.localTick, takeoverSent: takeover.stats.packetsSent, takeoverActive: takeover.active, serverTick: g.tick ?? state.tick }); arrival.gapMax = 0; arrival.gaps100 = 0; }
}

const sockets = new WorkerSockets((e) => { onTap(e); sockets.setPlaying(takeover.active); }, (tell) => post({ type: "socket", tell }));

// While the page is busy (its longest work takes over 100 ms) no input comes from it. The ticks went on only with
// the next sample: the server heard nothing meanwhile, then several ticks at once, and the player stood still. After
// 60 ms without one the last is taken to hold on, for a second at most (a page that sleeps, a hidden tab, stops).
const FILL_AFTER = 60, FILL_FOR = 1000;
let lastInput: { sample: InputSample; armed: number[]; at: number } | null = null;
let packetAt = 0;
const sending = { fillers: 0, packetGapMax: 0 };
setInterval(() => {
  if (!takeover.active || !lastInput) { lastInput = null; packetAt = 0; return; }
  const idle = performance.now() - lastInput.at;
  if (idle < FILL_AFTER || idle > FILL_FOR) return;
  sending.fillers++;
  play({ ...lastInput.sample, look: [0, 0] }, lastInput.armed, true);
}, 20);

function play(sample: InputSample, armed: number[] | undefined, filler: boolean) {
  const r = takeover.frame(sample, armed, filler);
  if (!r) return;
  // a shot's rays go first (ev.io's patched client sends them as it fires); the overlay sends
  // them only in custom lobbies (official servers do not read them)
  for (const ray of r.rays) post({ type: "ray", ray });
  if (r.bullets.length || r.numbers.length) send({ type: "shots", rays: r.bullets, ...(r.numbers.length ? { numbers: r.numbers } : {}), ...(r.hits.length ? { hits: r.hits } : {}) });
  for (const packet of r.packets) { if (sockets.here) sockets.sendOwn(packet); else post({ type: "out", packet }); }
  if (r.packets.length) {
    const at = performance.now();
    if (packetAt) sending.packetGapMax = Math.max(sending.packetGapMax, Math.round(at - packetAt));
    packetAt = at;
  }
  if (r.sounds.length) post({ type: "sounds", list: r.sounds });
  if (r.usable) post({ type: "usable", list: r.usable });
  if (r.screen) post({ type: "screen", ...r.screen });
  const lines = Math.round(r.speedLines * 100) / 100;
  if (lines !== speedLinesSent) { speedLinesSent = lines; post({ type: "speedLines", t: lines }); }
  // (ev.io's own sensitivity per weapon follows the weapon in hand)
  if (r.pose?.type === "pose" && r.pose.cur.equippedWeaponId !== weaponSent) post({ type: "weapon", id: (weaponSent = r.pose.cur.equippedWeaponId) });
  if (r.pose) send(r.pose);
  if (r.packets.length) updateHud(); // a new predicted tick
  if (r.packets.length && takeover.stats.packetsSent % 10 === 0) post({ type: "takeover", started: true, stats: takeover.stats });
}

/** The map's collision world; a failed download is tried again (without it there is no takeover, or no movement in it). */
function collisionWorld(url: string, tries = 0) {
  takeover.setMap(new URL(url, self.location.origin).href, tries > 0).catch((err) => {
    if (url !== mapUrl) return;
    if (tries < 5) setTimeout(() => { if (url === mapUrl) collisionWorld(url, tries + 1); }, 1000 * 2 ** tries);
    else post({ type: "error", message: "collision world: " + err });
  });
}

/** checks: a map change as the official servers send it (their recordings): 3 s without players, then we are not joined */
let pretend: { url: string; until: number; joined: boolean } | null = null;
function asOfficial(s: typeof state): any {
  const f = (s as any).fullGameState, p = pretend!, now = performance.now(), url = f.roomParams?.mapUrl ?? "";
  if (p.url && url !== p.url) { p.until = now + 3000; p.joined = false; }
  p.url = url;
  if (now < p.until) return { ...(s as any), fullGameState: { ...f, matchState: 3, players: {} } };
  const me = localId ? f.players[localId] : null;
  return p.joined || !me ? s : { ...(s as any), fullGameState: { ...f, players: { ...f.players, [localId!]: { ...me, joinState: 0 } } } };
}
let roundCounter: unknown;

let speedLinesSent = 0, weaponSent = -1;
self.onmessage = (ev: MessageEvent) => {
  const m = ev.data;
  if (m.type === "start") { port = m.port; for (const p of pending.splice(0)) port!.postMessage(p); }
  else if (m.type === "socket") sockets.ask(m.ask as SocketAsk);
  else if (m.type === "tap") onTap(m.event as TapEvent);
  else if (m.type === "beat") {
    // ev.io's slow frame is over: only its last tick counts (a frame's first ticks are behind by the ones to come)
    if (behind !== null) post({ type: "behind", ticks: behind, tickMs: takeover.stats.room?.tickMs ?? 50 });
    behind = null;
  }
  else if (m.type === "debug") postBodies = !!m.bodies;
  else if (m.type === "pretend") pretend = { url: pretend?.url ?? "", until: pretend?.until ?? 0, joined: true };
  else if (m.type === "hud") { hudPort = m.port; hudKey = ""; hudSend({ type: "weapons", list: hudWeapons }); updateHud(); }
  else if (m.type === "physics") takeover.setPhysics(m.sources).then(() => post({ type: "takeover", started: takeover.active, stats: takeover.stats }), (err) => post({ type: "error", fatal: true, message: "movement code: " + err }));
  else if (m.type === "takeover") {
    if (m.settings) takeover.settings = { ...takeover.settings, ...m.settings };
    if (m.on) { takeover.start(state, localId); speedLinesSent = 0; weaponSent = -1; loadSkinSounds(); } else takeover.stop();
    lastInput = null; sockets.setPlaying(takeover.active);
    post({ type: "takeover", started: takeover.active, stats: takeover.stats });
  } else if (m.type === "input") {
    if (m.at) { const late = performance.timeOrigin + performance.now() - m.at; if (late > (takeover.stats.inputLate ?? 0)) takeover.stats.inputLate = Math.round(late); }
    lastInput = { sample: m.sample, armed: m.armed, at: performance.now() };
    play(m.sample, m.armed, false);
  }
  else if (m.type === "tally") post({ type: "tally", tally: { ...takeover.tally } });
  else if (m.type === "phrases") { setPhrases(m.phrases); hudKey = ""; updateHud(); }
  else if (m.type === "stats") post({ type: "live", ...stats, localId });
  else if (m.type === "players") {
    // harness: where everyone is, as decoded by us
    const players = state.fullGameState.players ?? {};
    post({ type: "players", list: Object.entries(players).map(([id, p]: [string, any]) => ({ id, name: p?.name, x: p?.position?.x, y: p?.position?.y, z: p?.position?.z, health: p?.health, team: p?.team, grounded: p?.grounded, crouching: p?.crouching, ticksSinceLastJump: p?.ticksSinceLastJump, weapon: p?.equippedWeaponId, dancing: !!p?.isDancing, examining: !!p?.isExamining, joinState: p?.joinState, tick: state.fullGameState.serverTick ?? state.fullGameState.tick, local: id === localId })) });
  }
};
