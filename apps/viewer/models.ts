// Model bench (dev): ev.io's weapon and character models drawn with our materials, in rows, near and
// far, so their colours can be checked without a game (node tools/model-shot.ts saves a screenshot).
//   /models.html?w=4,5,6&lod=1&skin=/sites/default/files/skins/default_2.evskin&shader=<name>
import * as THREE from "three/webgpu";
import { readAnimationFile, readObjectModel, readSkinnedModel } from "../../packages/assets/src/evformat.ts";
import { buildWeaponTemplate } from "../../packages/render/src/held-weapon.ts";
import { buildCharacterTemplate, CharacterInstance } from "../../packages/render/src/character.ts";
import { applyLegacyColour, LEGACY_LIGHT_SCALE } from "../../packages/render/src/look.ts";
import { parseWeaponList } from "../../packages/world/src/weapons.ts";
import { parseColorShaders } from "../../packages/world/src/color-shaders.ts";

const q = new URLSearchParams(location.search);
const bytes = async (p: string) => new Uint8Array(await (await fetch("/ev" + new URL(p, "https://ev.io").pathname)).arrayBuffer());
const canvas = document.getElementById("view") as HTMLCanvasElement;
const out = document.getElementById("stats")!;

const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, forceWebGL: q.has("webgl") });
await renderer.init();
applyLegacyColour(renderer);
renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x6a8cad);
const sun = new THREE.DirectionalLight(0xffffff, 0.8 * LEGACY_LIGHT_SCALE);
sun.position.set(-3, 5, 4);
if (q.has("shading")) { sun.castShadow = true; renderer.shadowMap.enabled = true; if (q.get("shading") === "vsm") renderer.shadowMap.type = THREE.VSMShadowMap; if (q.has("once")) { sun.shadow.autoUpdate = false; sun.shadow.needsUpdate = true; } }
scene.add(sun, new THREE.AmbientLight(0xffffff, 0.45 * LEGACY_LIGHT_SCALE));
const camera = new THREE.PerspectiveCamera(40, canvas.clientWidth / canvas.clientHeight, 0.05, 500);
camera.position.set(0, 0, 4);

// ?every=1: build every player and weapon skin of ev.io's list, and report those that fail
if (q.has("every")) {
  const list = (await (await fetch("/ev/all-skins")).json()) as Record<string, string>[];
  const anim = readAnimationFile(await bytes("/sites/default/files/animations/male_2.evanim"));
  const fails: string[] = [];
  let ok = 0;
  for (const s of list) {
    const file = s.type === "Player Skin" ? s.field_skin : s.type === "Weapon Skin" ? s.field_model : "";
    if (!file) continue;
    try {
      if (s.type === "Player Skin") { const t = await buildCharacterTemplate(readSkinnedModel(await bytes(file)), anim); new CharacterInstance(t, false); }
      else await buildWeaponTemplate(readObjectModel(await bytes(file)));
      ok++;
    } catch (e) { fails.push(`${s.type} ${s.title} ${file}: ${String(e).slice(0, 160)}`); }
  }
  out.textContent = `${ok} built, ${fails.length} failed\n` + fails.join("\n");
  (window as any).__ready = true;
  throw new Error("done");
}
const weapons = parseWeaponList(await (await fetch("/weapons.json")).json());
const ids = (q.get("w") ?? "4,5,6,7,8,9,281,282,283,336,701").split(",").map(Number);
const shaders = q.get("shader") ? parseColorShaders(await (await fetch("/ev/all-skins")).json()) : null;
const shader = shaders?.get(q.get("shader")!);
const lines: string[] = [backendName()];
// each weapon: a column; rows: full model near, LOD near, LOD far (small on screen)
const rows = [{ lod: false, z: 0, y: 1.1 }, { lod: true, z: 0, y: 0 }, { lod: true, z: -40, y: -1.1 }];
for (const [col, id] of ids.entries()) {
  const w = weapons[id];
  if (!w) { lines.push(id + ": not in the list"); continue; }
  for (const r of rows) {
    const t = await buildWeaponTemplate(readObjectModel(await bytes(r.lod ? w.lod : w.model)), q.has("shading") ? { main: sun, inverseStrength: 0.5, facingCut: false } : undefined, shader);
    if (q.has("instanced") && r.lod) {
      // as the map's pickups: instanced meshes sharing the template's materials, drawn too
      t.object.updateMatrixWorld(true);
      t.object.traverse((m) => {
        const src = m as THREE.Mesh;
        if (!src.isMesh) return;
        const im = new THREE.InstancedMesh(src.geometry, src.material, 1);
        im.setMatrixAt(0, new THREE.Matrix4().makeTranslation((col - (ids.length - 1) / 2) * 0.75, -0.9, 0.5).multiply(src.matrixWorld));
        scene.add(im);
      });
    }
    const o = t.object.clone();
    const x = (col - (ids.length - 1) / 2) * 0.75;
    const k = r.z ? (4 - r.z) / 4 : 1;
    o.position.set(x * k, r.y * k, r.z);
    o.rotation.y = Math.PI / 2;
    o.scale.multiplyScalar(r.z ? 1 : 0.9);
    scene.add(o);
  }
  lines.push(`${id} ${w.lod.split("/").pop()}`);
}
if (q.get("skin")) {
  const t = await buildCharacterTemplate(readSkinnedModel(await bytes(q.get("skin")!)), readAnimationFile(await bytes("/sites/default/files/animations/male_2.evanim")));
  const c = new CharacterInstance(t, false);
  c.object.position.set(0, -2.6, -2);
  scene.add(c.object);
}
out.textContent = lines.join("\n");
renderer.setAnimationLoop(() => renderer.render(scene, camera));
(window as any).__ready = true;
function backendName() { return (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? "WebGPU" : "WebGL 2"; }
