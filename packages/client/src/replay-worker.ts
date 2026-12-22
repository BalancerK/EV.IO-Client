// Net worker for replays: plays a recorded match (tools/record-match.ts fixture) through our own
// decoder at the game's 20 ticks per second and sends snapshots to the render worker. The live
// version will read ev.io's game socket instead; the render side does not change.
import schema from "../../protocol/schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type StateView } from "../../protocol/src/decode.ts";
import { SnapshotPacker, type WorldMessage } from "../../world/src/snapshot.ts";
import { parseWeaponList, weaponListOf } from "../../world/src/weapons.ts";
import { projectileLooks } from "../../world/src/projectiles.ts";

interface Fixture { build: string; map: string; initial: StateView; bodies: unknown[][] }
/** weaponsUrl: the weapon list the match was played with (a recording has none), as the game server sends it. */
interface Start { type: "start"; fixtureUrl: string; weaponsUrl?: string; port: MessagePort; speed?: number;
  /** dev check: a still zone of radius 40 around where the first player was (the wall's look) */
  testZone?: boolean }

let port: MessagePort;
const send = (m: WorldMessage, transfer: Transferable[] = []) => port.postMessage(m, transfer);

async function start(m: Start) {
  port = m.port;
  const fixture = (await (await fetch(m.fixtureUrl)).json()) as Fixture;
  if (m.weaponsUrl) {
    const list = await fetch(m.weaponsUrl).then((r) => (r.ok ? r.json() : null)).then(weaponListOf).catch(() => null);
    if (list) send({ type: "weapons", weapons: parseWeaponList(list), projectiles: projectileLooks(list) });
  }
  const decoder = new StateDecoder(schema as unknown as Schema);
  const speed = m.speed ?? 1;
  let packer = new SnapshotPacker();
  let state = fixture.initial, i = 0, stopped = 0, mapUrl = "", testZoneSent = false;
  const tickMs = 50 / speed;
  let next = performance.now();
  const step = () => {
    if (i >= fixture.bodies.length) { state = fixture.initial; i = 0; packer = new SnapshotPacker(); } // loop
    const r = decoder.decode(state, fixture.bodies[i++]);
    if (r.consumed < fixture.bodies[i - 1].length) stopped++;
    state = r.state;
    const g = state.fullGameState;
    const url = g.roomParams?.mapUrl;
    if (url && url !== mapUrl) { mapUrl = url; send({ type: "map", url, name: g.roomParams?.mapName ?? fixture.map }); }
    const { buffer, roster } = packer.pack(g);
    if (roster) send({ type: "roster", roster });
    const spawns = packer.spawns(g);
    if (spawns) send(spawns);
    if (m.testZone) {
      const p = Object.values<any>(g.players ?? {})[0]?.position;
      if (p && !testZoneSent) { testZoneSent = true; send({ type: "zone", zone: { gameStartedAt: 0, startTime: 0, duration: 25, ticksPerSec: 20, start: [p.x, p.z, 40], end: [p.x, p.z, 40], ship: [0, -9999, 0], shipFrom: 0, color: 10617087 } }); }
    } else { const zone = packer.zone(g); if (zone) send(zone); }
    const bullets = packer.bullets(g);
    send({ type: "tick", tick: buffer[0], buffer, sync: 0, ...(bullets.length ? { bullets } : {}) }, [buffer.buffer]);
    if (i % 100 === 0) (self as unknown as Worker).postMessage({ type: "replay", packet: i, of: fixture.bodies.length, scansStopped: stopped });
  };
  const loop = () => {
    const now = performance.now();
    let n = 0;
    while (now >= next && n++ < 5) { step(); next += tickMs; }
    if (now - next > 1000) next = now; // tab was asleep
    setTimeout(loop, Math.max(0, next - performance.now()));
  };
  loop();
}

self.onmessage = (e: MessageEvent<Start>) => { if (e.data.type === "start") start(e.data).catch((err) => (self as unknown as Worker).postMessage({ type: "error", message: String(err) })); };
