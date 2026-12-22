// Settings that make three r184 draw like ev.io's three r116.
//
// r116 had no colour management: colours, textures and the output were used as stored. r184 does the
// same with ColorManagement off, NoColorSpace textures and a linear output.
// r116 lit with "legacy" lights: directional, ambient and hemisphere irradiance and lightmaps were
// multiplied by PI in the shader; r184 dropped that, so those intensities are multiplied by PI here.
// Light probes were not scaled in r116 and are not here.
import * as THREE from "three/webgpu";
import { EYE_HEIGHT, EYE_HEIGHT_DUCKED } from "./eye.ts";

export const LEGACY_LIGHT_SCALE = Math.PI;

/**
 * Layers. ev.io draws its shadow map once, when the map is added (GameRenderer: updateShadows()),
 * before any player model exists: players and what they hold are never in it. Ours is drawn at map
 * load too, but players may already be there, and three draws shadow receivers into VSM maps. So
 * players and their weapons live on their own layer, which the shadow camera does not see.
 * SHADOW_MARK: r184 replaces a shadow camera's layers by the view camera's when it only has layer 0;
 * a second, unused layer keeps them.
 */
export const LAYER = { WORLD: 0, PLAYERS: 1, SHADOW_MARK: 31 } as const;
export function setLayer(o: { traverse(f: (o: { layers: { set(n: number): void } }) => void): void }, layer: number) { o.traverse((x) => x.layers.set(layer)); }

export function applyLegacyColour(renderer: THREE.WebGPURenderer): void {
  THREE.ColorManagement.enabled = false;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
}

/** ev.io's constants (GameConstants, client 1-7-1). */
export const GAME = {
  DEFAULT_FOV: 90,
  DEFAULT_CAMERA_FAR: 1000,
  PLAYER_HEIGHT_CAMERA: EYE_HEIGHT,
  PLAYER_HEIGHT_DUCKED_CAMERA: EYE_HEIGHT_DUCKED,
  THIRD_PERSON_CAM_DIST: 6.4,
  THIRD_PERSON_CAM_OFFSET_X: 0.7,
  THIRD_PERSON_CAM_OFFSET_Y: 1,
  TICK_LENGTH_MILLIS: 50,
  PLAYER_RADIUS: 0.897,
  PLAYER_HEIGHT: 2.86,
  /** ev.io's public folder for this build (pubDirPrefix): data/*.evobj, img/*.png */
  PUBLIC_DIR: "/dist/1-7-1/public/",
} as const;
