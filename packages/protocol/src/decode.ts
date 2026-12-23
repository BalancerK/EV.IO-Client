// State-packet decoder, driven by a schema derived from ev.io's own decoder
// (tools/extract-decoder.ts → packages/protocol/schema/<build>.json).
//
// A state packet is [sync, echoTick, body]. `body` is a flat array read with ONE forward scan:
// each schema entry looks at the cursor and consumes its opcode only if it is the one expected, so
// an opcode out of order is skipped together with everything it passes (docs: PROTOCOL.md,
// "Ordering"). Each packet applies onto a copy of the previous state; it never rebuilds it.
//
// Kinds:
//   set        op v                         field = v; absent = unchanged
//   absent++   op v                         field = v; absent = field + 1 (also absent--)
//   vec3       op mode c…                   mode selects the components that follow (vectorModes)
//   map        (op key fields…)*            key < 0: delete entry at the next value; else entry fields
//   default    —                            create the object/array/vector if missing (as ev.io does)
// Maps with ageOut: after the map is read, every entry's eventAge goes up by one; at ageOut it is dropped.

export type Kind = "set" | "absent++" | "absent--" | "vec3" | "map" | "default";
export interface SchemaEntry {
  op?: number;
  kind: Kind;
  path: string;
  root?: "view";
  value?: "object" | "array" | "vec3";
  entries?: SchemaEntry[];
  ageOut?: number;
}
export interface Schema {
  build: string;
  vectorModes: Record<string, ("x" | "y" | "z")[]>;
  schema: SchemaEntry[];
}
export interface Vec3 { x: number; y: number; z: number }
export type Obj = Record<string, any>;
/** ev.io's state view: { tick, tickVer, fullGameState }. */
export interface StateView { tick?: number; tickVer?: number; fullGameState: Obj }

/**
 * The view a connection's first packet is decoded onto: ev.io's GameStateView.createEmpty (1-7-1), its
 * counting fields only. A packet leaves out a counter that follows on (tick = previous + 1, the round's
 * ticks left = previous - 1): official servers leave out even the first packet's tick (a new room),
 * which ev.io then counts from 0. The sim always sends it.
 */
export function emptyStateView(): StateView {
  const team = () => ({ kills: 0, deaths: 0, clan_kills: 0, guest_kills: 0, bot_kills: 0, registered_kills: 0, round_wins: 0, score: 0, bot_deaths: 0, boss_kills: 0, revives: 0, flags: 0, assists: 0 });
  // ev.io's own starting state: the server sends only what differs from it. (Left out before: on official
  // servers a battle royale not started yet read as started at tick 0, so the ship burned: a purple screen.)
  return { tick: 0, tickVer: 0, fullGameState: {
    tick: 0, tickVer: 0, debugServerTickMillis: 0, ticksLeftInRound: 4800, roundCounter: 0, winnerId: null,
    roomParams: {
      public: false, playerCount: 8, mapId: 0, mapUrl: "", mapImage: null, mapName: null, lightning: false, rain: false, snow: false, dust: false, wind: false,
      ambientURL: "", mapRotationIndex: -1, gameModeId: "social", timeScale: 1, dmgMultiplier: 1, kills2win: 50, team1Lives: null, team2Lives: null, twitchUsername: "",
      maxActivePlayers: null, gravity: 0.07, duration: 4800, botCount: 0, botStrength: 5, matchId: null, matchJson: null, lobby: false, tournament: false, globalVars: null,
      isDoubleTicks: false, ticksPerSec: 20,
    },
    players: {}, events: { newBullets: {}, damageEvents: {}, debugPlayerPositions: {}, debugServerMessages: {}, playerScoreEvents: {} }, projectiles: {}, weaponSpawns: {},
    roundEndAt: null, subRoundCounter: 0, matchState: 3, roundWillEndIn: -1, teamScores: { 1: team(), 2: team() }, gameStartsIn: -1, gameStartedAt: 999999,
    zoneStartX: 0, zoneStartZ: 0, zoneEndX: 0, zoneEndZ: 0, zoneStartRadius: 70, zoneEndRadius: 70, zoneStartTime: 0, lastTickTeleportersUsed: [], shipCenterX: 0, shipCenterY: 0, shipCenterZ: 0,
    survivalSpecialWaveName: null, lastKilledNFTBossId: null, tickOfLastNFTBossKillMsg: -99999, winnerIDOfLastBossNFTDrop: null, lastBossNFTDropEReward: null,
    nextMapId: null, nextBotCount: 0, nextBotLvl: 1, nextDmgMultiplier: 1, nextDuration: 9600, nextGravity: 0.07, nextTimeScale: 1, nextKills2Win: 0, allowJoinWhileRunning: true, blockedPlayers: [],
    team1FlagCarriedByPlId: null, team1FlagPosX: null, team1FlagPosY: null, team1FlagPosZ: null, team2FlagCarriedByPlId: null, team2FlagPosX: null, team2FlagPosY: null, team2FlagPosZ: null,
    team1FlagIsInDefaultSpot: true, team2FlagIsInDefaultSpot: true, team1FlagSpawnX: null, team1FlagSpawnY: null, team1FlagSpawnZ: null, team2FlagSpawnX: null, team2FlagSpawnY: null, team2FlagSpawnZ: null,
    team1FlagVX: null, team1FlagVY: null, team1FlagVZ: null, team2FlagVX: null, team2FlagVY: null, team2FlagVZ: null, team1FlagRespawnCounter: 0, team2FlagRespawnCounter: 0,
    bombHasBeenDefused: false, bombHasBeenPlantedAt: null, bombVX: 0, bombVY: 0, bombVZ: 0, bombPosX: null, bombPosY: null, bombPosZ: null, noDropBombEventUntil: -99999, hostId: "",
  } };
}

export interface DecodeResult {
  state: StateView;
  /** Body values consumed by the scan. Less than body.length means the scan stopped early: an unknown,
   *  out-of-order or malformed opcode, and everything after it was ignored (as ev.io's client does). */
  consumed: number;
}

type Compiled = { entry: SchemaEntry; segments: string[] }[];

export class StateDecoder {
  private readonly modes: Map<number, ("x" | "y" | "z")[]>;
  private readonly root: Compiled;
  private readonly compiled = new WeakMap<SchemaEntry[], Compiled>();

  readonly schema: Schema;
  /** Opcodes this decoder has consumed so far (coverage of recordings). */
  readonly seenOps = new Set<number>();

  constructor(schema: Schema) {
    this.schema = schema;
    this.modes = new Map(Object.entries(schema.vectorModes).map(([k, v]) => [Number(k), v]));
    this.root = this.compile(schema.schema);
  }

  /** Applies one packet body onto a copy of `previous` (null for the first packet). */
  decode(previous: StateView | null, body: readonly unknown[]): DecodeResult {
    const state: StateView = previous ? structuredClone(previous) : emptyStateView();
    state.fullGameState ??= {};
    const cursor = { i: 0 };
    this.scan(this.root, body, cursor, state as Obj, state.fullGameState);
    return { state, consumed: cursor.i };
  }

  private compile(entries: SchemaEntry[]): Compiled {
    let c = this.compiled.get(entries);
    if (!c) {
      c = entries.map((entry) => ({ entry, segments: entry.path === "" ? [] : entry.path.split(".") }));
      this.compiled.set(entries, c);
    }
    return c;
  }

  private scan(entries: Compiled, a: readonly unknown[], cur: { i: number }, view: Obj, target: Obj): void {
    for (const { entry: e, segments } of entries) {
      const base = e.root === "view" ? view : target;
      switch (e.kind) {
        case "default": {
          const parent = parentOf(base, segments), key = segments.at(-1)!;
          if (parent[key] == null) parent[key] = e.value === "array" ? [] : e.value === "vec3" ? { x: 0, y: 0, z: 0 } : {};
          break;
        }
        case "set":
          if (e.op !== undefined && a[cur.i] === e.op) { parentOf(base, segments)[segments.at(-1)!] = a[cur.i + 1]; cur.i += 2; this.seenOps.add(e.op); }
          break;
        case "absent++": case "absent--": {
          const parent = parentOf(base, segments), key = segments.at(-1)!;
          if (e.op !== undefined && a[cur.i] === e.op) { parent[key] = a[cur.i + 1]; cur.i += 2; this.seenOps.add(e.op); }
          else parent[key] = (parent[key] as number) + (e.kind === "absent++" ? 1 : -1);
          break;
        }
        case "vec3": {
          if (e.op === undefined || a[cur.i] !== e.op) break;
          const parent = parentOf(base, segments), key = segments.at(-1)!;
          const v: Vec3 = (parent[key] ??= { x: 0, y: 0, z: 0 });
          const mode = a[cur.i + 1] as number; cur.i += 2; this.seenOps.add(e.op);
          for (const c of this.modes.get(mode) ?? []) v[c] = a[cur.i++] as number;
          break;
        }
        case "map": {
          const parent = parentOf(base, segments), key = segments.at(-1)!;
          const map: Obj = (parent[key] ??= {});
          const inner = this.compile(e.entries!);
          // a map of plain values (its one entry's path ends at the item: players[].dmagedByPerc[],
          // players[].items[]): the value is the item, not a field of it (M4: official servers send these)
          const only = e.entries!.length === 1 ? e.entries![0] : null, plain = only?.kind === "set" && only.path.endsWith("[]") ? only : null;
          while (a[cur.i] === e.op) {
            const k = a[cur.i + 1] as number | string; cur.i += 2; this.seenOps.add(e.op!);
            if (typeof k === "number" && k < 0) { delete map[a[cur.i] as string]; cur.i++; continue; }
            if (plain) { if (a[cur.i] === plain.op) { map[k as string] = a[cur.i + 1]; cur.i += 2; this.seenOps.add(plain.op!); } continue; }
            const item: Obj = (map[k as string] ??= {});
            this.scan(inner, a, cur, view, item);
          }
          if (e.ageOut) for (const k of Object.keys(map)) if (++map[k].eventAge >= e.ageOut) delete map[k];
          break;
        }
      }
    }
  }
}

function parentOf(base: Obj, segments: string[]): Obj {
  let o = base;
  for (let s = 0; s < segments.length - 1; s++) o = (o[segments[s]] ??= {});
  return o;
}
