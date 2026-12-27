// Game rooms: one per Discord launch (instanceId). The server runs the flight
// for every plane; browsers only send inputs and draw what they're told.
import type { WebSocket } from "ws";
import { createPlane, steerToward, stepPlane, terrainHeight, WORLD, type FlightInput, type PlaneState } from "../../shared/flight.ts";
import {
  decodeInput, encodeSnapshot, MAX_PLAYERS, MIN_PLANES, PLANE_COLORS, seqNewer, TICK_RATE,
  type RosterMsg, type ServerJson,
} from "../../shared/protocol.ts";

const DT = 1 / TICK_RATE;
const MAX_QUEUED_INPUTS = 4; // drop old inputs if a client runs fast, to keep latency low
const IDLE: FlightInput = { turn: 0, pitch: 0, boost: false, quickTurn: false };

interface Pilot {
  id: number;
  name: string;
  color: number;
  state: PlaneState;
  socket: WebSocket | null; // null for bots
  queue: { seq: number; input: FlightInput }[];
  lastInput: FlightInput;
  ackSeq: number;
  lastSeq: number | null;
  target?: { x: number; y: number; z: number };
}

function spawnState(): PlaneState {
  const a = Math.random() * Math.PI * 2;
  const r = WORLD.islandRadius + 50;
  // spawn on the edge, facing the centre
  return createPlane(Math.sin(a) * r, 180 + Math.random() * 60, Math.cos(a) * r, a);
}

function botTarget() {
  const a = Math.random() * Math.PI * 2, r = 200 + Math.random() * 700;
  const x = Math.sin(a) * r, z = Math.cos(a) * r;
  return { x, y: Math.max(0, terrainHeight(x, z)) + 80 + Math.random() * 200, z };
}

export class Room {
  private pilots = new Map<number, Pilot>();
  private tick = 0;
  private timer: NodeJS.Timeout;
  bytesSent = 0;

  constructor(readonly id: string, private onEmpty: (room: Room) => void) {
    let acc = 0;
    let last = performance.now();
    // setInterval drifts; run a fixed-step loop off the real clock instead
    this.timer = setInterval(() => {
      const now = performance.now();
      acc += Math.min(0.25, (now - last) / 1000);
      last = now;
      while (acc >= DT) { this.step(); acc -= DT; }
    }, 1000 / TICK_RATE / 2);
    this.fillBots();
  }

  get humanCount() { return [...this.pilots.values()].filter((p) => p.socket).length; }

  private nextId(): number {
    for (let i = 1; i < 127; i++) if (!this.pilots.has(i)) return i;
    throw new Error("room ids exhausted");
  }

  private usedColor(c: number) { return [...this.pilots.values()].some((p) => p.color === c); }

  join(socket: WebSocket, name: string): Pilot | null {
    if (this.humanCount >= MAX_PLAYERS) return null;
    // a real player replaces a bot
    const bot = [...this.pilots.values()].find((p) => !p.socket);
    if (bot) this.pilots.delete(bot.id);
    const id = this.nextId();
    const color = PLANE_COLORS.find((c) => !this.usedColor(c)) ?? PLANE_COLORS[id % PLANE_COLORS.length];
    const pilot: Pilot = { id, name: name.slice(0, 32) || `Pilot ${id}`, color, state: spawnState(), socket, queue: [], lastInput: IDLE, ackSeq: 0, lastSeq: null };
    this.pilots.set(id, pilot);
    this.fillBots();
    this.sendJson(socket, { t: "welcome", id, room: this.id });
    this.broadcastRoster();
    return pilot;
  }

  leave(pilot: Pilot) {
    this.pilots.delete(pilot.id);
    if (this.humanCount === 0) {
      clearInterval(this.timer);
      this.onEmpty(this);
      return;
    }
    this.fillBots();
    this.broadcastRoster();
  }

  onMessage(pilot: Pilot, data: Uint8Array) {
    const msg = decodeInput(data);
    if (!msg) return;
    if (pilot.lastSeq !== null && !seqNewer(msg.seq, pilot.lastSeq)) return; // old or repeated
    pilot.lastSeq = msg.seq;
    pilot.queue.push(msg);
    while (pilot.queue.length > MAX_QUEUED_INPUTS) {
      const dropped = pilot.queue.shift()!;
      pilot.ackSeq = dropped.seq; // tell the client this one is done
    }
  }

  private fillBots() {
    let planes = this.pilots.size;
    while (planes < MIN_PLANES) {
      const id = this.nextId();
      const color = 0x5a6f8c;
      this.pilots.set(id, { id, name: `Bot ${id}`, color, state: spawnState(), socket: null, queue: [], lastInput: IDLE, ackSeq: 0, lastSeq: null, target: botTarget() });
      planes++;
    }
  }

  private step() {
    this.tick++;
    for (const p of this.pilots.values()) {
      if (p.socket) {
        const next = p.queue.shift();
        let input: FlightInput;
        if (next) {
          input = next.input;
          p.ackSeq = next.seq;
          p.lastInput = { ...next.input, quickTurn: false };
        } else {
          input = p.lastInput; // no input arrived this tick: keep the last stick position
        }
        stepPlane(p.state, input, DT);
      } else {
        const t = p.target!;
        const s = p.state;
        if (Math.hypot(t.x - s.x, t.y - s.y, t.z - s.z) < 60) p.target = botTarget();
        stepPlane(s, steerToward(s, p.target!.x, p.target!.y, p.target!.z), DT);
      }
    }
    // 30 Hz sim, 20 Hz snapshots: send on 2 of every 3 ticks
    if (this.tick % 3 !== 0) this.sendSnapshots();
  }

  private sendSnapshots() {
    const all = [...this.pilots.values()];
    for (const p of all) {
      if (!p.socket || p.socket.readyState !== p.socket.OPEN) continue;
      const others = all.filter((o) => o.id !== p.id).map((o) => ({ id: o.id, s: o.state }));
      const buf = encodeSnapshot(this.tick, p.ackSeq, p.state, others);
      this.bytesSent += buf.byteLength;
      p.socket.send(buf);
    }
  }

  private broadcastRoster() {
    const msg: RosterMsg = {
      t: "roster",
      players: [...this.pilots.values()].map((p) => ({ id: p.id, name: p.name, bot: !p.socket, color: p.color })),
    };
    for (const p of this.pilots.values()) if (p.socket) this.sendJson(p.socket, msg);
  }

  private sendJson(socket: WebSocket, msg: ServerJson) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
  }
}
