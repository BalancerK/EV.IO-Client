// ev.io's materials, rebuilt for three r184 (ev.io: buildEVMaterial / buildEVMaterialEx).
//
// Standard materials are toon materials. ev.io meant to give them a three-tone gradient, but it set
// the gradient on the options object after the material was made, so it never applied: the toon
// shading is three's built-in two-tone ramp (0.7 / 1.0), which r184 implements the same way.
// Toon and unlit-colour "Ex" materials are basic materials with the colour only, as in ev.io.
// Shader 3 is an advert billboard: here a plain grey surface (ev.io shows its own adverts there).
//
// Shadows. ev.io patched three's shader for the shadow-casting light (the map's main light):
//   factor = receiveShadow ? shadow : 1
//   factor *= dot(lightDirection, normal) > 0 ? 1 : 0       (maps only: "EV_USE_SHADOW_HACK")
//   lightColor *= max(1 - shadowStrength, factor)              ("SHADOW_INV_STRENGTH")
// The facing cut matters even without shadow: the toon ramp would light faces turned away from the
// light at 0.7. Here: receivers get it through receivedShadowNode, other meshes through a toon
// lighting model that applies it to the main light.
//
// three r184's ToonLightingModel compares the object-space vertex normal (normalGeometry) with a
// view-space light direction, so its ramp moves as the camera turns. r116 used the view-space
// normal; our toon lighting model does too.
import * as THREE from "three/webgpu";
import { uniform, materialShininess, positionViewDirection, BRDF_Lambert, diffuseColor, Fn, float, lightTargetDirection, max, mix, normalView, smoothstep, vec2, vec3 } from "three/tsl";
import type { Material, MaterialEx } from "../../assets/src/evformat.ts";
import { LEGACY_LIGHT_SCALE } from "./look.ts";

type Tex = THREE.Texture | null;

export interface Shading {
  /** The shadow-casting light, or null when shadows are off. */
  main: THREE.DirectionalLight | null;
  /** 1 - the map's shadow strength. */
  inverseStrength: number;
  /** the map's flag 16: its materials' roughness sets how sharp their highlight is */
  roughness?: boolean;
  /** ev.io's facing cut (map materials). */
  facingCut: boolean;
  /** Models that outlive a map (characters): 1 - shadow strength as a uniform, set for each map. */
  live?: any;
  /** inverseStrength as a uniform: maps then share their shaders */
  strength?: any;
}

function colour(c: { r: number; g: number; b: number } | undefined): THREE.Color {
  return c ? new THREE.Color(c.r, c.g, c.b) : new THREE.Color(1, 1, 1);
}

// three's ToonLightingModel is not exported; take its class (for indirect light) from a toon material.
const ToonLightingModel = (new THREE.MeshToonNodeMaterial() as any).setupLightingModel().constructor as new () => any;

// TSL expressions whose types @types/three cannot express (untyped operator nodes, unions too large
// for TypeScript); type-only, the shader is the same.
type TslAny = any;
const facingLight = (lightDirection: any) => normalView.dot(lightDirection).greaterThan(0).select(float(1), float(0));

/** r116's toon ramp without a gradient map, on the view-space normal. */
const toonIrradiance = Fn(([lightDirection]: [any]) => {
  const coord = vec2(normalView.dot(lightDirection).mul(0.5).add(0.5), 0.0);
  const fw = coord.fwidth().mul(0.5);
  return mix(vec3(0.7), vec3(1.0), smoothstep(float(0.7).sub(fw.x), float(0.7).add(fw.x), coord.x));
});

/**
 * r116's toon materials also shine (Blinn-Phong, colour 0x111111), which three dropped later. Faint on light
 * colours; on nearly black ones (Issitoq, the drop ship) it is most of the light seen.
 */
const SPECULAR = 0x11 / 255;
const highlight = Fn(([lightDirection]: [any]) => {
  const half = lightDirection.add(positionViewDirection).normalize(), nh = normalView.dot(half).clamp(0, 1), lh = lightDirection.dot(half).clamp(0, 1);
  const fresnel = lh.mul(-5.55473).sub(6.98316).mul(lh).exp2().mul(1 - SPECULAR).add(SPECULAR);
  const shine = materialShininess as TslAny;
  return fresnel.mul(shine.mul(0.5).add(1)).mul(nh.pow(shine)).mul(0.25 / Math.PI);
});

class EvToonLightingModel extends ToonLightingModel {
  private readonly cut: { main: THREE.Light; inverse: TslAny } | null;
  constructor(cut: { main: THREE.Light; inverse: TslAny } | null) { super(); this.cut = cut; }
  direct({ lightDirection, lightColor, reflectedLight, lightNode }: any) {
    let colour = lightColor;
    if (this.cut && lightNode?.light === this.cut.main) colour = colour.mul(max(this.cut.inverse, facingLight(lightDirection)));
    const irradiance = toonIrradiance(lightDirection).mul(colour);
    reflectedLight.directDiffuse.addAssign(irradiance.mul(BRDF_Lambert({ diffuseColor: diffuseColor.rgb as TslAny }) as TslAny));
    reflectedLight.directSpecular.addAssign(irradiance.mul(highlight(lightDirection)));
  }
}

class EvToonMaterial extends THREE.MeshToonNodeMaterial {
  evCut: { main: THREE.Light; inverse: TslAny } | null = null;
  /** ev.io's: 30, or a map material's 100 * (1 - roughness) */
  shininess = 30;
  // three shares a shader between materials alike but for their pictures. One picture used for both colour and
  // glow makes a shader with one place for it: shared, it gave the others their colour picture as their glow
  // (battle royale's Issitoq: orange, not blue).
  customProgramCacheKey() { return super.customProgramCacheKey() + (this.map && this.map === this.emissiveMap ? ":one picture" : ""); }
  // (the lighting model's class comes from three at runtime, so its type is declared here)
  setupLightingModel() { return new EvToonLightingModel(this.evCut) as unknown as ReturnType<THREE.MeshToonNodeMaterial["setupLightingModel"]>; }
}

export function buildMaterial(m: Material, textures: Tex[], lightmap: Tex, shading?: Shading, receive = false): THREE.Material {
  const mat = new EvToonMaterial();
  mat.color = colour(m.color);
  mat.opacity = m.colorAlpha ?? 1;
  mat.transparent = (m.colorAlpha ?? 1) < 0.99;
  mat.side = THREE.FrontSide;
  mat.shadowSide = THREE.DoubleSide;
  if (shading?.roughness) mat.shininess = Math.max(1e-4, 100 * (1 - (m.roughness ?? 1)));
  if (m.features & 2) mat.map = textures[m.colorMapIndex!] ?? null;
  if (m.features & 4) mat.emissive = colour(m.emissionColor);
  if (m.features & 8) mat.emissiveMap = textures[m.emissionMapIndex!] ?? null;
  if (m.features & 16) mat.emissiveIntensity = m.emissionIntensity!;
  if (m.features & 128) {
    const g = m.features2!;
    if (!lightmap && g & 4) { const ao = textures[m.occlusionMapIndex!]; if (ao) { mat.aoMap = ao.clone(); mat.aoMap.channel = 1; } }
    if (g & 8) mat.aoMapIntensity = m.occlusionMultiplier!;
    if (g & 16) { const n = textures[m.normalMapIndex!]; if (n) { mat.normalMap = n; mat.normalScale.set(1, -1); } }
  }
  if (lightmap) {
    mat.lightMap = lightmap;
    mat.lightMapIntensity = LEGACY_LIGHT_SCALE;
  }
  if (shading?.live) { if (receive) mat.receivedShadowNode = Fn(([s]: [any]) => max(shading.live, s)) as any; }
  else if (shading?.main) {
    const inv = (shading.strength ??= uniform(shading.inverseStrength)), main = shading.main;
    if (receive) {
      mat.receivedShadowNode = Fn(([s]: [any]) => {
        if (!shading.facingCut) return max(inv, s);
        return max(inv, s.mul(facingLight(lightTargetDirection(main))));
      }) as any;
    } else if (shading.facingCut) {
      mat.evCut = { main, inverse: inv };
    }
  }
  return mat;
}

export function buildMaterialEx(m: MaterialEx, textures: Tex[], lightmap: Tex, shading?: Shading, receive = false): THREE.Material {
  switch (m.shader) {
    case 0: return buildMaterial(m.material as Material, textures, lightmap, shading, receive);
    case 1: case 2: return new THREE.MeshBasicMaterial({ color: colour((m.material as { color: any }).color), side: THREE.FrontSide, shadowSide: THREE.DoubleSide });
    default: { const b = new THREE.MeshBasicMaterial({ color: 0x777777 }); b.name = "_Billboard"; return b; }
  }
}

/**
 * Material instances per material index, lightmap and shadow receiving (ev.io:
 * buildMaterialInstanceSet). Lightmap index -1 is the material without a lightmap. Lightmap
 * textures use uv channel 1.
 */
export class MaterialSet {
  private readonly cache = new Map<string, THREE.Material>();
  private readonly lightmaps = new Map<number, THREE.Texture>();
  private readonly materials: Material[] | undefined;
  private readonly materialsEx: MaterialEx[] | undefined;
  private readonly textures: Tex[];
  private readonly shading: Shading | undefined;
  constructor(materials: Material[] | undefined, materialsEx: MaterialEx[] | undefined, textures: Tex[], shading?: Shading) {
    this.materials = materials; this.materialsEx = materialsEx; this.textures = textures; this.shading = shading;
  }

  /** As ev.io's material.transparent: standard materials with alpha below 0.99. */
  isTransparent(index: number): boolean {
    const m = this.materialsEx ? (this.materialsEx[index]?.shader === 0 ? this.materialsEx[index].material as Material : undefined) : this.materials?.[index];
    return !!m && (m.colorAlpha ?? 1) < 0.99;
  }

  get(index: number, lightmapIndex: number, receive: boolean): THREE.Material {
    const key = index + ":" + lightmapIndex + ":" + (receive ? 1 : 0);
    let m = this.cache.get(key);
    if (!m) {
      const lm = lightmapIndex >= 0 ? this.lightmap(lightmapIndex) : null;
      if (this.materialsEx) m = this.materialsEx[index] ? buildMaterialEx(this.materialsEx[index], this.textures, lm, this.shading, receive) : new THREE.MeshBasicMaterial();
      else m = this.materials![index] ? buildMaterial(this.materials![index], this.textures, lm, this.shading, receive) : new THREE.MeshBasicMaterial();
      this.cache.set(key, m);
    }
    return m;
  }

  private lightmap(i: number): THREE.Texture | null {
    let t = this.lightmaps.get(i);
    if (!t) {
      const src = this.textures[i];
      if (!src) return null;
      t = src.clone();
      t.channel = 1;
      t.needsUpdate = true;
      this.lightmaps.set(i, t);
    }
    return t;
  }

  get all(): THREE.Material[] { return [...this.cache.values()]; }
}
