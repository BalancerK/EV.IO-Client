// M4 step 4.1: the guards that give the game back to ev.io on anything we do not know.
//   - the build: our schema, names and constants are ev.io 1-7-1's; another build gets no takeover
//   - every game packet: a message we cannot read, a shape we do not expect, a decoder error or an
//     opcode the schema lacks (the scan stops before the body's end) is a fault. While we play, a fault
//     gives the game back with the reason shown; the passive viewer only counts it.
import { decode as msgpack } from "@msgpack/msgpack";
import type { DecodeResult, StateDecoder, StateView } from "../../protocol/src/decode.ts";

/** The ev.io client build the schema, the movement names and the constants were taken from. */
export const SUPPORTED_BUILD = "1-7-1";

/** ev.io's build from its game file's address (…/dist/<build>/public/bundle.js), as the UI Enhancer reads it. */
export function evioBuild(urls: Iterable<string>): string | null {
  for (const u of urls) {
    const m = /\/dist\/([^/]+)\/public\/bundle\.js/i.exec(u);
    if (m) return m[1];
  }
  return null;
}

/** Why the takeover is not offered for this build; null when it is. */
export function buildProblem(build: string | null): string | null {
  if (build === null) return "ev.io's build is unknown";
  return build === SUPPORTED_BUILD ? null : `ev.io build ${build} (this client knows ${SUPPORTED_BUILD})`;
}

export type GuardedPacket =
  | { ok: true; packet: [unknown, unknown, unknown[]]; result: DecodeResult }
  | { ok: false; reason: string; packet?: [unknown, unknown, unknown[]]; result?: DecodeResult };

/** One incoming binary game message: read, checked and decoded against the previous state. */
export function readStatePacket(decoder: StateDecoder, previous: StateView | null, bytes: Uint8Array): GuardedPacket {
  let packet: unknown;
  try { packet = msgpack(bytes); } catch (e) { return { ok: false, reason: "a message we cannot read (" + String((e as Error)?.message ?? e) + ")" }; }
  // a state packet: [sync, echoTick, body]
  if (!Array.isArray(packet) || packet.length !== 3 || !Array.isArray(packet[2])) return { ok: false, reason: "a message of a shape we do not know" };
  const body = packet[2] as unknown[];
  let result: DecodeResult;
  try { result = decoder.decode(previous, body); } catch (e) { return { ok: false, reason: "the decoder failed (" + String((e as Error)?.message ?? e) + ")" }; }
  if (result.consumed < body.length) return { ok: false, reason: `data we do not know (opcode ${JSON.stringify(body[result.consumed])} at ${result.consumed} of ${body.length}, after ${JSON.stringify(body.slice(Math.max(0, result.consumed - 14), result.consumed)).slice(0, 160)})`, packet: packet as [unknown, unknown, unknown[]], result };
  // ticks count on from the connection's first packet: without a number, the packets are not one connection's
  if (!Number.isFinite(result.state.tick) || !Number.isFinite(result.state.fullGameState?.tick)) return { ok: false, reason: "a state without a tick (packets not from the start of one connection)", packet: packet as [unknown, unknown, unknown[]], result };
  return { ok: true, packet: packet as [unknown, unknown, unknown[]], result };
}
