// Holding Pattern prototype.
// The shared World (flight, bullets, health) runs on the game server when one is
// reachable, and in this page for practice when not. Online, this page predicts
// your own plane and smooths everyone else; the server decides every hit.
import "./style.css";
import * as THREE from "three";
import { forwardVector, type PlaneState } from "../../shared/flight.ts";
import { COMBAT, World, setSimSeed, type GameEvent, type KillCause, type ShipInput } from "../../shared/sim.ts";
import { MAX_PLAYERS, TICK_RATE, type OwnStatus } from "../../shared/protocol.ts";
import { Controls } from "./controls";
import { buildBubble, buildClouds, buildMissile, buildPickup, buildPlane, buildScenery, buildTerrain, buildWater, Explosions, Smoke, Tracers } from "./world";
import { connectDiscord, inDiscord } from "./discord";
import { NetGame, socketUrl } from "./net";
import { GameAudio } from "./audio";

const DT = 1 / TICK_RATE; // same step as the server, so prediction lines up
const BOT_COLOR = 0x5a6f8c;
const MY_COLOR = 0xe8833a;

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

scene.add(buildTerrain(), buildWater(), buildClouds(), buildScenery());
// ---------- sound: starts on the first touch, click or key press ----------
const audio = new GameAudio();
try {
  const saved = JSON.parse(localStorage.getItem("hp-audio") ?? "null");
  if (saved && typeof saved.music === "number") audio.settings.music = saved.music;
  if (saved && typeof saved.sfx === "number") audio.settings.sfx = saved.sfx;
  if (saved && typeof saved.muted === "boolean") audio.settings.muted = saved.muted;
} catch { /* storage may be blocked */ }
const unlockAudio = () => audio.start();
window.addEventListener("pointerdown", unlockAudio);
window.addEventListener("keydown", unlockAudio);
const camDist = (x: number, y: number, z: number) => camera.position.distanceTo(tmpAudio.set(x, y, z));
const tmpAudio = new THREE.Vector3();
function boom(x: number, y: number, z: number) {
  explosions.boom(x, y, z);
  audio.explosion(camDist(x, y, z));
}

const tracers = new Tracers();
const explosions = new Explosions();
const smoke = new Smoke();
scene.add(tracers.mesh, explosions.group, smoke.mesh);
// Prepare every shader now, so the first explosion or burst of fire doesn't freeze a frame
{
  const warm = addPlaneMeshEarly();
  tracers.warmUp(true);
  explosions.warmUp(true);
  smoke.warmUp(true);
  const extras = [buildMissile(), buildPickup("heal"), buildPickup("shield"), buildBubble()];
  extras[3].visible = true;
  scene.add(...extras);
  renderer.compile(scene, camera);
  renderer.render(scene, camera);
  tracers.warmUp(false);
  explosions.warmUp(false);
  smoke.warmUp(false);
  scene.remove(warm, ...extras);
}
function addPlaneMeshEarly() { const m = buildPlane(BOT_COLOR, 0xd94c4c); scene.add(m.group); return m.group; }

// ---------- practice world (runs in this page when there's no game server) ----------
setSimSeed(Date.now());
const practice = new World();
const practiceMe = practice.addPilot("You", MY_COLOR, false);
practiceMe.touch = controls.isTouch;
function setPracticeBots(on: boolean) {
  for (const p of [...practice.pilots.values()]) if (p.bot) practice.removePilot(p.id);
  if (on) for (let i = 0; i < 3; i++) { const b = practice.addPilot("", BOT_COLOR, true); b.name = `Bot ${b.id}`; }
}

let net: NetGame | null = null;
const myId = () => (net ? net.id : practiceMe.id);

// ---------- one view of the game, whichever mode ----------
interface PlaneView {
  id: number; name: string; color: number; bot: boolean;
  x: number; y: number; z: number; yaw: number; pitch: number; roll: number; speed: number;
  health: number; alive: boolean; shield: boolean; firing: boolean;
}
interface ScoreRow { id: number; name: string; kills: number; deaths: number; bot: boolean }

function ownState(): PlaneState { return net?.predicted ?? practiceMe.state; }
function ownStatus(): OwnStatus {
  if (net) return net.status;
  const p = practiceMe;
  return {
    health: p.health, alive: p.alive, shield: p.shield > 0, firing: p.firing, respawnIn: Math.max(0, p.respawnIn),
    missiles: p.missiles, overdrive: p.overdrive, streak: p.streak,
  };
}
function others(now: number): PlaneView[] {
  if (net) {
    return net.remotePlanes(now).map((r) => {
      const info = net!.roster.find((p) => p.id === r.id);
      return { ...r, name: info?.name ?? "", color: info?.color ?? BOT_COLOR, bot: info?.bot ?? true };
    });
  }
  return [...practice.pilots.values()].filter((p) => p.id !== practiceMe.id).map((p) => ({
    id: p.id, name: p.name, color: p.color, bot: p.bot, ...p.state,
    health: p.health, alive: p.alive, shield: p.shield > 0, firing: p.firing,
  }));
}
function scores(): ScoreRow[] {
  if (net) return net.roster;
  return [...practice.pilots.values()].map((p) => ({ id: p.id, name: p.name, kills: p.kills, deaths: p.deaths, bot: p.bot }));
}
const nameOf = (id: number) => (id === myId() ? "You" : scores().find((p) => p.id === id)?.name ?? "someone");

// ---------- plane meshes ----------
interface Mesh3D { group: THREE.Group; prop: THREE.Mesh; color: number; bubble: THREE.Mesh }
function addPlaneMesh(body: number, trim: number): Mesh3D {
  const m = buildPlane(body, trim);
  const bubble = buildBubble();
  scene.add(m.group, bubble);
  return { ...m, color: body, bubble };
}
function placeMesh(m: Mesh3D, x: number, y: number, z: number, s: { yaw: number; pitch: number; roll: number }, dt: number) {
  m.group.position.set(x, y, z);
  m.group.rotation.set(s.pitch, s.yaw, s.roll, "YXZ");
  m.prop.rotation.z += dt * 40;
}
const myMesh = addPlaneMesh(MY_COLOR, 0xf4ead5);
const meshes = new Map<number, Mesh3D>();
const wasAlive = new Map<number, boolean>();
const fireTimers = new Map<number, number>();
let myWasAlive = true;
let myFireTimer = 0;

function spawnTracers(key: number, firing: boolean, x: number, y: number, z: number, s: { yaw: number; pitch: number; speed: number }, dt: number) {
  let t = (key === -1 ? myFireTimer : fireTimers.get(key) ?? 0) - dt;
  if (!firing) t = 0;
  while (firing && t <= 0) {
    const [fx, fy, fz] = forwardVector(s);
    const v = COMBAT.bulletSpeed + s.speed;
    tracers.spawn(x + fx * 7, y + fy * 7, z + fz * 7, fx * v, fy * v, fz * v, COMBAT.bulletLife);
    audio.gun(key === -1 ? 0 : Math.max(1, camDist(x, y, z)));
    t += COMBAT.fireInterval;
  }
  if (key === -1) myFireTimer = t; else fireTimers.set(key, t);
}

// ---------- HUD ----------
const $ = (id: string) => document.getElementById(id)!;
const statsEl = $("stats"), boostFill = $("boost-fill"), healthFill = $("health-fill"), statusEl = $("status");
const fpsEl = $("fps"), scoreEl = $("scoreboard"), feedEl = $("killfeed"), deathEl = $("death");
const crosshair = $("crosshair"), leadEl = $("lead"), vignette = $("vignette"), tagLayer = $("tags");
const leadLine = $("lead-line"), cursorEl = $("cursor");
let frames = 0, fpsTimer = performance.now(), lastBytes = 0, kbps = 0;
let modeText = "Practice mode (no game server)";
let lastKiller = "";
const feed: { text: string; at: number }[] = [];
let hitFlashUntil = 0, hurtFlashUntil = 0;

function onHit(by: number, target: number) {
  const now = performance.now();
  if (by === myId()) { hitFlashUntil = now + 120; audio.hitConfirm(); }
  if (target === myId()) { hurtFlashUntil = now + 250; audio.hurt(); }
}
function onKill(killer: number, victim: number, cause: KillCause) {
  const v = nameOf(victim);
  const text = cause === "crash" && killer < 0 ? `${v} crashed`
    : cause === "collision" ? `${v} collided with ${nameOf(killer)}`
    : cause === "missile" ? `${nameOf(killer)} hit ${v} with a missile`
    : `${nameOf(killer)} shot down ${v}`;
  feed.push({ text, at: performance.now() });
  if (feed.length > 4) feed.shift();
  if (killer === myId() && victim !== myId()) audio.killChime();
  if (victim === myId()) {
    lastKiller = cause === "crash" && killer < 0 ? "You crashed"
      : cause === "collision" ? `You collided with ${nameOf(killer)}`
      : cause === "missile" ? `Hit by ${nameOf(killer)}'s missile`
      : `Shot down by ${nameOf(killer)}`;
  }
}

const markerLayer = $("markers");
const markers: HTMLDivElement[] = [];
const tags: HTMLDivElement[] = [];
for (let i = 0; i < MAX_PLAYERS + 2; i++) {
  const m = document.createElement("div");
  m.className = "marker";
  markerLayer.appendChild(m);
  markers.push(m);
  const t = document.createElement("div");
  t.className = "tag";
  t.innerHTML = "<span></span><i><b></b></i>";
  tagLayer.appendChild(t);
  tags.push(t);
}
const tmp = new THREE.Vector3();
function project(x: number, y: number, z: number) {
  tmp.set(x, y, z).project(camera);
  return { sx: (tmp.x * 0.5 + 0.5) * window.innerWidth, sy: (-tmp.y * 0.5 + 0.5) * window.innerHeight, behind: tmp.z > 1, nx: tmp.x, ny: tmp.y };
}
function placeMarker(el: HTMLDivElement, x: number, y: number, z: number) {
  const p = project(x, y, z);
  let sx = p.nx, sy = p.ny;
  if (p.behind) { sx = -sx; sy = -sy; }
  if (!p.behind && Math.abs(sx) < 0.95 && Math.abs(sy) < 0.95) { el.style.display = "none"; return; }
  const m = Math.max(Math.abs(sx), Math.abs(sy)) || 1;
  sx = (sx / m) * 0.9; sy = (sy / m) * 0.9;
  el.style.display = "block";
  el.style.transform = `translate(${(sx * 0.5 + 0.5) * window.innerWidth - 9}px, ${(-sy * 0.5 + 0.5) * window.innerHeight - 8}px) rotate(${Math.atan2(sx, sy)}rad)`;
}
const show = (el: HTMLElement, x: number, y: number) => { el.style.display = "block"; el.style.left = `${x}px`; el.style.top = `${y}px`; };

let scoreTimer = 0;
function updateHud(now: number, dt: number) {
  const s = ownState(), st = ownStatus();
  statsEl.textContent = `${Math.round(s.speed * 3.6)} km/h · ${Math.round(s.y)} m`;
  boostFill.style.width = `${Math.round(s.boostMeter * 100)}%`;
  healthFill.style.width = `${Math.round(st.health)}%`;
  healthFill.style.background = st.health > 50 ? "#5fd15a" : st.health > 25 ? "#ffb43a" : "#ff4a4a";
  controls.setQuickTurnReady(s.quickTurnCooldown === 0);
  statusEl.textContent = modeText;

  deathEl.style.display = st.alive || lobbyShown ? "none" : "block";
  if (!st.alive) deathEl.textContent = `${lastKiller || "You crashed"} · back in ${st.respawnIn.toFixed(1)}s`;
  controls.setMissiles(st.alive ? st.missiles : 0);
  const w: string[] = [];
  if (st.missiles > 0) w.push(`<span class="ms">Missile ×${st.missiles} (${controls.isTouch ? "tap MISSILE" : "press F"})</span>`);
  if (st.overdrive > 0) w.push(`<span class="od">Gun overdrive ${st.overdrive.toFixed(0)}s</span>`);
  else if (st.streak > 0) w.push(`Streak ${st.streak}`);
  weaponsEl.innerHTML = st.alive && !lobbyShown ? w.join(" · ") : "";
  vignette.style.opacity = now < hurtFlashUntil ? "1" : "0";
  crosshair.classList.toggle("hit", now < hitFlashUntil);

  while (feed.length && now - feed[0].at > 6000) feed.shift();
  feedEl.innerHTML = feed.map((f) => `<div>${escapeHtml(f.text)}</div>`).join("");

  scoreTimer -= dt;
  if (scoreTimer <= 0) {
    scoreTimer = 0.5;
    const rows = [...scores()].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths).slice(0, 6);
    scoreEl.innerHTML = rows
      .map((r) => `<div class="${r.id === myId() ? "me" : ""}">${escapeHtml(r.id === myId() ? "You" : r.name)} · ${r.kills}/${r.deaths}</div>`)
      .join("");
  }

  frames++;
  if (now - fpsTimer > 1000) {
    if (net) { kbps = (net.bytesIn - lastBytes) / 1024 / ((now - fpsTimer) / 1000); lastBytes = net.bytesIn; }
    fpsEl.textContent = `${frames} fps · ${Math.round(renderScale * 100)}% res` + (net ? ` · ${kbps.toFixed(1)} KB/s` : "");
    frames = 0;
    fpsTimer = now;
  }
}
function escapeHtml(t: string) {
  return t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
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
  try { n = new NetGame(socketUrl(discord), room, name, controls.isTouch); }
  catch { modeText = "Practice mode (no game server)"; return; }

  const describe = () => {
    const humans = n.roster.filter((p) => !p.bot).length;
    modeText = `Online as ${name} · room ${room.slice(0, 12)} · ${humans} pilot${humans === 1 ? "" : "s"}`;
  };
  n.onRoster = () => { describe(); botsEl.checked = n.bots; };
  n.onHit = (m) => onHit(m.by, m.target);
  n.onKill = (m) => onKill(m.killer, m.victim, m.cause);
  n.onEvent = (m) => {
    if (m.t === "reward") onReward(m.kind);
    else if (m.t === "picked") onPicked(m.kind);
    else if (m.t === "bump") onBump();
    else if (m.t === "missile") onMissile(m.owner, m.target);
  };
  let closed = false;
  n.onClose = (reason) => {
    closed = true;
    const wasOnline = net === n;
    if (wasOnline) {
      net = null;
      meshes.forEach((m) => scene.remove(m.group));
      meshes.clear();
    }
    botsEl.checked = [...practice.pilots.values()].some((p) => p.bot);
    modeText = wasOnline ? `Practice mode (lost the server: ${reason})` : n.id > 0 ? `Practice mode (${reason})` : "Practice mode (no game server)";
  };

  // Switch to online once the first snapshot arrives
  const started = performance.now();
  const waitForFirst = () => {
    if (closed) return;
    if (n.predicted && n.id > 0) {
      net = n;
      acc = 0;
      helpEl.style.display = "none";
      paused = false;
      helpClose.textContent = "Done";
      meshes.forEach((m) => scene.remove(m.group));
      meshes.clear();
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
const helpEl = $("help");
const sensEl = $("sens") as HTMLInputElement;
const sensLabel = $("sens-label");
const invertEl = $("invert") as HTMLInputElement;
try {
  const saved = JSON.parse(localStorage.getItem("hp-steering") ?? "null");
  if (saved && typeof saved.sensitivity === "number") controls.settings.sensitivity = saved.sensitivity;
  if (saved && typeof saved.invertPitch === "boolean") controls.settings.invertPitch = saved.invertPitch;
  if (saved && typeof saved.tiltFlip === "boolean") controls.settings.tiltFlip = saved.tiltFlip;
  if (saved && saved.tilt === true && controls.isTouch) void controls.setTilt(true);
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

// Tilt steering (phones)
const tiltEl = $("tilt") as HTMLInputElement, tiltFlipEl = $("tilt-flip") as HTMLInputElement, tiltNote = $("tilt-note");
tiltEl.checked = controls.settings.tilt;
tiltFlipEl.checked = controls.settings.tiltFlip;
const TILT_NOTES: Record<string, string> = {
  off: "",
  waiting: "Waiting for tilt data… On iPhone, tap anywhere and allow motion access.",
  on: "Hold the phone the way you like to fly, then tap Recenter.",
  denied: "Motion access was turned down, so the thumb stick stays on. You can allow it in your phone's settings for Discord.",
  unavailable: "This phone or app isn't sharing tilt data, so the thumb stick stays on.",
};
controls.onTiltState = (s) => {
  tiltNote.textContent = TILT_NOTES[s] ?? "";
  if (s === "denied" || s === "unavailable") { tiltEl.checked = false; controls.settings.tilt = false; saveSettings(); }
};
tiltEl.addEventListener("change", () => {
  void controls.setTilt(tiltEl.checked).then(saveSettings);
  saveSettings();
});
tiltFlipEl.addEventListener("change", () => { controls.settings.tiltFlip = tiltFlipEl.checked; saveSettings(); });
const recenter = () => { controls.recenterTilt(); audio.click(); };
$("tilt-center").addEventListener("click", recenter);
$("btn-center").addEventListener("click", recenter);
// Bots: off by default. Online it's one switch for the whole room; offline it's just this page.
const botsEl = $("bots") as HTMLInputElement;
botsEl.checked = false;
botsEl.addEventListener("change", () => {
  if (net) net.setBots(botsEl.checked);
  else setPracticeBots(botsEl.checked);
});
const helpClose = $("help-close");
helpClose.addEventListener("click", () => { helpEl.style.display = "none"; paused = false; audio.click(); });
$("lobby-settings").addEventListener("click", () => { helpEl.style.display = "block"; });

// Sound settings
const musicEl = $("vol-music") as HTMLInputElement, sfxEl = $("vol-sfx") as HTMLInputElement, muteEl = $("mute") as HTMLInputElement;
musicEl.value = String(audio.settings.music);
sfxEl.value = String(audio.settings.sfx);
muteEl.checked = audio.settings.muted;
function saveAudio() {
  audio.settings.music = Number(musicEl.value);
  audio.settings.sfx = Number(sfxEl.value);
  audio.settings.muted = muteEl.checked;
  audio.apply();
  try { localStorage.setItem("hp-audio", JSON.stringify(audio.settings)); } catch { /* ignore */ }
}
musicEl.addEventListener("input", saveAudio);
sfxEl.addEventListener("input", saveAudio);
muteEl.addEventListener("change", saveAudio);
window.addEventListener("keydown", (e) => {
  if (e.code === "KeyM" && !e.repeat) { muteEl.checked = !muteEl.checked; saveAudio(); }
});

// ---------- joining screen: ready up, countdown, match, results ----------
const lobbyEl = $("lobby"), lobbyHead = $("lobby-head"), lobbySub = $("lobby-sub"), lobbyList = $("lobby-list");
const readyBtn = $("ready-btn"), jumpBtn = $("jump-btn"), timerEl = $("timer");
let lobbyShown = false;
let lobbyTimer = 0;
let lastPhase = "";
let lastCount = -1;
readyBtn.addEventListener("click", () => { if (net) { net.setReady(!net.me?.ready); audio.click(); } });
jumpBtn.addEventListener("click", () => { if (net) { net.jumpIn(); audio.click(); } });
const fmtTime = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

function updateLobby(now: number, dt: number) {
  if (!net) {
    lobbyShown = false;
    lobbyEl.classList.remove("show");
    timerEl.style.display = "none";
    audio.intensity = paused ? 0 : 1;
    return;
  }
  const phase = net.phase, me = net.me, left = net.timeLeft(now);
  const playing = !!me?.playing;
  lobbyShown = phase !== "match" || !playing;
  lobbyEl.classList.toggle("show", lobbyShown);
  audio.intensity = phase === "match" ? 1 : 0;

  // sounds on phase changes
  if (phase !== lastPhase) {
    if (phase === "results") audio.fanfare();
    if (phase === "match") controls.recenterTilt(); // fly straight from however you're holding the phone
    lastPhase = phase;
    lastCount = -1;
  }
  if (phase === "countdown") {
    const c = Math.ceil(left);
    if (c !== lastCount && c > 0) { audio.countdownBeep(false); lastCount = c; }
  } else if (phase === "match" && lastCount !== 0 && left > 178) { audio.countdownBeep(true); lastCount = 0; }

  timerEl.style.display = phase === "match" && playing ? "block" : "none";
  timerEl.textContent = fmtTime(left);
  timerEl.classList.toggle("low", left < 30);

  lobbyTimer -= dt;
  if (!lobbyShown || lobbyTimer > 0) return;
  lobbyTimer = 0.2;

  const humans = net.roster.filter((p) => !p.bot);
  const readyCount = humans.filter((p) => p.ready).length;
  lobbyHead.classList.toggle("big", phase === "countdown");
  readyBtn.style.display = phase === "lobby" || phase === "countdown" ? "" : "none";
  readyBtn.textContent = me?.ready ? "Not ready" : "Ready";
  readyBtn.classList.toggle("on", !!me?.ready);
  jumpBtn.style.display = phase === "match" && !playing ? "" : "none";

  let rows = net.roster.slice();
  if (phase === "lobby") {
    lobbyHead.textContent = "Waiting for pilots";
    lobbySub.textContent = humans.length === 1
      ? "Press Ready to start, or wait for friends in the voice channel to join."
      : `${readyCount} of ${humans.length} ready. The match starts when everyone is ready.`;
  } else if (phase === "countdown") {
    lobbyHead.textContent = String(Math.max(1, Math.ceil(left)));
    lobbySub.textContent = "Get ready…";
  } else if (phase === "match") {
    lobbyHead.textContent = "Match in progress";
    lobbySub.textContent = `${fmtTime(left)} left. Jump in now, or wait for the next match.`;
    rows.sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  } else {
    rows.sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
    const top = rows.find((r) => r.playing || r.kills > 0 || r.deaths > 0) ?? rows[0];
    lobbyHead.textContent = top ? `${top.id === myId() ? "You win" : `${top.name} wins`}!` : "Match over";
    lobbySub.textContent = `Back to the lobby in ${Math.ceil(left)}s`;
  }
  const showScores = phase === "match" || phase === "results";
  lobbyList.innerHTML = rows.map((r, i) => {
    const color = `#${r.color.toString(16).padStart(6, "0")}`;
    const name = r.id === myId() ? `${r.name} (you)` : r.name;
    const state = showScores
      ? `<span class="state">${r.kills} kills · ${r.deaths} deaths</span>`
      : r.bot ? `<span class="state">bot</span>`
      : r.ready ? `<span class="state ok">Ready</span>` : `<span class="state">Not ready</span>`;
    const medal = phase === "results" ? `<span class="medal">${i + 1}</span>` : "";
    return `<li class="${r.id === myId() ? "me" : ""}">${medal}<span class="dot" style="background:${color}"></span><span class="name">${escapeHtml(name)}</span>${state}</li>`;
  }).join("");
}

$("btn-settings").addEventListener("click", () => { helpEl.style.display = "block"; paused = true; });

// ---------- killstreaks, pickups, collisions: messages and sounds ----------
const weaponsEl = $("weapons"), toastEl = $("toast");
let toastUntil = 0;
function toast(text: string, warn = false, ms = 1800) {
  toastEl.textContent = text;
  toastEl.classList.toggle("warn", warn);
  toastEl.classList.add("show");
  toastUntil = performance.now() + ms;
}
function onReward(kind: "missile" | "overdrive") {
  audio.reward();
  toast(kind === "missile" ? `Missile ready! ${controls.isTouch ? "Tap MISSILE" : "Press F"}` : "Gun overdrive! 8 seconds");
}
function onPicked(kind: "heal" | "shield") {
  audio.pickup(kind);
  toast(kind === "heal" ? "+45 health" : "Shield up: 6 seconds", false, 1200);
}
function onBump() { audio.bump(); toast("Mid-air collision!", true, 1200); }
function onMissile(owner: number, target: number) {
  audio.missileLaunch(owner === myId() ? 0 : 200);
  if (target === myId() && owner !== myId()) toast("Missile locked on you! Turn hard", true, 2200);
}
function onPracticeEvent(e: GameEvent) {
  const me = practiceMe.id;
  if (e.type === "reward" && e.id === me) onReward(e.kind);
  else if (e.type === "pickup" && e.pilot === me) onPicked(e.kind);
  else if (e.type === "collision" && (e.a === me || e.b === me)) onBump();
  else if (e.type === "missile_fired" && (e.owner === me || e.target === me)) onMissile(e.owner, e.target);
}

// ---------- pickups and missiles in the sky ----------
const pickupMeshes = new Map<number, { g: THREE.Group; kind: string }>();
function drawPickups(now: number) {
  const list = net ? net.pickups : practice.pickups;
  const seenP = new Set<number>();
  for (const k of list) {
    seenP.add(k.id);
    let m = pickupMeshes.get(k.id);
    if (m && m.kind !== k.kind) { scene.remove(m.g); m = undefined; }
    if (!m) { m = { g: buildPickup(k.kind), kind: k.kind }; scene.add(m.g); pickupMeshes.set(k.id, m); }
    m.g.visible = k.active && !lobbyShown;
    m.g.position.set(k.x, k.y + Math.sin(now / 600 + k.id) * 2, k.z);
    m.g.rotation.y = now / 900 + k.id;
  }
  for (const [id, m] of pickupMeshes) if (!seenP.has(id)) { scene.remove(m.g); pickupMeshes.delete(id); }
}

const missileMeshes = new Map<number, { g: THREE.Group; x: number; y: number; z: number; puff: number }>();
const tmpLook = new THREE.Vector3();
function drawMissiles(now: number, dt: number) {
  const list = net ? net.remoteMissiles(now) : practice.missiles;
  const seenM = new Set<number>();
  for (const k of list) {
    seenM.add(k.id);
    let m = missileMeshes.get(k.id);
    if (!m) { m = { g: buildMissile(), x: k.x, y: k.y, z: k.z, puff: 0 }; scene.add(m.g); missileMeshes.set(k.id, m); }
    // point it the way it's moving
    if (Math.hypot(k.x - m.x, k.y - m.y, k.z - m.z) > 0.01) {
      m.g.position.set(m.x, m.y, m.z);
      m.g.lookAt(tmpLook.set(k.x, k.y, k.z));
    }
    m.g.position.set(k.x, k.y, k.z);
    m.x = k.x; m.y = k.y; m.z = k.z;
    m.puff -= dt;
    if (m.puff <= 0) { smoke.spawn(k.x, k.y, k.z); m.puff = 0.035; }
  }
  // a missile that's gone has hit something or run out: blow it up where it was
  for (const [id, m] of missileMeshes) {
    if (seenM.has(id)) continue;
    explosions.boom(m.x, m.y, m.z);
    audio.explosion(camDist(m.x, m.y, m.z) + 150);
    scene.remove(m.g);
    missileMeshes.delete(id);
  }
}

// Phones: a gentle pull toward the red lead circle when it's close to the crosshair
let touchPull = { turn: 0, pitch: 0 };
function assistInput(i: ShipInput): ShipInput {
  if (!controls.isTouch || (touchPull.turn === 0 && touchPull.pitch === 0)) return i;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  return { ...i, turn: clamp(i.turn + touchPull.turn), pitch: clamp(i.pitch + touchPull.pitch) };
}

// ---------- loop ----------
const camPos = new THREE.Vector3(practiceMe.state.x, practiceMe.state.y + 6, practiceMe.state.z + 20);
camera.position.copy(camPos);
const lookAt = new THREE.Vector3();
const camWant = new THREE.Vector3();
const prevOwn = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
let prevOwnValid = false;
const drawOwn = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, speed: 0 };
const lerpN = (a: number, b: number, f: number) => a + (b - a) * f;
const lerpAngleN = (a: number, b: number, f: number) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * f;
let last = performance.now(), acc = 0;
// Online, the plane keeps flying on the server while the menu is open, so send a level stick
const LEVEL: ShipInput = { turn: 0, pitch: 0, boost: false, quickTurn: false, fire: false };

function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const input = paused ? LEVEL : assistInput(controls.read());
  let first = true;
  const once = (): ShipInput => { const i = first ? input : { ...input, quickTurn: false }; first = false; return i; };

  if (net) {
    // a server correction moved the current step; move the previous one with it so blending stays seamless
    const sh = net.shift;
    prevOwn.x += sh.x; prevOwn.y += sh.y; prevOwn.z += sh.z; prevOwn.yaw += sh.yaw; prevOwn.pitch += sh.pitch; prevOwn.roll += sh.roll;
    sh.x = sh.y = sh.z = sh.yaw = sh.pitch = sh.roll = 0;
  }
  if (net || !paused) {
    acc += dt;
    while (acc >= DT) {
      // remember where the plane was, so frames between steps can be drawn in between
      const cur = ownState();
      prevOwn.x = cur.x; prevOwn.y = cur.y; prevOwn.z = cur.z;
      prevOwn.yaw = cur.yaw; prevOwn.pitch = cur.pitch; prevOwn.roll = cur.roll;
      prevOwnValid = true;
      if (net) {
        net.tick(once());
      } else {
        practice.step(DT, new Map([[practiceMe.id, once()]]));
        for (const e of practice.events) {
          if (e.type === "hit") onHit(e.shooter, e.target);
          else if (e.type === "kill") onKill(e.killer, e.victim, e.cause);
          else onPracticeEvent(e);
        }
        practice.events.length = 0;
      }
      acc -= DT;
    }
  }
  if (net) net.decayCorrection(dt);

  // Own plane, nudged forward by the time since the last tick so it moves smoothly between steps
  updateLobby(now, dt);
  const sim = ownState(), st = ownStatus();
  audio.engine(sim.speed, input.boost, st.alive && !lobbyShown && !(paused && !net));
  // Draw the plane between its last two game steps (30 a second), so turns glide at any frame
  // rate instead of stepping a couple of degrees at a time.
  const alpha = Math.min(1, acc / DT);
  const big = !prevOwnValid || Math.hypot(sim.x - prevOwn.x, sim.z - prevOwn.z) > 60; // respawn: no blending
  const s = drawOwn;
  s.speed = sim.speed;
  s.x = big ? sim.x : lerpN(prevOwn.x, sim.x, alpha);
  s.y = big ? sim.y : lerpN(prevOwn.y, sim.y, alpha);
  s.z = big ? sim.z : lerpN(prevOwn.z, sim.z, alpha);
  s.yaw = big ? sim.yaw : lerpAngleN(prevOwn.yaw, sim.yaw, alpha);
  s.pitch = big ? sim.pitch : lerpN(prevOwn.pitch, sim.pitch, alpha);
  s.roll = big ? sim.roll : lerpAngleN(prevOwn.roll, sim.roll, alpha);
  if (net) { s.yaw += net.correction.yaw; s.pitch += net.correction.pitch; s.roll += net.correction.roll; }
  const [fx, fy, fz] = forwardVector(s);
  let px = s.x, py = s.y, pz = s.z;
  if (net) { px += net.correction.x; py += net.correction.y; pz += net.correction.z; }
  placeMesh(myMesh, px, py, pz, s, dt);
  myMesh.group.visible = st.alive;
  myMesh.bubble.visible = st.alive && st.shield;
  myMesh.bubble.position.set(px, py, pz);
  if (myWasAlive && !st.alive && !lobbyShown) boom(px, py, pz);
  myWasAlive = st.alive;
  spawnTracers(-1, input.fire && st.alive && !paused, px, py, pz, s, dt);

  // Everyone else
  const list = others(now);
  const seen = new Set<number>();
  let markerIndex = 0, tagIndex = 0;
  let lead: { x: number; y: number; z: number; d: number; ex: number; ey: number; ez: number } | null = null;
  for (const o of list) {
    seen.add(o.id);
    let m = meshes.get(o.id);
    if (m && m.color !== o.color) { scene.remove(m.group); m = undefined; }
    if (!m) { m = addPlaneMesh(o.color, o.bot ? 0xd94c4c : 0xf4ead5); meshes.set(o.id, m); }
    placeMesh(m, o.x, o.y, o.z, o, dt);
    m.group.visible = o.alive;
    m.bubble.visible = o.alive && o.shield;
    m.bubble.position.set(o.x, o.y, o.z);
    if (wasAlive.get(o.id) && !o.alive) boom(o.x, o.y, o.z);
    wasAlive.set(o.id, o.alive);
    spawnTracers(o.id, o.firing && o.alive, o.x, o.y, o.z, o, dt);
    if (!o.alive) continue;

    const dx = o.x - px, dy = o.y - py, dz = o.z - pz;
    const d = Math.hypot(dx, dy, dz);
    if (markerIndex < markers.length) placeMarker(markers[markerIndex++], o.x, o.y, o.z);

    // name tag and health bar for nearby planes on screen
    const p = project(o.x, o.y + 6, o.z);
    if (d < 800 && !p.behind && tagIndex < tags.length) {
      const t = tags[tagIndex++];
      show(t, p.sx, p.sy);
      (t.firstChild as HTMLElement).textContent = o.name;
      ((t.lastChild as HTMLElement).firstChild as HTMLElement).style.width = `${o.health}%`;
    }
    // lead marker for the closest plane in front of you
    const inFront = (dx * fx + dy * fy + dz * fz) / (d || 1) > 0.6;
    if (st.alive && !o.shield && inFront && d < 700 && (!lead || d < lead.d)) {
      const tof = d / (COMBAT.bulletSpeed + s.speed);
      const [ox, oy, oz] = forwardVector(o);
      lead = { x: o.x + ox * o.speed * tof, y: o.y + oy * o.speed * tof, z: o.z + oz * o.speed * tof, d, ex: o.x, ey: o.y, ez: o.z };
    }
  }
  for (const [id, m] of meshes) if (!seen.has(id)) { scene.remove(m.group); meshes.delete(id); wasAlive.delete(id); fireTimers.delete(id); }
  for (let i = markerIndex; i < markers.length; i++) markers[i].style.display = "none";
  for (let i = tagIndex; i < tags.length; i++) tags[i].style.display = "none";

  tracers.update(dt);
  explosions.update(dt);
  smoke.update(dt);
  drawPickups(now);
  drawMissiles(now, dt);
  if (now > toastUntil) toastEl.classList.remove("show");

  // Hear the planes around you: louder as they close in, pitch dropping as they pass
  if (!lobbyShown) {
    const heard = list.filter((o) => o.alive).map((o) => {
      const [ox, oy, oz] = forwardVector(o);
      return { id: o.id, x: o.x, y: o.y, z: o.z, vx: ox * o.speed, vy: oy * o.speed, vz: oz * o.speed };
    });
    const right = tmpAudio.setFromMatrixColumn(camera.matrixWorld, 0);
    const myV = st.alive ? s.speed : 0;
    audio.otherPlanes(heard, {
      x: camera.position.x, y: camera.position.y, z: camera.position.z,
      vx: fx * myV, vy: fy * myV, vz: fz * myV, rx: right.x, ry: right.y, rz: right.z,
    });
  } else audio.otherPlanes([], { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, rx: 1, ry: 0, rz: 0 });

  // Chase camera, or a slow fly-around of the island behind the joining screen
  if (lobbyShown) {
    const a = now / 20000;
    camPos.set(Math.sin(a) * 1100, 170, Math.cos(a) * 1100); // below the cloud layer
    camera.position.copy(camPos);
    lookAt.set(0, 40, 0);
  } else {
    camWant.set(px - fx * 20, py - fy * 20 + 6, pz - fz * 20);
    camPos.lerp(camWant, 1 - Math.exp(-6 * dt));
    camera.position.copy(camPos);
    lookAt.set(px + fx * 25, py + fy * 25 + 2, pz + fz * 25);
  }
  camera.lookAt(lookAt);
  camera.updateMatrixWorld();

  // Crosshair where your guns point; lead circle where to aim at the nearest enemy,
  // joined to that enemy by a dashed line. Both turn green when you're on target.
  let cx = window.innerWidth / 2, cy = window.innerHeight / 2;
  if (st.alive) {
    const c = project(px + fx * 300, py + fy * 300, pz + fz * 300);
    cx = c.sx; cy = c.sy;
    show(crosshair, cx, cy);
  } else crosshair.style.display = "none";
  controls.aimPoint = { x: cx, y: cy };
  let onTarget = false;
  const l = lead ? project(lead.x, lead.y, lead.z) : null;
  if (lead && l && !l.behind) {
    show(leadEl, l.sx, l.sy);
    // the aim assist cone, in pixels at this zoom
    const focal = window.innerHeight / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const cone = (controls.isTouch ? COMBAT.touchAimAssist : COMBAT.aimAssist) * focal;
    const offX = l.sx - cx, offY = l.sy - cy, off = Math.hypot(offX, offY);
    onTarget = off < cone;
    // phones: within about twice the assist cone, nudge the stick toward the lead circle
    const pullZone = cone * 2.2;
    if (controls.isTouch && off < pullZone && off > 2) {
      const k = 0.35 * (1 - off / pullZone);
      touchPull = { turn: (offX / off) * k, pitch: (-offY / off) * k };
    } else touchPull = { turn: 0, pitch: 0 };
    const e = project(lead.ex, lead.ey, lead.ez);
    const len = Math.hypot(l.sx - e.sx, l.sy - e.sy);
    if (!e.behind && len > 6) {
      show(leadLine, e.sx, e.sy);
      leadLine.style.width = `${len}px`;
      leadLine.style.transform = `rotate(${Math.atan2(l.sy - e.sy, l.sx - e.sx)}rad)`;
    } else leadLine.style.display = "none";
  } else { leadEl.style.display = "none"; leadLine.style.display = "none"; touchPull = { turn: 0, pitch: 0 }; }
  crosshair.classList.toggle("on", onTarget);
  leadEl.classList.toggle("on", onTarget);
  // On a computer, a small ring marks the mouse: the plane turns until the crosshair reaches it
  document.body.classList.toggle("mouse-aim", controls.mouseAiming);
  if (controls.mouseAiming && st.alive && !paused) { const mp = controls.mousePos; show(cursorEl, mp.x, mp.y); }
  else cursorEl.style.display = "none";

  renderer.render(scene, camera);
  updateHud(now, dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
