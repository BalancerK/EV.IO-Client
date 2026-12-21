// ev.io's colour shaders ("ModelEffects"): a skin entry of ev.io's skin list (https://ev.io/all-skins)
// with field_color_data {colors: ["#rrggbb", ...], emmissiveColor: "#rrggbb"} gives one shader per
// order of its colours, named "<title>_v<n>" (n from 1, orders as ev.io's recursive permutation).
// A player's user info "allColorShaders" names theirs: "skin*gun*sword" ('none' = no shader), or
// one name for all three.
//
// Applying one (swapModelColors) walks the model's meshes; in each, the mesh's materials in array
// order, each material once: one whose emission is not black gets the shader's emissive colour,
// any other the next of the colours (the count starts again in each mesh). Materials are shared
// between meshes, so the last mesh to reach a material decides it. A material without emission
// (ev.io's MeshBasicMaterial: the non-toon shaders of MaterialEx) stops the walk: ev.io throws there,
// and what was set before stays.
//
// Ours applies this to the material data before a model is built, so the result is the same
// whichever way the model is drawn. One difference: ev.io's clones share their materials with
// the cached model, so in ev.io the last shader loaded for a skin shows on every player wearing
// that skin. Ours gives each player their own.
import type { Material, MaterialEx } from "../../assets/src/evformat.ts";

export interface ColorShader { name: string; colors: number[]; emissive: number }

/** ev.io's permutation order (depth first, indices in order). */
export function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  const out: T[][] = [], used = new Set<number>(), cur: T[] = [];
  const walk = () => {
    if (cur.length === list.length) { out.push(cur.slice()); return; }
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue;
      used.add(i); cur.push(list[i]); walk(); cur.pop(); used.delete(i);
    }
  };
  walk();
  return out;
}

/** The shaders by name, from ev.io's skin list. */
export function parseColorShaders(skins: unknown): Map<string, ColorShader> {
  const out = new Map<string, ColorShader>();
  if (!Array.isArray(skins)) return out;
  for (const s of skins) {
    if (!s?.field_color_data) continue;
    let d: { colors?: unknown; emmissiveColor?: unknown };
    try { d = JSON.parse(String(s.field_color_data)); } catch { continue; }
    if (!Array.isArray(d.colors) || typeof d.emmissiveColor !== "string") continue;
    const colors = d.colors.map((c) => parseInt(String(c).substring(1), 16));
    const emissive = parseInt(d.emmissiveColor.substring(1), 16);
    permutations(colors).forEach((p, i) => out.set(`${s.title}_v${i + 1}`, { name: `${s.title}_v${i + 1}`, colors: p, emissive }));
  }
  return out;
}

/** The shader name for one part, from the user info value (undefined: none). */
export function shaderName(all: string | undefined, part: "skin" | "gun" | "sword"): string | undefined {
  if (!all) return undefined;
  const name = all.includes("*") ? all.split("*")[part === "skin" ? 0 : part === "gun" ? 1 : 2] : all;
  return !name || name === "none" ? undefined : name;
}

const rgb = (hex: number) => ({ r: ((hex >> 16) & 255) / 255, g: ((hex >> 8) & 255) / 255, b: (hex & 255) / 255 });

/**
 * The materials with a shader applied (new arrays; the inputs are not changed).
 * meshes: for each mesh in ev.io's traverse order, its material array as material indices.
 */
export function applyColorShader<M extends Material[] | MaterialEx[]>(materials: M, meshes: number[][], shader: ColorShader): M {
  const ex = materials.length > 0 && "shader" in (materials[0] as object);
  const set = new Map<number, { color?: number; emissive?: number }>();
  walk: for (const list of meshes) {
    const seen = new Set<number>();
    let n = 0;
    for (const i of list) {
      if (seen.has(i)) continue;
      seen.add(i);
      const e = materials[i] as Material | MaterialEx | undefined;
      const m = ex ? ((e as MaterialEx)?.shader === 0 ? (e as MaterialEx).material as Material : null) : (e as Material);
      if (!m) break walk; // no emission: ev.io throws here
      const c = m.features & 4 ? m.emissionColor : undefined;
      if (shader.emissive && c && (c.r > 0 || c.g > 0 || c.b > 0)) set.set(i, { emissive: shader.emissive });
      else { set.set(i, { color: shader.colors[n] }); n = (n + 1) % shader.colors.length; }
    }
  }
  return materials.map((e, i) => {
    const s = set.get(i);
    if (!s) return e;
    const m = (ex ? (e as MaterialEx).material : e) as Material;
    const out: Material = s.emissive !== undefined
      ? { ...m, emissionColor: rgb(s.emissive) }
      : { ...m, features: m.features | 1, color: rgb(s.color!), colorAlpha: m.colorAlpha ?? 1 };
    return ex ? { ...(e as MaterialEx), material: out } : out;
  }) as M;
}

/** An object model's meshes in ev.io's traverse order (depth first), as material indices per submesh. */
export function objectMeshOrder(root: import("../../assets/src/evformat.ts").SceneNode, meshes: { submeshes: unknown[] }[]): number[][] {
  const out: number[][] = [];
  const walk = (n: typeof root) => {
    const mesh = n.features & 2 && n.targetObjectIndex !== undefined ? meshes[n.targetObjectIndex] : undefined;
    if (mesh) out.push(mesh.submeshes.map((_, i) => n.materialIndices?.[i] ?? 0));
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

/** A skinned model's meshes: in ev.io each holds the whole material array. */
export const skinMeshOrder = (materialCount: number, meshCount: number): number[][] =>
  Array.from({ length: meshCount }, () => Array.from({ length: materialCount }, (_, i) => i));
