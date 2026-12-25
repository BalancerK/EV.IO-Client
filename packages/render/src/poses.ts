// The characters' poses, worked out in one flat loop. ev.io's clips move each number of each bone by a track of its own, and
// three's AnimationMixer goes through several objects for every one of them, and has a bone's Euler angles worked out again at
// each of the four numbers of its turn. three keeps the actions (their times, loops and weights); this takes over what they
// add up to, by the same rules (PropertyMixer): the values average by weight in the actions' order, and weights that do not
// reach 1 leave the rest to the pose the model came with. test/poses.test.ts holds it against three's own mixer.
import * as THREE from "three/webgpu";

interface FlatClip { name: string; /** three's clip without tracks: times and loops only */ bare: THREE.AnimationClip;
  /** numbers that never change in the clip */ still: Int32Array; stillValues: Float64Array;
  /** the others: number, first key, keys */ moving: Int32Array; times: Float32Array; values: Float32Array }
export interface FlatClips { clips: FlatClip[]; bones: string[]; /** for each number: bone * 10 + which (position, quaternion, scale) */ slots: Int32Array }

const PARTS = ["position[x]", "position[y]", "position[z]", "quaternion[x]", "quaternion[y]", "quaternion[z]", "quaternion[w]", "scale[x]", "scale[y]", "scale[z]"];

export function flatten(clips: THREE.AnimationClip[]): FlatClips {
  const bones: string[] = [], slots: number[] = [], known = new Map<string, number>();
  const slotOf = (track: string) => {
    let s = known.get(track);
    if (s === undefined) {
      const dot = track.lastIndexOf("."), part = PARTS.indexOf(track.slice(dot + 1)), bone = track.slice(0, dot);
      if (part < 0) throw new Error("animation track " + track);
      let b = bones.indexOf(bone); if (b < 0) b = bones.push(bone) - 1;
      known.set(track, s = slots.push(b * 10 + part) - 1);
    }
    return s;
  };
  const out = clips.map((c): FlatClip => {
    const still: number[] = [], stillValues: number[] = [], moving: number[] = [], times: number[] = [], values: number[] = [];
    for (const t of c.tracks) {
      const s = slotOf(t.name);
      if (t.values.every((v) => v === t.values[0])) { still.push(s); stillValues.push(t.values[0]); continue; }
      moving.push(s, times.length, t.times.length);
      for (let i = 0; i < t.times.length; i++) { times.push(t.times[i]); values.push(t.values[i]); }
    }
    return { name: c.name, bare: new THREE.AnimationClip(c.name, c.duration, []), still: Int32Array.from(still), stillValues: Float64Array.from(stillValues), moving: Int32Array.from(moving), times: Float32Array.from(times), values: Float32Array.from(values) };
  });
  return { clips: out, bones, slots: Int32Array.from(slots) };
}

type Quat = { _x: number; _y: number; _z: number; _w: number };

/** One model's mixer: three's actions, our sums. */
export class PoseMixer {
  readonly actions: Record<string, THREE.AnimationAction> = {};
  private readonly mixer: THREE.AnimationMixer;
  private readonly bones: (THREE.Object3D | undefined)[];
  private readonly slots: Int32Array;
  private readonly rest: Float64Array;
  private readonly sum: Float64Array;
  private readonly weight: Float64Array;

  constructor(object: THREE.Object3D, flat: FlatClips) {
    this.mixer = new THREE.AnimationMixer(object);
    this.bones = flat.bones.map((n) => object.getObjectByName(n));
    this.slots = flat.slots;
    this.sum = new Float64Array(flat.slots.length); this.weight = new Float64Array(flat.slots.length);
    this.rest = Float64Array.from(flat.slots, (s) => {
      const b = this.bones[Math.floor(s / 10)], k = s % 10;
      return !b ? 0 : k < 3 ? b.position.getComponent(k) : k < 7 ? b.quaternion.toArray()[k - 3] : b.scale.getComponent(k - 7);
    });
    for (const c of flat.clips) {
      const a = this.mixer.clipAction(c.bare), at = new Int32Array(c.moving.length / 3);
      let time = 0;
      // (three asks each action's tracks for their value at a time, then has them added by the action's weight: one stands
      // for all here. useCount from 1: three never takes it for unused, and has nothing to put back)
      const inner = a as unknown as { _interpolants: unknown[]; _propertyBindings: unknown[] };
      inner._interpolants = [{ evaluate: (t: number) => { time = t; } }];
      inner._propertyBindings = [{ useCount: 1, accumulate: (_: number, w: number) => this.add(c, at, time, w) }];
      this.actions[c.name] = a;
    }
  }

  /** at: for each moving number the key found last (time mostly goes on by a little) */
  private add(c: FlatClip, at: Int32Array, t: number, w: number): void {
    const { sum, weight } = this, { still, stillValues, moving, times, values } = c;
    for (let i = 0; i < still.length; i++) {
      const s = still[i]; let all = weight[s];
      if (all === 0) { sum[s] = stillValues[i]; weight[s] = w; }
      else { all += w; const mix = w / all; sum[s] = sum[s] * (1 - mix) + stillValues[i] * mix; weight[s] = all; }
    }
    for (let i = 0, j = 0; j < moving.length; i++, j += 3) {
      const s = moving[j], from = moving[j + 1], last = from + moving[j + 2] - 1;
      let k = from + at[i], v: number;
      if (t >= times[last]) { v = values[last]; at[i] = last - from - 1; }
      else if (!(t >= times[from])) { v = values[from]; at[i] = 0; }
      else {
        while (t < times[k]) k--;
        while (t >= times[k + 1]) k++;
        at[i] = k - from;
        const r = (t - times[k]) / (times[k + 1] - times[k]);
        v = values[k] * (1 - r) + values[k + 1] * r;
      }
      let all = weight[s];
      if (all === 0) { sum[s] = v; weight[s] = w; }
      else { all += w; const mix = w / all; sum[s] = sum[s] * (1 - mix) + v * mix; weight[s] = all; }
    }
  }

  update(dt: number): void {
    this.mixer.update(dt);
    const { sum, weight, rest, slots, bones } = this;
    for (let i = 0; i < slots.length; i++) {
      const w = weight[i], v = w < 1 ? sum[i] * w + rest[i] * (1 - w) : sum[i], b = bones[(slots[i] / 10) | 0];
      weight[i] = 0; sum[i] = 0;
      if (!b) continue;
      // (a bone's turn is set past three's setters: they work out its Euler angles, which nothing reads)
      switch (slots[i] % 10) {
        case 0: b.position.x = v; break; case 1: b.position.y = v; break; case 2: b.position.z = v; break;
        case 3: (b.quaternion as unknown as Quat)._x = v; break; case 4: (b.quaternion as unknown as Quat)._y = v; break;
        case 5: (b.quaternion as unknown as Quat)._z = v; break; case 6: (b.quaternion as unknown as Quat)._w = v; break;
        case 7: b.scale.x = v; break; case 8: b.scale.y = v; break; default: b.scale.z = v;
      }
    }
  }

  dispose(): void { this.mixer.stopAllAction(); }
}
