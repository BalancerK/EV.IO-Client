// ev.io's battle royale zone wall (ZoneRenderer): an open 64-sided cylinder, radius the zone's and
// 1200 high, centred on the zone at y 0 (so it shows from y −600 to 600, fading out over the top
// quarter of its upper half: smoothstep(.5, .25, y)). A moving noise field (fieldFn, u_time = 0.1 ×
// the local tick) sets its opacity between 0.4 and 1; it fogs like the map with ev.io's battle royale
// density 8e-4 to the far plane (ev.io never restores the map's own fog, so this never changes). Drawn first
// (renderOrder −500), both sides, no depth writes.
import * as THREE from "three/webgpu";
import { Fn, abs, clamp, dot, exp, float, max, mix, positionLocal, positionView, positionWorld, sin, smoothstep, uniform, vec3, vec4 } from "three/tsl";
import { LAYER } from "./look.ts";

const MIN_ALPHA = 0.4, MAX_ALPHA = 1, FOG_DENSITY = 8e-4, SMOOTH_LAST_PERCENT = 0.4, FIELD_SCALE = 0.1;

// ev.io's s() and fieldFn(), as in its shader
const s4 = (v: any): any => sin(v.mul(6.2832)).mul(0.25).add(0.25);
const fieldFn = Fn(([v0]: [any]) => {
  const z = dot(s4(v0.mul(0.15).add(s4(v0.ywzx.mul(0.075)))), vec4(0.4));
  const v1 = v0.mul(1.6).sub(vec4(z));
  const v2 = vec4(v1.x, v1.y.add(v1.z).mul(0.8), v1.z.sub(v1.y).mul(0.8), v1.w);
  const v3 = vec4(v2.x.add(v2.z).mul(0.7), v2.y, v2.z.sub(v2.x).mul(0.7), v2.w);
  const v4 = vec4(v3.x, v3.y, v3.z.add(v3.w).mul(0.6), v3.w.sub(v3.z).mul(0.6));
  const z2 = z.add(dot(s4(v4.mul(0.2).add(s4(v4.ywzx.mul(0.12)))), vec4(0.2)));
  return abs(z2.sub(0.5)).mul(1.9).add(float(1).sub(abs(sin(z2.mul(9)))).mul(0.05));
});

export class ZoneWall {
  readonly mesh: THREE.Mesh;
  private readonly time = uniform(0);
  private readonly color = uniform(new THREE.Color(10617087));
  private readonly fogColor = uniform(new THREE.Color(1, 1, 1));
  private readonly far = uniform(3000);

  constructor() {
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false, fog: false });
    const t = this.time;
    const field = float(1).sub(clamp(fieldFn(vec4(positionWorld.sub(vec3(0, t, 0)).mul(FIELD_SCALE), t)), 0, 1));
    const heightAlpha = smoothstep(0.5, 0.25, positionLocal.y);
    m.opacityNode = heightAlpha.mul(float(MIN_ALPHA).add(field.mul(MAX_ALPHA - MIN_ALPHA)));
    const depth = positionView.z.negate();
    const lastMile = clamp(depth.div(this.far), SMOOTH_LAST_PERCENT, 1).sub(SMOOTH_LAST_PERCENT).div(1 - SMOOTH_LAST_PERCENT);
    const exp2 = float(1).sub(exp(depth.mul(depth).mul(-FOG_DENSITY * FOG_DENSITY)));
    m.colorNode = mix(this.color, this.fogColor, max(lastMile, exp2));
    this.mesh = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 64, 1, true), m);
    this.mesh.name = "zone wall";
    this.mesh.renderOrder = -500;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.layers.set(LAYER.PLAYERS);
  }

  /** The map's fog colour (ev.io's scene fog). */
  setFog(c: THREE.Color) { this.fogColor.value.copy(c); }

  /** Every frame: the zone now (centre x, z, radius), or null to hide it; tickExact: the local tick. */
  frame(zone: [number, number, number] | null, color: number, tickExact: number, far: number) {
    this.mesh.visible = !!zone;
    if (!zone) return;
    this.mesh.position.set(zone[0], 0, zone[1]);
    this.mesh.scale.set(zone[2], 1200, zone[2]);
    this.time.value = 0.1 * tickExact;
    this.color.value.setHex(color);
    this.far.value = far;
  }
}
