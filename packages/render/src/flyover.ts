// ev.io's menu background (its FlyoverController): the camera glides along the map's camera paths, one after the
// other, from each path's first node to its second. A map without paths: the middle of the map, looking north.
import * as THREE from "three/webgpu";

export interface CameraPath { nodes: { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number }; secsToNextNode: number }[] }
interface Leg { from: THREE.Vector3; to: THREE.Vector3; a: THREE.Quaternion; b: THREE.Quaternion; secs: number }

export class Flyover {
  private legs: Leg[] = [];
  private at = 0;
  private time = 0;

  constructor(paths: CameraPath[] = []) {
    const up = new THREE.Vector3(), ahead = new THREE.Vector3(), m = new THREE.Matrix4(), zero = new THREE.Vector3();
    // the file's axes to the game's: x mirrored, the camera looking the other way
    const place = (p: CameraPath["nodes"][0]) => new THREE.Vector3(-p.position.x, p.position.y, p.position.z);
    const turn = (p: CameraPath["nodes"][0]) => {
      const q = new THREE.Quaternion(p.rotation.x, p.rotation.y, p.rotation.z, p.rotation.w);
      up.set(0, 1, 0).applyQuaternion(q).x *= -1; ahead.set(0, 0, 1).applyQuaternion(q).x *= -1;
      return new THREE.Quaternion().setFromRotationMatrix(m.lookAt(zero, ahead, up));
    };
    for (const { nodes: [a, b] } of paths) if (a && b && a.secsToNextNode > 0) this.legs.push({ from: place(a), to: place(b), a: turn(a), b: turn(b), secs: a.secsToNextNode });
  }

  frame(camera: THREE.Object3D, dt: number) {
    if (!this.legs.length) { camera.position.set(0, 0, 0); camera.quaternion.identity(); return; }
    this.time += dt;
    if (this.time >= this.legs[this.at].secs) { this.time = 0; this.at = (this.at + 1) % this.legs.length; }
    const l = this.legs[this.at], t = this.time / l.secs;
    camera.position.lerpVectors(l.from, l.to, t);
    camera.quaternion.slerpQuaternions(l.a, l.b, t);
  }
}
