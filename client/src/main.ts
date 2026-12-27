// Holding Pattern prototype.
// Steps 1-2: one plane you can steer over a low-poly island, a ring run, Discord login.
// Steps 4-5: online play. When a game server is reachable, the server flies every plane;
// this page predicts your own plane and smooths the others. Otherwise it falls back to
// practice mode with local bots.
import "./style.css";
import * as THREE from "three";
import {
  createPlane, stepPlane, steerToward, forwardVector, terrainHeight,
  type FlightInput, type PlaneState,
} from "../../shared/flight.ts";
import { MAX_PLAYERS, TICK_RATE } from "../../shared/protocol.ts";
import { Controls } from "./controls";
import { buildClouds, buildPlane, buildRings, buildTerrain, buildWater, ringPositions, RING_RADIUS } from "./world";
import { connectDiscord, inDiscord } from "./discord";
import { NetGame, socketUrl } from "./net";

const PRACTICE_DT = 1 / 60;
const NET_DT = 1 / TICK_RATE;
const BOT_COUNT = 5;
const BOT_COLOR = 0x5a6f8c;

// ---------- renderer, scaled down on phones (see the performance budget) ----------
const canvas = document.getElementById("game") as HTMLCanvasElement;
const controls = new Controls(canvas);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: !controls.isTouch, powerPreference: "high-performance" });
let renderScale = controls.isTouch ? 0.7 : 1;
function applySize() {
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, controls.isTouch ? 2 : 1.5) * renderScale);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
}

const scene = new THREE.Scene();
const sky = new THREE.Color(0x8fc3e8);
scene.background = sky;
scene.fog = new THREE.Fog(sky, 350, 1700);
scene.add(new THREE.HemisphereLight(0xdfefff, 0x4a6b3a, 1.6));
const sun = new THREE.DirectionalLight(0xfff2dd, 1.8);
sun.position.set(400, 700, 250);
scene.add(sun);

const camera = new THREE.PerspectiveCamera(70, 1, 1, 3200);
applySize();
window.addEventListener("resize", applySize);

scene.add(buildTerrain(), buildWater(), buildClouds());
const ringPts = ringPositions();
const rings = buildRings(ringPts);
rings.forEach((r) => scene.add(r));

// ---------- planes ----------
interface Mesh3D { group: THREE.Group; prop: THREE.Mesh }
function addPlaneMesh(body: number, trim: number): Mesh3D {
  const m = buildPlane(body, trim);
  scene.add(m.group);
  return m;
}
function placeMesh(m: Mesh3D, x: number, y: number, z: number, s: { yaw: number; pitch: number; roll: number }, dt: number) {
  m.group.position.set(x, y, z);
  m.group.rotation.set(s.pitch, s.yaw, s.roll, "YXZ");
  m.prop.rotation.z += dt * 40;
}

let practiceState: PlaneState = createPlane(0, 160, 980, 0);
const playerMesh = addPlaneMesh(0xe8833a, 0xf4ead5);

// Practice bots (offline only)
interface Bot { state: PlaneState; mesh: Mesh3D; target: THREE.Vector3 }
const randomTarget = () => {
  const a = Math.random() * Math.PI * 2, r = 200 + Math.random() * 700;
  const x = Math.sin(a) * r, z = Math.cos(a) * r;
  return new THREE.Vector3(x, Math.max(0, terrainHeight(x, z)) + 80 + Math.random() * 200, z);
};
const bots: Bot[] = [];
for (let i = 0; i < BOT_COUNT; i++) {
  const a = (i / BOT_COUNT) * Math.PI * 2;
  bots.push({ state: createPlane(Math.sin(a) * 700, 220, Math.cos(a) * 700, a), mesh: addPlaneMesh(BOT_COLOR, 0xd94c4c), target: randomTarget() });
}

// Online planes, keyed by server id
const remoteMeshes = new Map<number, Mesh3D>();
let net: NetGame | null = null;

/** The plane you're flying right now, whichever mode. */
const me = (): PlaneState => net?.predicted ?? practiceState;

// ---------- ring run ----------
let nextRing = 0, lapStart = performance.now(), bestLap = Infinity;
function updateRings() {
  rings.forEach((r, i) => {
    (r.material as THREE.MeshBasicMaterial).color.setHex(i === nextRing ? 0xffe14a : 0xffffff);
    r.visible = i === nextRing || i === (nextRing + 1) % rings.length;
  });
}
updateRings();
const tmpPos = new THREE.Vector3();
function checkRing() {
  const p = me();
  if (ringPts[nextRing].distanceTo(tmpPos.set(p.x, p.y, p.z)) < RING_RADIUS) {
    nextRing = (nextRing + 1) % rings.length;
    if (nextRing === 0) {
      bestLap = Math.min(bestLap, (performance.now() - lapStart) / 1000);
      lapStart = performance.now();
    }
    updateRings();
  }
}

// ---------- screen-edge markers (next ring + other planes) ----------
const markerLayer = document.getElementById("markers")!;
const markers: HTMLDivElement[] = [];
for (let i = 0; i < MAX_PLAYERS + 2; i++) {
  const m = document.createElement("div");
  m.className = i === 0 ? "marker ring" : "marker";
  markerLayer.appendChild(m);
  markers.push(m);
}
const tmp = new THREE.Vector3();
function placeMarker(el: HTMLDivElement, x: number, y: number, z: number) {
  tmp.set(x, y, z).project(camera);
  const behind = tmp.z > 1;
  let sx = tmp.x, sy = tmp.y;
  if (behind) { sx = -sx; sy = -sy; }
  if (!behind && Math.abs(sx) < 0.95 && Math.abs(sy) < 0.95) { el.style.display = "none"; return; }
  const m = Math.max(Math.abs(sx), Math.abs(sy)) || 1;
  sx = (sx / m) * 0.9; sy = (sy / m) * 0.9;
  const px = (sx * 0.5 + 0.5) * window.innerWidth;
  const py = (-sy * 0.5 + 0.5) * window.innerHeight;
  el.style.display = "block";
  el.style.transform = `translate(${px - 9}px, ${py - 8}px) rotate(${Math.atan2(sx, sy)}rad)`;
}

// ---------- HUD ----------
const statsEl = document.getElementById("stats")!;
const boostFill = document.getElementById("boost-fill")!;
const statusEl = document.getElementById("status")!;
const ringsEl = document.getElementById("rings")!;
const fpsEl = document.getElementById("fps")!;
let frames = 0, fpsTimer = performance.now(), lastBytes = 0, kbps = 0;
let modeText = "Practice mode (no game server)";

function updateHud() {
  const s = me();
  statsEl.textContent = `${Math.round(s.speed * 3.6)} km/h · ${Math.round(s.y)} m`;
  boostFill.style.width = `${Math.round(s.boostMeter * 100)}%`;
  const lapTime = (((paused ? pausedAt : performance.now()) - lapStart) / 1000).toFixed(1);
  ringsEl.textContent = `Ring ${nextRing + 1}/${rings.length} · ${lapTime}s` + (isFinite(bestLap) ? ` · best ${bestLap.toFixed(1)}s` : "");
  controls.setQuickTurnReady(s.quickTurnCooldown === 0);
  frames++;
  const now = performance.now();
  if (now - fpsTimer > 1000) {
    if (net) { kbps = (net.bytesIn - lastBytes) / 1024 / ((now - fpsTimer) / 1000); lastBytes = net.bytesIn; }
    fpsEl.textContent = `${frames} fps · ${Math.round(renderScale * 100)}% res` + (net ? ` · ${kbps.toFixed(1)} KB/s` : "");
    frames = 0;
    fpsTimer = now;
  }
  statusEl.textContent = modeText;
}

// ---------- connecting: Discord login, then the game server ----------
function roomFromHash(): string {
  const h = location.hash.slice(1).replace(/[^\w-]/g, "").slice(0, 40);
  return h || "lobby";
}

async function goOnline() {
  let room = roomFromHash();
  let name = `Pilot ${Math.floor(100 + Math.random() * 900)}`;
  const discord = inDiscord();
  if (discord) {
    modeText = "Connecting to Discord…";
    try {
      const d = await connectDiscord((thermal) => {
        // 2 = serious, 3 = critical: drop resolution to cool the phone down
        renderScale = thermal >= 3 ? 0.45 : thermal === 2 ? 0.55 : controls.isTouch ? 0.7 : 1;
        applySize();
      });
      room = d.instanceId.replace(/[^\w-]/g, "").slice(0, 64) || room;
      name = d.username;
    } catch (err) {
      console.error(err);
      modeText = "Discord login failed, practice mode";
      return;
    }
  }

  modeText = "Looking for the game server…";
  let n: NetGame;
  try { n = new NetGame(socketUrl(discord), room, name); }
  catch { modeText = "Practice mode (no game server)"; return; }

  const describe = () => {
    const humans = n.roster.filter((p) => !p.bot).length;
    modeText = `Online as ${name} · room ${room.slice(0, 12)} · ${humans} pilot${humans === 1 ? "" : "s"}`;
  };
  n.onRoster = describe;
  let closed = false;
  n.onClose = (reason) => {
    closed = true;
    const wasOnline = net === n;
    if (wasOnline) {
      // lost the server: keep flying offline from where you were
      practiceState = { ...n.predicted! };
      net = null;
      remoteMeshes.forEach((m) => scene.remove(m.group));
      remoteMeshes.clear();
      bots.forEach((b) => (b.mesh.group.visible = true));
    }
    modeText = wasOnline ? `Practice mode (lost the server: ${reason})` : n.id > 0 ? `Practice mode (${reason})` : "Practice mode (no game server)";
  };

  // Switch to online once the first snapshot arrives
  const started = performance.now();
  const waitForFirst = () => {
    if (closed) return;
    if (n.predicted && n.id > 0) {
      net = n;
      acc = 0;
      bots.forEach((b) => (b.mesh.group.visible = false));
      describe();
    } else if (performance.now() - started < 8000) {
      setTimeout(waitForFirst, 50);
    } else {
      n.close();
    }
  };
  waitForFirst();
}
goOnline();

// ---------- help overlay + steering settings ----------
let paused = true;
let pausedAt = performance.now();
const helpEl = document.getElementById("help")!;
const sensEl = document.getElementById("sens") as HTMLInputElement;
const sensLabel = document.getElementById("sens-label")!;
const invertEl = document.getElementById("invert") as HTMLInputElement;
try {
  const saved = JSON.parse(localStorage.getItem("hp-steering") ?? "null");
  if (saved && typeof saved.sensitivity === "number") controls.settings.sensitivity = saved.sensitivity;
  if (saved && typeof saved.invertPitch === "boolean") controls.settings.invertPitch = saved.invertPitch;
} catch { /* storage may be blocked */ }
sensEl.value = String(controls.settings.sensitivity);
invertEl.checked = controls.settings.invertPitch;
const describeSens = (v: number) => (v < 0.65 ? "gentle" : v < 0.95 ? "normal" : v < 1.2 ? "quick" : "sharp");
function saveSettings() {
  controls.settings.sensitivity = Number(sensEl.value);
  controls.settings.invertPitch = invertEl.checked;
  sensLabel.textContent = `(${describeSens(controls.settings.sensitivity)})`;
  try { localStorage.setItem("hp-steering", JSON.stringify(controls.settings)); } catch { /* ignore */ }
}
saveSettings();
sensEl.addEventListener("input", saveSettings);
invertEl.addEventListener("change", saveSettings);
document.getElementById("help-close")!.addEventListener("click", () => {
  helpEl.style.display = "none";
  paused = false;
  lapStart += performance.now() - pausedAt; // don't count time spent in settings
});
document.getElementById("btn-settings")!.addEventListener("click", () => {
  helpEl.style.display = "block";
  paused = true;
  pausedAt = performance.now();
});

// ---------- loop ----------
const camPos = new THREE.Vector3(practiceState.x, practiceState.y + 6, practiceState.z + 20);
camera.position.copy(camPos);
const lookAt = new THREE.Vector3();
let last = performance.now(), acc = 0;
// Online, the plane keeps flying on the server while the menu is open, so send a level stick
const LEVEL: FlightInput = { turn: 0, pitch: 0, boost: false, quickTurn: false };

function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const input = paused ? LEVEL : controls.read();
  let first = true;
  const once = () => { const i = first ? input : { ...input, quickTurn: false }; first = false; return i; };

  if (net) {
    // Online: 30 Hz ticks, same rate as the server, so predictions line up
    acc += dt;
    while (acc >= NET_DT) { net.tick(once()); acc -= NET_DT; }
    net.decayCorrection(dt);
  } else if (!paused) {
    acc += dt;
    while (acc >= PRACTICE_DT) {
      stepPlane(practiceState, once(), PRACTICE_DT);
      for (const b of bots) {
        if (b.target.distanceTo(tmpPos.set(b.state.x, b.state.y, b.state.z)) < 60) b.target = randomTarget();
        stepPlane(b.state, steerToward(b.state, b.target.x, b.target.y, b.target.z), PRACTICE_DT);
      }
      acc -= PRACTICE_DT;
    }
  }
  if (!paused) checkRing();

  // Own plane: online, draw the prediction plus a fading correction, nudged forward
  // by the time since the last tick so it moves smoothly between 30 Hz steps
  const s = me();
  const [fx, fy, fz] = forwardVector(s);
  let px = s.x, py = s.y, pz = s.z;
  if (net) {
    const ahead = s.speed * acc;
    px += net.correction.x + fx * ahead;
    py += net.correction.y + fy * ahead;
    pz += net.correction.z + fz * ahead;
  }
  placeMesh(playerMesh, px, py, pz, s, dt);

  let markerIndex = 1;
  if (net) {
    const seen = new Set<number>();
    for (const r of net.remotePlanes(now)) {
      seen.add(r.id);
      let m = remoteMeshes.get(r.id);
      if (!m) {
        const info = net.roster.find((p) => p.id === r.id);
        m = addPlaneMesh(info && !info.bot ? info.color : BOT_COLOR, info?.bot ? 0xd94c4c : 0xf4ead5);
        remoteMeshes.set(r.id, m);
      }
      placeMesh(m, r.x, r.y, r.z, r, dt);
      if (markerIndex < markers.length) placeMarker(markers[markerIndex++], r.x, r.y, r.z);
    }
    for (const [id, m] of remoteMeshes) if (!seen.has(id)) { scene.remove(m.group); remoteMeshes.delete(id); }
  } else {
    for (const b of bots) {
      placeMesh(b.mesh, b.state.x, b.state.y, b.state.z, b.state, dt);
      placeMarker(markers[markerIndex++], b.state.x, b.state.y, b.state.z);
    }
  }
  for (let i = markerIndex; i < markers.length; i++) markers[i].style.display = "none";

  // Chase camera
  const want = new THREE.Vector3(px - fx * 20, py - fy * 20 + 6, pz - fz * 20);
  camPos.lerp(want, 1 - Math.exp(-6 * dt));
  camera.position.copy(camPos);
  lookAt.set(px + fx * 25, py + fy * 25 + 2, pz + fz * 25);
  camera.lookAt(lookAt);
  placeMarker(markers[0], ringPts[nextRing].x, ringPts[nextRing].y, ringPts[nextRing].z);

  renderer.render(scene, camera);
  updateHud();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
