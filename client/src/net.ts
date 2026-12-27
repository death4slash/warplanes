// Client networking: sends inputs, predicts your own plane, smooths everyone else.
import { stepPlane, type PlaneState } from "../../shared/flight.ts";
import type { ShipInput } from "../../shared/sim.ts";
import {
  decodeSnapshot, encodeInput, seqNewer, TICK_RATE,
  type HitMsg, type KillMsg, type OwnStatus, type Phase, type RemotePlane, type RosterMsg, type ServerJson,
} from "../../shared/protocol.ts";

const INTERP_DELAY_MS = 100; // draw other planes this far in the past, so there are two snapshots to blend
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
  status: OwnStatus = { health: 100, alive: true, shield: false, firing: false, respawnIn: 0 };
  /** Visual offset after a server correction; fades out so corrections don't snap. */
  readonly correction = { x: 0, y: 0, z: 0 };
  bytesIn = 0;
  onRoster?: (r: RosterEntry[]) => void;
  onClose?: (reason: string) => void;
  onHit?: (m: HitMsg) => void;
  onKill?: (m: KillMsg) => void;

  private ws: WebSocket;
  private seq = 0;
  private pending: { seq: number; input: ShipInput }[] = [];
  private buffer: { t: number; planes: Map<number, RemotePlane> }[] = [];

  constructor(url: string, room: string, name: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "arraybuffer";
    this.ws.onopen = () => {
      this.connected = true;
      this.ws.send(JSON.stringify({ t: "join", room, name }));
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
    this.buffer.push({ t: performance.now(), planes });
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
        // A big jump (respawn, long stall) snaps instead of sliding across the map
        if (Math.hypot(this.correction.x, this.correction.y, this.correction.z) > 40) {
          this.correction.x = this.correction.y = this.correction.z = 0;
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
    const k = Math.exp(-10 * dt);
    this.correction.x *= k; this.correction.y *= k; this.correction.z *= k;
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
    const f = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 1;
    const out: RemotePlane[] = [];
    for (const [id, pc] of c.planes) {
      const pa = a.planes.get(id);
      // don't slide across the map when a plane respawns
      if (!pa || !pa.alive || Math.hypot(pc.x - pa.x, pc.z - pa.z) > 60) { out.push(pc); continue; }
      out.push({
        ...pc,
        x: lerp(pa.x, pc.x, f), y: lerp(pa.y, pc.y, f), z: lerp(pa.z, pc.z, f),
        yaw: lerpAngle(pa.yaw, pc.yaw, f), pitch: lerp(pa.pitch, pc.pitch, f),
        roll: lerp(pa.roll, pc.roll, f),
      });
    }
    return out;
  }

  close() { this.ws.close(); }
}

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
function lerpAngle(a: number, b: number, f: number) {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + d * f;
}
