// Settings that make three r184 draw like ev.io's three r116.
//
// r116 had no colour management: colours, textures and the output were used as stored. r184 does the
// same with ColorManagement off, NoColorSpace textures and a linear output.
// r116 lit with "legacy" lights: directional, ambient and hemisphere irradiance and lightmaps were
// multiplied by PI in the shader; r184 dropped that, so those intensities are multiplied by PI here.
// Light probes were not scaled in r116 and are not here.
import * as THREE from "three/webgpu";

export const LEGACY_LIGHT_SCALE = Math.PI;

export function applyLegacyColour(renderer: THREE.WebGPURenderer): void {
  THREE.ColorManagement.enabled = false;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
}

/** ev.io's constants (GameConstants, client 1-7-1). */
export const GAME = {
  DEFAULT_FOV: 90,
  DEFAULT_CAMERA_FAR: 1000,
  PLAYER_HEIGHT_CAMERA: 1.8,
  PLAYER_HEIGHT_DUCKED_CAMERA: 1,
  THIRD_PERSON_CAM_DIST: 6.4,
  THIRD_PERSON_CAM_OFFSET_X: 0.7,
  THIRD_PERSON_CAM_OFFSET_Y: 1,
  TICK_LENGTH_MILLIS: 50,
} as const;
