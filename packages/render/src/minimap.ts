// ev.io's minimap (modes with minimap: battle royale at zoom 3, search and destroy at zoom 2). Once a
// map is drawn, ev.io renders it from straight above into a square texture (an orthographic camera
// 2100 up, half-width |battleRoyaleCircle.xz| + its radius, min(4096, zoom × width) pixels, no fog).
// Every frame it draws a 150 px square 85 px in from the top right corner (held X: the whole map,
// 75% of the screen's height, in the middle) with its shader: the map turned with our yaw, outside the
// zone tinted purple, the next zone's white ring, a yellow arrow for us and green ones for teammates.
// ev.io's search and destroy shows pictures there instead of arrows: the team's avatars (from ev.io's
// page; an arrow while one is not in), ours with a pulsing cyan glow around it, the bomb
// for whoever carries it and, for the attackers, where it lies, and a skull for a dead teammate: 1/16 of
// the map wide (1/32 on the full one), turning with the map.
import * as THREE from "three/webgpu";
import { abs, clamp, sin,  dot, float, length, max, min, mix, sign, smoothstep, sqrt, texture, uniform, uniformArray, uv, vec2, vec3 } from "three/tsl";
import { LAYER } from "./look.ts";

const SIZE = 150, MAX_ALLIES = 12, MAX_MARKS = 12;
/** id: whose avatar; me: ours (the glow around it) */
export interface MapMark { x: number; z: number; kind: "bomb" | "skull" | "avatar"; id?: string; me?: boolean }
/** the glow reaches a third of a picture's side out of it */
const GLOW = 5 / 3;
/** ev.io's arrow distance function (its shader's, scale 40, q = (0.4, −1)) at p, in map units */
function arrowDistance(p0: any): any {
  const q = vec2(0.4, -1);
  const p = vec2(abs(p0.x), p0.y.sub(0.5));
  const a = p.sub(q.mul(clamp(dot(p, q).div(dot(q, q)), 0, 1)));
  const b = p.sub(q.mul(vec2(clamp(p.x.div(0.4), 0, 1), 1)));
  const d = min(dot(a, a), dot(b, b));
  const s = max(p.x.mul(q.y).sub(p.y.mul(q.x)).negate(), p.y.sub(q.y).negate());
  return sqrt(d).mul(sign(s)).div(40);
}

export class Minimap {
  readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(0, 1, 1, 0, -1, 1);
  private readonly mesh: THREE.Mesh;
  private target: THREE.RenderTarget | null = null;
  private readonly map = texture(new THREE.Texture());
  private readonly u = {
    full: uniform(0), invZoom: uniform(1 / 3), invSize: uniform(1 / 1000), enableCircle: uniform(0),
    player: uniform(new THREE.Vector4()), cur: uniform(new THREE.Vector3(0.5, 0.5, 10)), next: uniform(new THREE.Vector3(0.5, 0.5, 10)),
    showMe: uniform(1), tick: uniform(0), count: uniform(0), allies: uniformArray(Array.from({ length: MAX_ALLIES }, () => new THREE.Vector4())),
  };
  private readonly marks: THREE.Mesh[] = [];
  private readonly markMaterials: Record<"bomb" | "skull", THREE.MeshBasicNodeMaterial | null> = { bomb: null, skull: null };
  private readonly avatars = new Map<string, THREE.MeshBasicNodeMaterial>();
  private readonly glow: THREE.Mesh;
  private markList: MapMark[] = [];
  private readonly me = [0, 0, 0];
  /** the map the texture is of ("" none) */
  builtFor = "";

  constructor() {
    const { full, invZoom, invSize, enableCircle, player, cur, next, showMe, tick, count, allies } = this.u as any;
    const aa = float(1 / SIZE);
    // ev.io's vertex stage, per pixel (it is linear in uv): where the pixel is on the map, and the player
    const pUv = uv().sub(0.5);
    const sc = player.zw.mul(invZoom);
    const turned = (v: any) => vec2(sc.y.mul(v.x).sub(sc.x.mul(v.y)), sc.x.mul(v.x).add(sc.y.mul(v.y)));
    const playerUvFull = player.xy.mul(invSize).add(0.5);
    const mapUv = mix(turned(pUv).add(0.5).add(player.xy.mul(invSize)), uv(), full);
    // (a rendered picture's first row is its top one here, ev.io's its bottom one: without the turn the map is upside down)
    let color: any = this.map.sample(vec2(mapUv.x, float(1).sub(mapUv.y))).rgb;
    // outside the zone: ev.io adds 0.5 × (162, 0, 255) (unnormalised: red and blue saturate)
    const outside = smoothstep(cur.z, cur.z.add(aa), length(cur.xy.sub(mapUv)));
    const dn = length(next.xy.sub(mapUv));
    const ring = smoothstep(next.z.sub(aa), next.z, dn).mul(smoothstep(next.z.add(aa), next.z, dn));
    color = color.add(vec3(81, 0, 127.5).mul(outside).add(vec3(ring)).mul(enableCircle));
    // our arrow: still and pointing up on the small map; turned with our yaw on the full one
    const rel = mapUv.sub(playerUvFull);
    const pFull = vec2(player.w.mul(rel.x).add(player.z.mul(rel.y)), player.z.negate().mul(rel.x).add(player.w.mul(rel.y))).mul(1.5);
    const p = mix(pUv, pFull, full).mul(40);
    const draw = (c: any, p: any, inner: any) => {
      const dist = arrowDistance(p);
      const arrow = mix(inner, vec3(0.1, 0.1, 0), smoothstep(0, aa, dist));
      return mix(arrow, c, smoothstep(0.01, aa.add(0.01), dist));
    };
    color = mix(color, draw(color, p, vec3(1, 1, 0)), showMe);
    // teammates: (x, −z, sin yaw, cos yaw), as ev.io's u_allies
    for (let i = 0; i < MAX_ALLIES; i++) {
      const a = allies.element(i);
      const small = turned(pUv).add(player.xy.sub(a.xy).mul(invSize));
      const big = mapUv.sub(a.xy.mul(invSize).add(0.5));
      const v = mix(small.mul(3), big.mul(1.5), full);
      const q = vec2(a.w.mul(v.x).add(a.z.mul(v.y)), a.z.negate().mul(v.x).add(a.w.mul(v.y))).mul(40);
      const shown = float(i).lessThan(count);
      color = mix(color, draw(color, q, vec3(0, 1, 0)), shown.select(1, 0));
    }
    const m = new THREE.MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, transparent: true, fog: false });
    m.colorNode = color;
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), m);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    // ev.io's glow around our own picture: fading out from its edge, pulsing with the ticks
    const outer: any = max(abs(uv().sub(0.5).mul(GLOW)).sub(0.5), 0), far = length(outer);
    const w: any = max(float(1).sub(far.mul(3)), 0).mul(sin(tick.mul(0.25)).mul(0.1).add(0.45));
    const g = new THREE.MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, transparent: true, fog: false });
    g.colorNode = vec3(w, 1, 1); g.opacityNode = far.greaterThan(0).select(w, 0);
    this.glow = new THREE.Mesh(this.mesh.geometry, g);
    this.glow.frustumCulled = false; this.glow.renderOrder = 1; this.glow.visible = false;
    this.scene.add(this.glow);
    this.scene.visible = false;
  }

  /** The pictures for the bomb and a dead teammate. */
  setMark(kind: "bomb" | "skull", map: THREE.Texture) { this.markMaterials[kind] = this.picture(map); }
  private picture(map: THREE.Texture) { return new THREE.MeshBasicNodeMaterial({ map, transparent: true, depthTest: false, depthWrite: false, fog: false }); }
  /** The players' avatars: new ones by player id; the others not in present are let go. */
  setAvatars(present: string[], added: { id: string; map: THREE.Texture }[]) {
    const drop = (id: string) => { const m = this.avatars.get(id); if (m) { m.map?.dispose(); m.dispose(); this.avatars.delete(id); } };
    for (const id of [...this.avatars.keys()]) if (!present.includes(id)) drop(id);
    for (const a of added) { drop(a.id); this.avatars.set(a.id, this.picture(a.map)); }
  }
  hasAvatar(id: string): boolean { return this.avatars.has(id); }
  /** Places the pictures (in render(), once the square's size is known). */
  private placeMarks(size: number, x: number, y: number, full: boolean) {
    const inv = this.u.invSize.value, zoom = 1 / this.u.invZoom.value, scale = full ? size : size * zoom, side = scale / (full ? 32 : 16);
    const sin = Math.sin(this.me[2]), cos = Math.cos(this.me[2]);
    let n = 0;
    this.glow.visible = false;
    for (const m of this.markList) {
      const mat = m.kind === "avatar" ? this.avatars.get(m.id!) : this.markMaterials[m.kind];
      if (!mat || n === MAX_MARKS) continue;
      // on the map (north up), from its middle or from us; then turned with our yaw on the small one
      const dx = (m.x - (full ? 0 : this.me[0])) * inv * scale, dy = (-m.z + (full ? 0 : this.me[1])) * inv * scale;
      const px = full ? dx : dx * cos + dy * sin, py = full ? dy : -dx * sin + dy * cos;
      if (Math.abs(px) > (size - side) / 2 || Math.abs(py) > (size - side) / 2) continue;
      const mesh = this.marks[n] ??= new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      if (!mesh.parent) { mesh.frustumCulled = false; mesh.renderOrder = 1; this.scene.add(mesh); }
      mesh.material = mat; mesh.visible = true;
      mesh.scale.setScalar(side); mesh.position.set(x + px, y + py, 0); mesh.rotation.z = full ? 0 : -this.me[2];
      if (m.me) { this.glow.visible = true; this.glow.scale.setScalar(side * GLOW); this.glow.position.copy(mesh.position); this.glow.rotation.z = mesh.rotation.z; }
      n++;
    }
    for (; n < this.marks.length; n++) this.marks[n].visible = false;
  }

  /**
   * Renders the map from above into the texture (ev.io: once, when the map's textures are in).
   * circle: the map's battleRoyaleCircle (x, y, z, radius); zoom: pixels per metre; enableCircle: zones.
   */
  build(renderer: THREE.WebGPURenderer, world: THREE.Scene, name: string, circle: { x: number; z: number; w: number }, zoom: number, enableCircle: boolean, background: THREE.Color, hide: THREE.Object3D[]) {
    const half = Math.sqrt(circle.x * circle.x + circle.z * circle.z) + circle.w, size = 2 * half;
    const px = Math.max(16, Math.min(4096, Math.round(zoom * size)));
    const cam = new THREE.OrthographicCamera(-half, half, half, -half, 0, 2200);
    cam.position.set(0, 2100, 0); cam.rotation.set(-Math.PI / 2, 0, 0); cam.layers.set(LAYER.WORLD); cam.updateMatrixWorld();
    this.target?.dispose();
    this.target = new THREE.RenderTarget(px, px);
    const fog = world.fogNode, bg = world.background, shown = hide.map((o) => o.visible);
    world.fogNode = null; world.background = background; hide.forEach((o) => (o.visible = false));
    renderer.setRenderTarget(this.target);
    renderer.render(world, cam);
    renderer.setRenderTarget(null);
    world.fogNode = fog; world.background = bg; hide.forEach((o, i) => (o.visible = shown[i]));
    this.map.value = this.target.texture;
    this.u.invZoom.value = 1 / zoom; this.u.invSize.value = 1 / size; this.u.enableCircle.value = enableCircle ? 1 : 0;
    this.builtFor = name;
  }

  /**
   * Every frame. show: the mode has a minimap and we play (joinState 1-3); at: our x, z and yaw; zone,
   * next: the zone now and where it goes (x, z, radius), if any; allies: teammates' x, z, yaw.
   */
  frame(show: boolean, at: [number, number, number], zone: [number, number, number] | null, next: [number, number, number] | null, allies: [number, number, number][], full: boolean, marks: MapMark[] = [], tick = 0) {
    this.scene.visible = show && !!this.target;
    if (!this.scene.visible) return;
    this.markList = marks; this.me[0] = at[0]; this.me[1] = at[1]; this.me[2] = at[2];
    const u = this.u, inv = u.invSize.value;
    u.showMe.value = marks.some((m) => m.me) ? 0 : 1; u.tick.value = tick % 100000;
    u.player.value.set(at[0], -at[1], Math.sin(at[2]), Math.cos(at[2]));
    if (zone) u.cur.value.set(0.5 + zone[0] * inv, 0.5 - zone[1] * inv, zone[2] * inv);
    if (next) u.next.value.set(0.5 + next[0] * inv, 0.5 - next[1] * inv, next[2] * inv);
    u.full.value = full ? 1 : 0;
    const n = Math.min(allies.length, MAX_ALLIES);
    u.count.value = n;
    for (let i = 0; i < n; i++) (u.allies.array[i] as THREE.Vector4).set(allies[i][0], -allies[i][1], Math.sin(allies[i][2]), Math.cos(allies[i][2]));
  }

  /** (checks) where the map is drawn for: x, -z, sin and cos of the yaw; pixels a metre, the map's width */
  debug() { return { player: this.u.player.value.toArray(), zoom: 1 / this.u.invZoom.value, size: 1 / this.u.invSize.value }; }
  /** Draws the square over the frame (after the scene and the gun); w, h: the canvas in CSS pixels. */
  render(renderer: THREE.WebGPURenderer, w: number, h: number) {
    if (!this.scene.visible) return;
    const c = this.camera;
    if (c.right !== w || c.top !== h) { c.left = 0; c.right = w; c.bottom = 0; c.top = h; c.updateProjectionMatrix(); }
    if (this.u.full.value) { this.mesh.scale.setScalar(0.75 * h); this.mesh.position.set(w / 2, h / 2, 0); }
    else { this.mesh.scale.setScalar(SIZE); this.mesh.position.set(w - 85, h - 85, 0); }
    const fullMap = !!this.u.full.value;
    this.placeMarks(fullMap ? 0.75 * h : SIZE, fullMap ? w / 2 : w - 85, fullMap ? h / 2 : h - 85, fullMap);
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.scene, c);
    renderer.autoClear = auto;
  }
}
