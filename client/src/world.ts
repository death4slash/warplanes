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
