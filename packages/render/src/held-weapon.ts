// Weapons in players' hands (ev.io: ObjectModel + PlayerAnimationController.setWeaponModel).
// The .evobj is built like any static model (mirrored on X, parts merged by material), with the
// characters' shading (the map's shadow strength, no facing cut). As in ev.io's buildThreeModel, a
// part casts and receives shadows when its node has feature 16 and its materials are opaque. In hand, the
// model is parented to the bone named by the file's playerBindParent, and its transform is the file's
// playerBind position, rotation and scale (which replace the model's own, mirror included).
import * as THREE from "three/webgpu";
import type { ObjectModel } from "../../assets/src/evformat.ts";
import { MaterialSet, type Shading } from "./materials.ts";
import { buildStaticModel } from "./static-model.ts";
import { applyColorShader, objectMeshOrder, type ColorShader } from "../../world/src/color-shaders.ts";
import { decodeTextures } from "./textures.ts";

export interface WeaponTemplate { object: THREE.Object3D; file: ObjectModel }

export async function buildWeaponTemplate(file: ObjectModel, shading?: Shading, shader?: ColorShader): Promise<WeaponTemplate> {
  if (shader) {
    // ev.io's colour shader, applied to the material data (see world/color-shaders.ts)
    const order = objectMeshOrder(file.rootObject, file.meshes);
    file = file.materialsEx ? { ...file, materialsEx: applyColorShader(file.materialsEx, order, shader) } : { ...file, materials: applyColorShader(file.materials!, order, shader) };
  }
  const textures = await decodeTextures(file.textures);
  const materials = new MaterialSet(file.materials, file.materialsEx, textures, shading ? { ...shading, facingCut: false, roughness: false } : undefined);
  // shadows only with the map's shading (none in hand: worker.ts weaponTemplate)
  return { object: buildStaticModel(file.rootObject, file.meshes, materials, !!shading).object, file };
}

/**
 * Puts a copy of the weapon in the character's hand; null when the model has no bind or the bone is
 * missing. defaultSword: ev.io's sword without a sword skin sits a little further (+.1, +.06, -.02).
 */
export function attachWeapon(character: THREE.Object3D, t: WeaponTemplate, defaultSword = false): THREE.Object3D | null {
  const f = t.file;
  if (!f.playerBindParent || !f.playerBindPos || !f.playerBindRot || !f.playerBindScale) return null;
  const bone = character.getObjectByName(f.playerBindParent);
  if (!bone) return null;
  const w = t.object.clone(true);
  w.position.set(f.playerBindPos.x, f.playerBindPos.y, f.playerBindPos.z);
  w.quaternion.set(f.playerBindRot.x, f.playerBindRot.y, f.playerBindRot.z, f.playerBindRot.w);
  w.scale.set(f.playerBindScale.x, f.playerBindScale.y, f.playerBindScale.z);
  if (defaultSword) { w.position.x += 0.1; w.position.y += 0.06; w.position.z -= 0.02; }
  bone.add(w);
  return w;
}
