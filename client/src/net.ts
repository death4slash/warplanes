// Client networking: sends inputs, predicts your own plane, smooths everyone else.
import { stepPlane, type PlaneState } from "../../shared/flight.ts";
import type { ShipInput } from "../../shared/sim.ts";
import {
  decodeSnapshot, encodeInput, seqNewer, TICK_RATE,
  type HitMsg, type KillMsg, type OwnStatus, type Phase, type PickupsMsg, type RemoteMissile, type RemotePlane, type RosterMsg, type ServerJson,
} from "../../shared/protocol.ts";

const INTERP_DELAY_MS = 110; // draw other planes this far in the past, so there are two snapshots to blend
const MAX_EXTRAPOLATE_MS = 200; // if snapshots run late, keep planes moving this long instead of freezing
const DT = 1 / TICK_RATE;

export type RosterEntry = RosterMsg["players"][number];

export function socketUrl(discord: boolean): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${discord ? "/.proxy" : ""}/ws`;
}

export class NetGame {
  id = -1;
  roster: RosterEntry[] = [];
  bots = false;
  phase: Phase = "lobby";
  /** when the current countdown, match or results phase ends (performance.now() ms) */
  phaseEndsAt = 0;
  connected = false;
  /** Your plane as predicted locally (what you see and steer). */
  predicted: PlaneState | null = null;
  status: OwnStatus = { health: 100, alive: true, shield: false, firing: false, respawnIn: 0, missiles: 0, overdrive: 0, streak: 0 };
  pickups: PickupsMsg["list"] = [];
  onEvent?: (m: ServerJson) => void;
  /** Visual offset after a server correction; fades out so corrections don't snap. */
  readonly correction = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
  /** How far the last server corrections moved the predicted plane; the renderer shifts its previous step by this. */
  readonly shift = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
  bytesIn = 0;
  onRoster?: (r: RosterEntry[]) => void;
  onClose?: (reason: string) => void;
  onHit?: (m: HitMsg) => void;
  onKill?: (m: KillMsg) => void;

  private ws: WebSocket;
  private seq = 0;
  private pending: { seq: number; input: ShipInput }[] = [];
  private buffer: { t: number; planes: Map<number, RemotePlane>; missiles: Map<number, RemoteMissile> }[] = [];
  private mOut: RemoteMissile[] = [];
  private clockOffset: number | null = null;
  private lastTick = -1;
  private out: RemotePlane[] = [];

  constructor(url: string, room: string, name: string, touch = false) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "arraybuffer";
    this.ws.onopen = () => {
      this.connected = true;
      this.ws.send(JSON.stringify({ t: "join", room, name, touch }));
    };
    this.ws.onclose = (e) => {
      this.connected = false;
      this.onClose?.(e.reason || "disconnected");
    };
    this.ws.onmessage = (e) => {
      if (typeof e.data === "string") this.onJson(JSON.parse(e.data) as ServerJson);
      else this.onSnapshot(e.data as ArrayBuffer);
    };
  }

  private onJson(msg: ServerJson) {
    if (msg.t === "welcome") this.id = msg.id;
    else if (msg.t === "roster") { this.roster = msg.players; this.bots = msg.bots; this.phase = msg.phase; this.phaseEndsAt = performance.now() + msg.timeLeft * 1000; this.onRoster?.(this.roster); }
    else if (msg.t === "hit") this.onHit?.(msg);
    else if (msg.t === "kill") this.onKill?.(msg);
    else if (msg.t === "pickups") this.pickups = msg.list;
    if (msg.t === "picked" || msg.t === "reward" || msg.t === "bump" || msg.t === "missile") this.onEvent?.(msg);
    else if (msg.t === "full") this.onClose?.("room is full");
  }

  setBots(on: boolean) { this.sendJson({ t: "bots", on }); }
  setReady(on: boolean) { this.sendJson({ t: "ready", on }); }
  jumpIn() { this.sendJson({ t: "jump_in" }); }
  /** seconds left in the countdown, match or results */
  timeLeft(now = performance.now()) { return Math.max(0, (this.phaseEndsAt - now) / 1000); }
  get me() { return this.roster.find((p) => p.id === this.id); }
  private sendJson(m: object) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private onSnapshot(buf: ArrayBuffer) {
    this.bytesIn += buf.byteLength;
    const snap = decodeSnapshot(buf);
    if (!snap) return;

    // Remote planes go into the interpolation buffer
    const planes = new Map<number, RemotePlane>();
    for (const p of snap.others) planes.set(p.id, p);
    // Time each snapshot by the server tick it was made on, mapped to this clock. Arrival
    // times jitter with the network and the server; tick times are evenly spaced.
    const now = performance.now();
    const serverMs = snap.tick * (1000 / TICK_RATE);
    const offset = now - serverMs;
    // follow the fastest arrivals quickly, drift up slowly (handles clock drift and route changes)
    this.clockOffset = this.clockOffset === null || offset < this.clockOffset ? offset : this.clockOffset + (offset - this.clockOffset) * 0.01;
    if (this.buffer.length && snap.tick <= this.lastTick) return; // old or repeated
    this.lastTick = snap.tick;
    const missiles = new Map<number, RemoteMissile>();
    for (const m of snap.missiles) missiles.set(m.id, m);
    this.buffer.push({ t: serverMs + this.clockOffset, planes, missiles });
    while (this.buffer.length > 30) this.buffer.shift();

    if (snap.ownStatus) this.status = snap.ownStatus;

    // Own plane: take the server's state, then replay inputs it hasn't processed yet
    if (snap.own) {
      const before = this.predicted;
      const s = snap.own;
      this.pending = this.pending.filter((p) => seqNewer(p.seq, snap.ackSeq));
      if (this.status.alive) for (const p of this.pending) stepPlane(s, p.input, DT);
      if (before) {
        this.correction.x += before.x - s.x;
        this.correction.y += before.y - s.y;
        this.correction.z += before.z - s.z;
        // Turning corrections fade too: in a hard turn a one-tick disagreement is a couple of
        // degrees, which swings the crosshair and camera if it lands all at once.
        this.shift.x += s.x - before.x; this.shift.y += s.y - before.y; this.shift.z += s.z - before.z;
        this.shift.yaw += angleDiff(s.yaw, before.yaw); this.shift.pitch += s.pitch - before.pitch; this.shift.roll += angleDiff(s.roll, before.roll);
        this.correction.yaw += angleDiff(before.yaw, s.yaw);
        this.correction.pitch += before.pitch - s.pitch;
        this.correction.roll += angleDiff(before.roll, s.roll);
        // A big jump (respawn, long stall) snaps instead of sliding across the map
        if (Math.hypot(this.correction.x, this.correction.y, this.correction.z) > 40 || Math.abs(this.correction.yaw) > 0.6) {
          this.correction.x = this.correction.y = this.correction.z = 0;
          this.correction.yaw = this.correction.pitch = this.correction.roll = 0;
        }
      }
      this.predicted = s;
    }
  }

  /** Call once per 30 Hz tick with the current stick. Predicts locally and sends to the server. */
  tick(input: ShipInput) {
    if (!this.predicted || this.ws.readyState !== WebSocket.OPEN) return;
    this.seq = (this.seq + 1) & 0xffff;
    this.pending.push({ seq: this.seq, input });
    if (this.pending.length > 120) this.pending.shift();
    if (this.status.alive) stepPlane(this.predicted, input, DT);
    this.ws.send(encodeInput(this.seq, input));
  }

  /** Fade the correction offset; call every frame. */
  decayCorrection(dt: number) {
    const k = Math.exp(-7 * dt); // a gentler fade, so small corrections don't read as a jolt
    this.correction.x *= k; this.correction.y *= k; this.correction.z *= k;
    this.correction.yaw *= k; this.correction.pitch *= k; this.correction.roll *= k;
  }

  /** Other planes, blended between the two snapshots around (now - delay). */
  remotePlanes(now = performance.now()): RemotePlane[] {
    const t = now - INTERP_DELAY_MS;
    const b = this.buffer;
    if (b.length === 0) return [];
    let i = b.length - 1;
    while (i > 0 && b[i - 1].t > t) i--;
    const a = b[Math.max(0, i - 1)], c = b[i];
    const span = c.t - a.t;
    const f = span > 0 ? Math.max(0, (t - a.t) / span) : 1;
    // past the newest snapshot (server running late): carry on along the flight path a little
    const ahead = f > 1 ? Math.min(MAX_EXTRAPOLATE_MS, t - c.t) / 1000 : 0;
    const out = this.out;
    out.length = 0;
    for (const [id, pc] of c.planes) {
      const pa = a.planes.get(id);
      // don't slide across the map when a plane respawns
      if (!pa || !pa.alive || Math.hypot(pc.x - pa.x, pc.z - pa.z) > 60) { out.push(pc); continue; }
      if (ahead > 0 && pc.alive) {
        const cp = Math.cos(pc.pitch), d = pc.speed * ahead;
        out.push({ ...pc, x: pc.x - Math.sin(pc.yaw) * cp * d, y: pc.y + Math.sin(pc.pitch) * d, z: pc.z - Math.cos(pc.yaw) * cp * d });
        continue;
      }
      const g = Math.min(1, f);
      out.push({
        ...pc,
        x: lerp(pa.x, pc.x, g), y: lerp(pa.y, pc.y, g), z: lerp(pa.z, pc.z, g),
        yaw: lerpAngle(pa.yaw, pc.yaw, g), pitch: lerp(pa.pitch, pc.pitch, g),
        roll: lerp(pa.roll, pc.roll, g),
      });
    }
    return out;
  }

  /** Missiles in flight, blended between snapshots like the planes. */
  remoteMissiles(now = performance.now()): RemoteMissile[] {
    const t = now - INTERP_DELAY_MS;
    const b = this.buffer;
    const out = this.mOut;
    out.length = 0;
    if (b.length === 0) return out;
    let i = b.length - 1;
    while (i > 0 && b[i - 1].t > t) i--;
    const a = b[Math.max(0, i - 1)], c = b[i];
    const span = c.t - a.t;
    const f = span > 0 ? Math.max(0, (t - a.t) / span) : 1;
    for (const [id, mc] of c.missiles) {
      const ma = a.missiles.get(id);
      if (!ma) { out.push(mc); continue; }
      // missiles fly straight-ish, so a little extrapolation past the newest snapshot is fine
      const g = Math.min(f, 1.5);
      out.push({ id, x: lerp(ma.x, mc.x, g), y: lerp(ma.y, mc.y, g), z: lerp(ma.z, mc.z, g) });
    }
    return out;
  }

  close() { this.ws.close(); }
}

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
/** Shortest signed angle from b to a. */
const angleDiff = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
function lerpAngle(a: number, b: number, f: number) {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + d * f;
}
