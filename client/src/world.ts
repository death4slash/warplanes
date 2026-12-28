// Low-poly world: island, water, clouds, rings, and the plane model.
// Everything is built from code (no downloaded art), flat-shaded with vertex colours.
import * as THREE from "three";
import { terrainHeight, WORLD } from "../../shared/flight";

const flat = (color: number) => new THREE.MeshLambertMaterial({ color, flatShading: true });

export function buildTerrain(): THREE.Mesh {
  const seg = 96;
  let geo: THREE.BufferGeometry = new THREE.PlaneGeometry(WORLD.size, WORLD.size, seg, seg);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, terrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geo = geo.toNonIndexed();
  const p = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(p.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i += 3) {
    const h = (p.getY(i) + p.getY(i + 1) + p.getY(i + 2)) / 3;
    if (h < 4) c.setHex(0xd9c38c); // sand
    else if (h < 70) c.setHex(0x6aa84f); // grass
    else if (h < 120) c.setHex(0x3f7d3a); // forest
    else if (h < 170) c.setHex(0x8a8173); // rock
    else c.setHex(0xf2f2f2); // snow
    for (let j = 0; j < 3; j++) colors.set([c.r, c.g, c.b], (i + j) * 3);
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }));
}

export function buildWater(): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(9000, 9000).rotateX(-Math.PI / 2);
  return new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0x2f7fb8 }));
}

export function buildClouds(count = 50): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), flat(0xffffff), count);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < count; i++) {
    const a = rnd() * Math.PI * 2, r = 200 + rnd() * 1000;
    p.set(Math.cos(a) * r, 260 + rnd() * 180, Math.sin(a) * r);
    s.set(40 + rnd() * 60, 14 + rnd() * 12, 30 + rnd() * 40);
    q.setFromEuler(new THREE.Euler(0, rnd() * Math.PI, 0));
    mesh.setMatrixAt(i, m.compose(p, q, s));
  }
  return mesh;
}

export const RING_RADIUS = 22;

/** A loop of rings around the island at different heights. */
export function ringPositions(): THREE.Vector3[] {
  const pts: THREE.Vector3[] = [];
  const n = 8;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const r = 560 + (i % 2) * 180;
    const x = Math.sin(a) * r, z = Math.cos(a) * r;
    const ground = Math.max(0, terrainHeight(x, z));
    pts.push(new THREE.Vector3(x, ground + 60 + (i % 3) * 45, z));
  }
  return pts;
}

export function buildRings(points: THREE.Vector3[]): THREE.Mesh[] {
  const geo = new THREE.TorusGeometry(RING_RADIUS, 2.4, 6, 20);
  return points.map((p, i) => {
    const ring = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
    ring.position.copy(p);
    ring.lookAt(points[(i + 1) % points.length]); // face along the route
    return ring;
  });
}

/** Original low-poly prop fighter. Nose points to -z. About 300 triangles. */
export function buildPlane(body: number, trim: number): { group: THREE.Group; prop: THREE.Mesh } {
  const g = new THREE.Group();
  const bodyMat = flat(body), trimMat = flat(trim), dark = flat(0x2a2f36);

  const fuselage = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.95, 8, 8), bodyMat);
  fuselage.rotation.x = Math.PI / 2;
  const nose = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.8, 1.2, 8), trimMat);
  nose.rotation.x = Math.PI / 2;
  nose.position.z = -4.5;
  const wing = new THREE.Mesh(new THREE.BoxGeometry(12, 0.25, 2.2), bodyMat);
  wing.position.set(0, -0.3, -0.8);
  const wingTips = new THREE.Mesh(new THREE.BoxGeometry(12.1, 0.27, 0.6), trimMat);
  wingTips.position.set(0, -0.3, -1.6);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.2, 1.3), bodyMat);
  tail.position.set(0, 0.1, 3.5);
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.2, 1.8, 1.4), trimMat);
  fin.position.set(0, 1, 3.5);
  const canopy = new THREE.Mesh(new THREE.SphereGeometry(0.7, 6, 4), dark);
  canopy.scale.set(1, 0.8, 1.8);
  canopy.position.set(0, 0.75, -0.6);
  const prop = new THREE.Mesh(new THREE.BoxGeometry(0.25, 3.6, 0.12), dark);
  prop.position.z = -5.15;

  g.add(fuselage, nose, wing, wingTips, tail, fin, canopy, prop);
  return { group: g, prop };
}

// ---------- scenery: original low-poly props, all instanced (a few draw calls) ----------
function seeded(seed: number) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

/** Trees, rocks, huts, a lighthouse, boats and rock arches. About 12 draw calls in all. */
export function buildScenery(): THREE.Group {
  const g = new THREE.Group();
  const rnd = seeded(42);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Euler();

  // Trees: trunk + two-tier crown, on grassy ground between 6 and 115 m
  const treeSpots: [number, number, number, number][] = [];
  for (let tries = 0; treeSpots.length < 420 && tries < 6000; tries++) {
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * WORLD.islandRadius;
    const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrainHeight(x, z);
    if (h < 6 || h > 115) continue;
    // cluster into woods: skip most spots where a slow noise is low
    if (Math.sin(x * 0.011) * Math.cos(z * 0.009) < -0.15 && rnd() < 0.85) continue;
    treeSpots.push([x, h, z, 0.7 + rnd() * 0.8]);
  }
  const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.6, 0.9, 6, 5), flat(0x6b4a2f), treeSpots.length);
  const crowns = new THREE.InstancedMesh(new THREE.ConeGeometry(5, 12, 6), flat(0x2f6b34), treeSpots.length);
  const tops = new THREE.InstancedMesh(new THREE.ConeGeometry(3.6, 8, 6), flat(0x3d8442), treeSpots.length);
  treeSpots.forEach(([x, h, z, s], i) => {
    q.setFromEuler(up.set(0, rnd() * Math.PI, 0));
    trunks.setMatrixAt(i, m.compose(p.set(x, h + 3 * s, z), q, sc.set(s, s, s)));
    crowns.setMatrixAt(i, m.compose(p.set(x, h + 10 * s, z), q, sc.set(s, s, s)));
    tops.setMatrixAt(i, m.compose(p.set(x, h + 16 * s, z), q, sc.set(s, s, s)));
  });
  g.add(trunks, crowns, tops);

  // Rocks: scattered boulders on high ground and along the shore
  const rockSpots: [number, number, number, number][] = [];
  for (let tries = 0; rockSpots.length < 120 && tries < 4000; tries++) {
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * (WORLD.islandRadius + 60);
    const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrainHeight(x, z);
    if (!((h > 110 && h < 175) || (h > -2 && h < 4))) continue;
    rockSpots.push([x, h, z, 3 + rnd() * 7]);
  }
  const rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), flat(0x7d776c), rockSpots.length);
  rockSpots.forEach(([x, h, z, s], i) => {
    q.setFromEuler(up.set(rnd() * 3, rnd() * 3, rnd() * 3));
    rocks.setMatrixAt(i, m.compose(p.set(x, h + s * 0.3, z), q, sc.set(s, s * 0.7, s)));
  });
  g.add(rocks);

  // A small fishing village: huts with red roofs near the south shore
  const huts: [number, number, number, number][] = [];
  for (let tries = 0; huts.length < 14 && tries < 3000; tries++) {
    const a = Math.PI * (0.8 + rnd() * 0.4), r = 640 + rnd() * 160;
    const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrainHeight(x, z);
    if (h < 4 || h > 30) continue;
    huts.push([x, h, z, rnd() * Math.PI]);
  }
  const walls = new THREE.InstancedMesh(new THREE.BoxGeometry(8, 5, 6), flat(0xe8dcc0), huts.length);
  const roofs = new THREE.InstancedMesh(new THREE.ConeGeometry(6.5, 4, 4), flat(0xb5452f), huts.length);
  huts.forEach(([x, h, z, rot], i) => {
    q.setFromEuler(up.set(0, rot, 0));
    walls.setMatrixAt(i, m.compose(p.set(x, h + 2.5, z), q, sc.set(1, 1, 1)));
    q.setFromEuler(up.set(0, rot + Math.PI / 4, 0));
    roofs.setMatrixAt(i, m.compose(p.set(x, h + 7, z), q, sc.set(1, 1, 1)));
  });
  g.add(walls, roofs);

  // Lighthouse on the north-east point: a landmark to steer by
  const lhA = Math.PI * 0.25, lhR = WORLD.islandRadius - 120;
  const lx = Math.sin(lhA) * lhR, lz = Math.cos(lhA) * lhR, lh = Math.max(0, terrainHeight(lx, lz));
  const tower = new THREE.Mesh(new THREE.CylinderGeometry(3, 4.5, 34, 8), flat(0xf4f1ea));
  tower.position.set(lx, lh + 17, lz);
  const band = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.8, 6, 8), flat(0xc9402f));
  band.position.set(lx, lh + 20, lz);
  const lamp = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.6, 4, 8), new THREE.MeshBasicMaterial({ color: 0xffe9a8 }));
  lamp.position.set(lx, lh + 36, lz);
  const cap = new THREE.Mesh(new THREE.ConeGeometry(3.4, 4, 8), flat(0x2a2f36));
  cap.position.set(lx, lh + 40, lz);
  g.add(tower, band, lamp, cap);

  // Boats drifting off the coast
  const boatSpots = Array.from({ length: 7 }, () => {
    const a = rnd() * Math.PI * 2, r = WORLD.islandRadius + 80 + rnd() * 220;
    return [Math.sin(a) * r, Math.cos(a) * r, rnd() * Math.PI] as const;
  });
  const hulls = new THREE.InstancedMesh(new THREE.BoxGeometry(5, 2, 14), flat(0x7a4b2a), boatSpots.length);
  const sails = new THREE.InstancedMesh(new THREE.ConeGeometry(4, 10, 3), flat(0xf7f3e8), boatSpots.length);
  boatSpots.forEach(([x, z, rot], i) => {
    q.setFromEuler(up.set(0, rot, 0));
    hulls.setMatrixAt(i, m.compose(p.set(x, 1, z), q, sc.set(1, 1, 1)));
    sails.setMatrixAt(i, m.compose(p.set(x, 7, z), q, sc.set(1, 1, 0.25)));
  });
  g.add(hulls, sails);

  // Rock arches to fly through: half-rings standing on the ground
  const archGeo = new THREE.TorusGeometry(34, 7, 5, 12, Math.PI);
  const archMat = flat(0x8a7e6a);
  for (const [a, r] of [[0.15, 420], [2.4, 300], [4.1, 520]] as const) {
    const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrainHeight(x, z);
    const arch = new THREE.Mesh(archGeo, archMat);
    arch.position.set(x, Math.max(0, h) - 4, z);
    arch.rotation.y = a + Math.PI / 2;
    g.add(arch);
  }
  return g;
}

// ---------- tracers: one instanced mesh for every bullet on screen ----------
export class Tracers {
  readonly mesh: THREE.InstancedMesh;
  // a fixed pool: no new objects while bullets fly, so no garbage-collection hitches
  private items: { p: THREE.Vector3; v: THREE.Vector3; life: number }[] = [];
  private live = 0;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3(1, 1, 1);
  private zAxis = new THREE.Vector3(0, 0, 1);
  private dir = new THREE.Vector3();

  constructor(private max = 240) {
    const geo = new THREE.BoxGeometry(0.35, 0.35, 9);
    this.mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: 0xffd36b }), max);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    for (let i = 0; i < max; i++) this.items.push({ p: new THREE.Vector3(), v: new THREE.Vector3(), life: 0 });
  }

  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number) {
    if (this.live >= this.max) return;
    const t = this.items[this.live++];
    t.p.set(x, y, z); t.v.set(vx, vy, vz); t.life = life;
  }

  update(dt: number) {
    let n = 0;
    for (let i = 0; i < this.live; i++) {
      const t = this.items[i];
      t.life -= dt;
      if (t.life <= 0) continue;
      t.p.addScaledVector(t.v, dt);
      this.q.setFromUnitVectors(this.zAxis, this.dir.copy(t.v).normalize());
      this.mesh.setMatrixAt(n, this.m.compose(t.p, this.q, this.s));
      if (n !== i) { const keep = this.items[n]; this.items[n] = t; this.items[i] = keep; }
      n++;
    }
    this.live = n;
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** Show every effect once so the GPU prepares its shaders before the first dogfight. */
  warmUp(on: boolean) {
    if (on) { this.mesh.setMatrixAt(0, this.m.identity()); this.mesh.count = 1; } else this.mesh.count = this.live;
  }
}

// ---------- explosions: a flash ball plus smoke puffs, pooled ----------
export class Explosions {
  readonly group = new THREE.Group();
  private pool: { ball: THREE.Mesh; smoke: THREE.Mesh; t: number }[] = [];

  constructor(size = 6) {
    const ballGeo = new THREE.IcosahedronGeometry(1, 0);
    for (let i = 0; i < size; i++) {
      const ball = new THREE.Mesh(ballGeo, new THREE.MeshBasicMaterial({ color: 0xffa23a, transparent: true }));
      const smoke = new THREE.Mesh(ballGeo, new THREE.MeshLambertMaterial({ color: 0x444444, transparent: true, flatShading: true }));
      ball.visible = smoke.visible = false;
      this.group.add(ball, smoke);
      this.pool.push({ ball, smoke, t: 99 });
    }
  }

  /** Show every effect once so the GPU prepares its shaders before the first dogfight. */
  warmUp(on: boolean) {
    for (const e of this.pool) e.ball.visible = e.smoke.visible = on || e.t <= 2;
  }

  boom(x: number, y: number, z: number) {
    const e = this.pool.reduce((a, b) => (b.t > a.t ? b : a));
    e.t = 0;
    e.ball.position.set(x, y, z);
    e.smoke.position.set(x, y, z);
    e.ball.visible = e.smoke.visible = true;
  }

  update(dt: number) {
    for (const e of this.pool) {
      if (e.t > 2) continue;
      e.t += dt;
      const f = e.t;
      e.ball.scale.setScalar(4 + f * 30);
      (e.ball.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - f * 2.2);
      e.smoke.scale.setScalar(6 + f * 16);
      e.smoke.position.y += dt * 6;
      (e.smoke.material as THREE.MeshLambertMaterial).opacity = Math.max(0, 0.7 - f * 0.35);
      if (e.t > 2) e.ball.visible = e.smoke.visible = false;
    }
  }
}

// ---------- killstreak missiles, smoke trails, sky pickups, shield bubbles ----------
/** A small missile pointing along +Z, so group.lookAt() aims it where it's going. */
export function buildMissile(): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 3.2, 6), flat(0xf2f2f2));
  body.rotation.x = Math.PI / 2;
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.35, 0.9, 6), flat(0xd94c4c));
  nose.rotation.x = Math.PI / 2;
  nose.position.z = 2.05;
  const glow = new THREE.Mesh(new THREE.IcosahedronGeometry(0.6, 0), new THREE.MeshBasicMaterial({ color: 0xffc04a }));
  glow.position.z = -1.8;
  const fins = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.08, 0.6), flat(0xd94c4c));
  fins.position.z = -1.3;
  const fins2 = fins.clone();
  fins2.rotation.z = Math.PI / 2;
  g.add(body, nose, glow, fins, fins2);
  return g;
}

/** Grey puffs left behind missiles; a fixed pool that shrinks away. */
export class Smoke {
  readonly mesh: THREE.InstancedMesh;
  private items: { p: THREE.Vector3; t: number }[] = [];
  private live = 0;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3();
  constructor(private max = 260, private life = 1.2) {
    this.mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), flat(0xd8d8d8), max);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    for (let i = 0; i < max; i++) this.items.push({ p: new THREE.Vector3(), t: 0 });
  }
  spawn(x: number, y: number, z: number) {
    if (this.live >= this.max) return;
    const it = this.items[this.live++];
    it.p.set(x, y, z);
    it.t = 0;
  }
  update(dt: number) {
    let n = 0;
    for (let i = 0; i < this.live; i++) {
      const it = this.items[i];
      it.t += dt;
      if (it.t >= this.life) continue;
      const k = it.t / this.life;
      this.s.setScalar(0.8 + k * 2.4 * (1 - k) + 0.6 * (1 - k));
      this.mesh.setMatrixAt(n, this.m.compose(it.p, this.q, this.s));
      if (n !== i) { const keep = this.items[n]; this.items[n] = it; this.items[i] = keep; }
      n++;
    }
    this.live = n;
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
  warmUp(on: boolean) {
    if (on) { this.mesh.setMatrixAt(0, this.m.identity()); this.mesh.count = 1; } else this.mesh.count = this.live;
  }
}

/** A floating orb: green with a white cross heals, blue shields. */
export function buildPickup(kind: "heal" | "shield"): THREE.Group {
  const g = new THREE.Group();
  const color = kind === "heal" ? 0x5fe06a : 0x4ab0ff;
  const core = new THREE.Mesh(
    kind === "heal" ? new THREE.OctahedronGeometry(4, 0) : new THREE.IcosahedronGeometry(4.2, 0),
    new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.55, flatShading: true }),
  );
  g.add(core);
  if (kind === "heal") {
    const white = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const a = new THREE.Mesh(new THREE.BoxGeometry(5.5, 1.5, 1.5), white);
    const b = new THREE.Mesh(new THREE.BoxGeometry(1.5, 5.5, 1.5), white);
    g.add(a, b);
  }
  const ring = new THREE.Mesh(new THREE.TorusGeometry(7, 0.35, 6, 24), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.6 }));
  ring.rotation.x = Math.PI / 2;
  g.add(ring);
  return g;
}

/** See-through bubble shown around a shielded plane. */
export function buildBubble(): THREE.Mesh {
  const m = new THREE.Mesh(
    new THREE.IcosahedronGeometry(8, 1),
    new THREE.MeshBasicMaterial({ color: 0x6cc4ff, transparent: true, opacity: 0.22, depthWrite: false }),
  );
  m.visible = false;
  return m;
}
