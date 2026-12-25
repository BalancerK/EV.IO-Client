// An .evmap -> what the scene needs: the model, lights, fog, sky and far plane (ev.io: the map's
// buildSceneObjects, GradientSkybox and HackFogExpSmooth).
import * as THREE from "three/webgpu";
import { cameraProjectionMatrix, clamp, color, densityFogFactor, float, fog, max, mix, modelViewMatrix, normalize, positionLocal, positionView, shadow, uniform, vec4 } from "three/tsl";
import type { MapFile } from "../../assets/src/evformat.ts";
import { MaterialSet, type Shading } from "./materials.ts";
import { buildStaticModel, depthModel, PieceCuller, type StaticModelStats } from "./static-model.ts";
import { decodeCubeTexture, decodeTextures } from "./textures.ts";
import { GAME, LEGACY_LIGHT_SCALE, LAYER } from "./look.ts";

export interface MapScene {
  model: THREE.Group;
  /** The map depth-only, to be drawn first (static-model.ts depthModel). */
  depth: THREE.Mesh | null;
  lights: THREE.Light[];
  fogNode: any | null;
  /** ev.io's battle royale view: its own fog density and far plane for the whole match (it never goes back: ENABLE_FOG_BR is off). */
  setBattleRoyale(on: boolean): { far: number; near: number };
  sky: THREE.Mesh | null;
  background: THREE.CubeTexture | null;
  far: number;
  near: number;
  stats: StaticModelStats & { textures: number; lights: number; texturesMs: number; modelMs: number };
  /** Shadow context for other models in this map (characters). */
  shading: Shading;
  /** Before each frame: which of the map's pieces are in view (nothing in a map moves, so their places are worked out once). */
  cull(planes: THREE.Plane[], eye: THREE.Vector3, all?: boolean): void;
  /** After each frame: once the shadow map is drawn, frees what only drawing it needed (three images of four). */
  trimShadow(): void;
  /** Shadows switched on again: three ends a light's shadow object when they go off. */
  redrawShadow(): void;
  /** Frees everything this map put on the graphics card (the advert images, kept for the next map, stay). */
  dispose(): void;
}

/** GameConstants.PRE_GAME_BR_FAR_PLANE and PRE_GAME_BR_FOG_DENSITY */
const BR_FAR = 3000, BR_FOG_DENSITY = 8e-4;

export interface MapSceneOptions { shadows: boolean; /** the map drawn depth-only first (on if not given) */ depthFirst?: boolean; maxShadowMapSize: number }

/** A map's images, decoded (most of a map's build time). Needs no renderer: can run while it starts. */
export interface MapImages { textures: (THREE.Texture | null)[]; background: THREE.CubeTexture | null; ms: number }
export async function decodeMapImages(map: MapFile): Promise<MapImages> {
  const t0 = performance.now();
  // Skybox faces are not material textures; ev.io leaves them out of the texture list it loads.
  const sky = map.skybox && map.skybox.leftIndex >= 0
    ? [map.skybox.leftIndex, map.skybox.rightIndex, map.skybox.upIndex, map.skybox.downIndex, map.skybox.frontIndex, map.skybox.backIndex]
    : [];
  const [textures, background] = await Promise.all([
    decodeTextures(map.textures.map((t, i) => (sky.includes(i) ? { format: t.format, bytes: new Uint8Array(0) } : t))),
    sky.length ? decodeCubeTexture(sky.map((i) => map.textures[i])).catch(() => null) : Promise.resolve(null),
  ]);
  return { textures, background, ms: Math.round(performance.now() - t0) };
}

// TSL expressions whose types @types/three cannot express (untyped operator nodes, unions too large
// for TypeScript); type-only, the shader is the same.
type TslAny = any;
export async function buildMapScene(map: MapFile, options: MapSceneOptions, images?: MapImages): Promise<MapScene> {
  const { textures, background, ms: texturesMs } = images ?? (await decodeMapImages(map));

  const lights: THREE.Light[] = [];
  let shadowCasters = 0, shadowStrength = 1;
  let main: THREE.DirectionalLight | null = null, shadowNode: any = null, trimmed = false;
  const newShadowNode = (l: THREE.DirectionalLight) => { shadowNode = shadow(l as TslAny); (l.shadow as TslAny).shadowNode = shadowNode; l.shadow.needsUpdate = true; trimmed = false; };
  for (const l of map.directionalLights) {
    const d = new THREE.DirectionalLight(new THREE.Color(l.color.r, l.color.g, l.color.b), l.intensity * LEGACY_LIGHT_SCALE);
    if (l.features & 1 && ++shadowCasters === 1) {
      const p = map.shadowSettings.position, ss = map.shadowSettings;
      d.position.set(-p.x, p.y, p.z);
      d.target.position.set(-p.x - l.direction.x, p.y + l.direction.y, p.z + l.direction.z);
      // ev.io: VSM, drawn once (the map does not move), up to 4096², bias -3e-4, radius 5
      d.castShadow = true;
      const size = Math.min(4096, options.maxShadowMapSize);
      d.shadow.mapSize.set(size, size);
      d.shadow.camera.near = 0.5; d.shadow.camera.far = ss.far;
      d.shadow.camera.left = -ss.halfWidth; d.shadow.camera.right = ss.halfWidth;
      d.shadow.camera.top = ss.halfHeight; d.shadow.camera.bottom = -ss.halfHeight;
      // ev.io's bias is -3e-4. r184 keeps the VSM moments in half floats (r116: 16-bit fixed point),
      // whose rounding near depth 0.5 (~5e-4, twice: one per blur pass) is more than that bias and
      // speckles lit surfaces; -1e-3 covers it.
      d.shadow.bias = -1e-3; d.shadow.radius = 5;
      d.shadow.autoUpdate = false; d.shadow.needsUpdate = true;
      // (made here, as three would: its first blur's image is reachable only through it)
      newShadowNode(d);
      d.shadow.camera.layers.set(LAYER.WORLD); d.shadow.camera.layers.enable(LAYER.SHADOW_MARK); // the map only (see LAYER)
      if (l.features & 2) shadowStrength = l.shadowStrength;
      main = d;
    } else if (l.features & 1) {
      continue; // ev.io disables a second shadow-casting light
    } else {
      d.position.set(l.direction.x, -l.direction.y, -l.direction.z); // -direction, mirrored on X
      d.target.position.set(0, 0, 0);
    }
    lights.push(d);
  }
  // With shadows off ev.io still has the patched shader for the main light (no mesh receives):
  // the facing cut and shadow strength still apply, through the lighting model.
  const shading: Shading = { main, inverseStrength: 1 - shadowStrength, facingCut: true, roughness: !!(map.featuresExt & 16) };
  if (main && !options.shadows) main.castShadow = false;
  const materials = new MaterialSet(map.materials, map.materialsEx, textures, shading);
  const t2 = performance.now();
  const { object, stats } = buildStaticModel(map.rootObject, map.meshes, materials, options.shadows, true);
  const t3 = performance.now();
  if (map.features & 2 && map.lightProbes?.length) {
    // Every probe has coefficients (1,1,1) and three sums probes, so they add up to one probe.
    const sh = new THREE.SphericalHarmonics3();
    for (const c of sh.coefficients) c.set(map.lightProbes.length, map.lightProbes.length, map.lightProbes.length);
    lights.push(new THREE.LightProbe(sh, 1));
  }
  if (map.features & 1) {
    const s = map.hemisphereSkyColor!, g = map.hemisphereGroundColor!;
    lights.push(new THREE.HemisphereLight(new THREE.Color(s.r, s.g, s.b), new THREE.Color(g.r, g.g, g.b), map.hemisphereIntensity! * LEGACY_LIGHT_SCALE));
  }

  const sky = map.gradientSkybox ? gradientSky(map.gradientSkybox) : null;
  // What the map made, noted now: later parts are taken out of it (battle royale's ship) and billboards
  // get images that outlive it
  const meshes = new Set<THREE.Mesh>(), ownTextures = new Set<THREE.Texture>(textures.filter((t) => !!t));
  for (const root of [object, sky]) root?.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.add(o as THREE.Mesh); });
  for (const m of materials.all) for (const v of Object.values(m)) if ((v as THREE.Texture | null)?.isTexture) ownTextures.add(v as THREE.Texture);
  if (background) ownTextures.add(background);
  // 4096²: a colour image nothing reads, the depth, and two blur passes, 64 MB each; receivers read only
  // the second pass. three makes the others again if the shadow is ever drawn again.
  const trimShadow = () => {
    const s = main?.shadow;
    if (!s) return;
    if (s.needsUpdate) { trimmed = false; return; }
    if (trimmed || !shadowNode?.shadowMap || !shadowNode.vsmShadowMapVertical) return;
    trimmed = true;
    shadowNode.shadowMap.dispose(); shadowNode.vsmShadowMapVertical.dispose();
  };
  let depth: THREE.Mesh | null = null;
  if (options.depthFirst !== false) { object.updateMatrixWorld(true); depth = depthModel(object); }
  let culler: PieceCuller | null = null;
  const cull = (planes: THREE.Plane[], eye: THREE.Vector3, all = false) => (culler ??= new PieceCuller(depth ? [object, depth] : [object])).frame(planes, eye, all || (!!main?.castShadow && main.shadow.needsUpdate));
  const dispose = () => {
    const mats = new Set<THREE.Material>(materials.all);
    if (depth) meshes.add(depth);
    for (const m of meshes) {
      for (const x of Array.isArray(m.material) ? m.material : [m.material]) mats.add(x);
      m.geometry.dispose();
      (m as unknown as { dispose?: () => void }).dispose?.(); // instanced and batched meshes: their own buffers
    }
    for (const m of mats) m.dispose();
    for (const t of ownTextures) t.dispose();
    // the decoded pictures themselves (shared by a texture's clones, so after all of them)
    for (const t of ownTextures) for (const i of [t.image].flat()) (i as Partial<ImageBitmap> | null)?.close?.();
    for (const l of lights) l.dispose(); // with its shadow maps
  };

  const far = map.featuresExt & 8 && map.cameraFarPlane ? map.cameraFarPlane : GAME.DEFAULT_CAMERA_FAR;
  // ev.io's fog: max(exp2 fog, a linear ramp over the last 30% before the far plane).
  const fogFar = uniform(far), fogDensity = uniform(map.fogDensity);
  let fogNode = null;
  if (map.fogDensity > 1e-9) {
    const depth = positionView.z.negate();
    const lastMile = clamp(depth.div(fogFar), 0.7, 1).sub(0.7).div(0.3);
    fogNode = fog(uniform(new THREE.Color(map.fogColor.r, map.fogColor.g, map.fogColor.b)), // (uniforms, not numbers in the shader: maps then share shaders)
      max(lastMile, densityFogFactor(fogDensity as TslAny)));
  }

  return {
    setBattleRoyale(on) {
      fogFar.value = on ? BR_FAR : far; fogDensity.value = on ? BR_FOG_DENSITY : map.fogDensity;
      return { far: fogFar.value, near: fogFar.value / 1e4 };
    },
    shading, dispose, cull, trimShadow, redrawShadow() { if (main && shadowNode) newShadowNode(main); },
    model: object, depth, lights, fogNode, sky, background, far, near: far / 1e4,
    stats: { ...stats, textures: textures.filter(Boolean).length, lights: lights.length, texturesMs, modelMs: Math.round(t3 - t2) },
  };
}

/** A box around the camera drawn at the far plane, coloured by direction (ev.io: GradientSkybox). */
function gradientSky(g: NonNullable<MapFile["gradientSkybox"]>): THREE.Mesh {
  const top = uniform(new THREE.Color(g.top.r, g.top.g, g.top.b));
  const horizon = uniform(new THREE.Color(g.horizon.r, g.horizon.g, g.horizon.b));
  const bottom = uniform(new THREE.Color(g.bottom.r, g.bottom.g, g.bottom.b));
  const m = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, depthTest: true, fog: false });
  const t = normalize(positionLocal).y;
  const below = mix(horizon, bottom, t.negate()), above = mix(horizon, top, t);
  m.colorNode = (t.lessThan(0) as TslAny).select(below, above);
  // gl_Position = clip.xyww: the sky sits on the far plane whatever the box size.
  const clip = cameraProjectionMatrix.mul(modelViewMatrix).mul(vec4(positionLocal, 1));
  m.vertexNode = vec4(clip.x, clip.y, clip.w, clip.w);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m);
  box.renderOrder = 1000;
  box.frustumCulled = false;
  return box;
}
