// Game rooms: one per Discord launch (instanceId). Each room runs a shared
// World (flight, bullets, health); browsers only send inputs and draw what
// they're told, so the server decides every hit.
import type { WebSocket } from "ws";
import { World, IDLE_INPUT, type Pilot, type ShipInput } from "../../shared/sim.ts";
import {
  decodeInput, encodeSnapshot, MAX_PLAYERS, MIN_PLANES, PLANE_COLORS, seqNewer, TICK_RATE,
  COUNTDOWN_SECONDS, MATCH_SECONDS, RESULTS_SECONDS,
  type Phase, type RosterMsg, type ServerJson,
} from "../../shared/protocol.ts";

const DT = 1 / TICK_RATE;
const MAX_QUEUED_INPUTS = 6; // drop old inputs if a client runs fast; room for a short server hiccup
const BOT_COLOR = 0x5a6f8c;

interface Client {
  pilot: Pilot;
  socket: WebSocket;
  queue: { seq: number; input: ShipInput }[];
  lastInput: ShipInput;
  ackSeq: number;
  lastSeq: number | null;
  ready: boolean;
}

export class Room {
  private world = new World();
  private clients = new Map<number, Client>();
  private timer: NodeJS.Timeout;
  bytesSent = 0;
  /** Bots are off until someone in the room turns them on. */
  bots = false;
  phase: Phase = "lobby";
  /** ticks left in the current phase (countdown, match, results) */
  private phaseTicks = 0;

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

  get humanCount() { return this.clients.size; }

  join(socket: WebSocket, name: string, touch = false): Client | null {
    if (this.humanCount >= MAX_PLAYERS) return null;
    // a real player replaces a bot
    const bot = [...this.world.pilots.values()].find((p) => p.bot);
    if (bot) this.world.removePilot(bot.id);
    const used = new Set([...this.world.pilots.values()].map((p) => p.color));
    const color = PLANE_COLORS.find((c) => !used.has(c)) ?? PLANE_COLORS[this.clients.size % PLANE_COLORS.length];
    const pilot = this.world.addPilot(name.slice(0, 32), color, false);
    if (!pilot.name) pilot.name = `Pilot ${pilot.id}`;
    pilot.touch = touch;
    this.world.bench(pilot); // everyone starts on the joining screen
    const client: Client = { pilot, socket, queue: [], lastInput: IDLE_INPUT, ackSeq: 0, lastSeq: null, ready: false };
    this.clients.set(pilot.id, client);
    this.fillBots();
    this.checkReady(); // a newcomer who isn't ready yet holds back a countdown
    this.sendJson(socket, { t: "welcome", id: pilot.id, room: this.id });
    this.sendJson(socket, this.pickupsMsg());
    this.broadcastRoster();
    return client;
  }

  leave(client: Client) {
    this.clients.delete(client.pilot.id);
    this.world.removePilot(client.pilot.id);
    if (this.clients.size === 0) {
      clearInterval(this.timer);
      this.onEmpty(this);
      return;
    }
    this.fillBots();
    this.checkReady();
    this.broadcastRoster();
  }

  /** Lobby: tick Ready. When every player in the room is ready, the countdown starts. */
  setReady(client: Client, on: boolean) {
    if (this.phase !== "lobby" && this.phase !== "countdown") return;
    client.ready = on;
    this.checkReady();
    this.broadcastRoster();
  }

  /** Join a match that is already running. */
  jumpIn(client: Client) {
    if (this.phase !== "match" || !client.pilot.benched) return;
    client.ready = true;
    this.world.unbench(client.pilot);
    this.broadcastRoster();
  }

  private checkReady() {
    const all = [...this.clients.values()];
    const allReady = all.length > 0 && all.every((c) => c.ready);
    if (this.phase === "lobby" && allReady) this.setPhase("countdown");
    else if (this.phase === "countdown" && !allReady) this.setPhase("lobby");
  }

  private setPhase(phase: Phase) {
    const prev = this.phase;
    this.phase = phase;
    if (phase === "countdown") this.phaseTicks = COUNTDOWN_SECONDS * TICK_RATE;
    else if (phase === "match") {
      this.phaseTicks = MATCH_SECONDS * TICK_RATE;
      this.world.resetScores();
      for (const c of this.clients.values()) if (c.ready) this.world.unbench(c.pilot);
    } else if (phase === "results") {
      this.phaseTicks = RESULTS_SECONDS * TICK_RATE;
      for (const c of this.clients.values()) this.world.bench(c.pilot);
    } else {
      // back to the lobby: after a match everyone readies up again; a cancelled countdown keeps who was ready
      if (prev === "results") for (const c of this.clients.values()) c.ready = false;
      this.phaseTicks = 0;
    }
  }

  private advancePhase() {
    if (this.phase === "lobby") return;
    if (--this.phaseTicks > 0) return;
    const next: Record<Phase, Phase> = { lobby: "lobby", countdown: "match", match: "results", results: "lobby" };
    this.setPhase(next[this.phase]);
    this.broadcastRoster();
  }

  onMessage(client: Client, data: Uint8Array) {
    const msg = decodeInput(data);
    if (!msg) return;
    if (client.lastSeq !== null && !seqNewer(msg.seq, client.lastSeq)) return; // old or repeated
    client.lastSeq = msg.seq;
    client.queue.push(msg);
    while (client.queue.length > MAX_QUEUED_INPUTS) {
      const dropped = client.queue.shift()!;
      client.ackSeq = dropped.seq; // tell the client this one is done
    }
  }

  setBots(on: boolean) {
    if (on === this.bots) return;
    this.bots = on;
    if (!on) for (const p of [...this.world.pilots.values()]) if (p.bot) this.world.removePilot(p.id);
    this.fillBots();
    this.broadcastRoster();
  }

  private fillBots() {
    while (this.bots && this.world.pilots.size < MIN_PLANES) {
      const p = this.world.addPilot("", BOT_COLOR, true);
      p.name = `Bot ${p.id}`;
    }
  }

  private step() {
    const inputs = new Map<number, ShipInput>();
    for (const c of this.clients.values()) {
      const next = c.queue.shift();
      if (next) {
        inputs.set(c.pilot.id, next.input);
        c.ackSeq = next.seq;
        c.lastInput = { ...next.input, quickTurn: false };
      } else {
        inputs.set(c.pilot.id, c.lastInput); // no input arrived this tick: keep the last stick position
      }
    }
    this.world.step(DT, inputs);
    this.advancePhase();

    let rosterChanged = false;
    let pickupsChanged = false;
    for (const e of this.world.events) {
      if (e.type === "hit") {
        const msg: ServerJson = { t: "hit", by: e.shooter, target: e.target, health: e.health };
        for (const id of new Set([e.shooter, e.target])) {
          const c = this.clients.get(id);
          if (c) this.sendJson(c.socket, msg);
        }
      } else if (e.type === "kill") {
        const msg: ServerJson = { t: "kill", killer: e.killer, victim: e.victim, cause: e.cause };
        for (const c of this.clients.values()) this.sendJson(c.socket, msg);
        rosterChanged = true;
      } else if (e.type === "collision") {
        for (const id of [e.a, e.b]) { const c = this.clients.get(id); if (c) this.sendJson(c.socket, { t: "bump" }); }
      } else if (e.type === "missile_fired") {
        const msg: ServerJson = { t: "missile", owner: e.owner, target: e.target };
        for (const id of new Set([e.owner, e.target])) { const c = this.clients.get(id); if (c) this.sendJson(c.socket, msg); }
      } else if (e.type === "reward") {
        const c = this.clients.get(e.id);
        if (c) this.sendJson(c.socket, { t: "reward", kind: e.kind });
      } else if (e.type === "pickup") {
        const c = this.clients.get(e.pilot);
        if (c) this.sendJson(c.socket, { t: "picked", kind: e.kind });
      } else if (e.type === "pickups_changed") {
        pickupsChanged = true;
      }
    }
    if (pickupsChanged) this.broadcastPickups();
    this.world.events.length = 0;
    if (rosterChanged) this.broadcastRoster();

    // one snapshot per tick: evenly spaced, so other planes move smoothly
    this.sendSnapshots();
  }

  private sendSnapshots() {
    const all = [...this.world.pilots.values()];
    const status = (p: Pilot) => ({ health: p.health, alive: p.alive, shield: p.shield > 0, firing: p.firing });
    const missiles = this.world.missiles.map((m) => ({ id: m.id, x: m.x, y: m.y, z: m.z }));
    for (const c of this.clients.values()) {
      if (c.socket.readyState !== c.socket.OPEN) continue;
      const me = c.pilot;
      const others = all.filter((o) => o.id !== me.id && !o.benched).map((o) => ({ id: o.id, s: o.state, st: status(o) }));
      const own = { ...status(me), respawnIn: Math.max(0, me.respawnIn), missiles: me.missiles, overdrive: me.overdrive, streak: me.streak };
      const buf = encodeSnapshot(this.world.tick, c.ackSeq, { s: me.state, st: own }, others, missiles);
      this.bytesSent += buf.byteLength;
      c.socket.send(buf);
    }
  }

  private pickupsMsg(): ServerJson {
    return { t: "pickups", list: this.world.pickups.map((k) => ({ id: k.id, kind: k.kind, x: k.x, y: k.y, z: k.z, active: k.active })) };
  }

  private broadcastPickups() {
    const msg = this.pickupsMsg();
    for (const c of this.clients.values()) this.sendJson(c.socket, msg);
  }

  private broadcastRoster() {
    const msg: RosterMsg = {
      t: "roster",
      bots: this.bots,
      phase: this.phase,
      timeLeft: this.phaseTicks / TICK_RATE,
      players: [...this.world.pilots.values()].map((p) => ({
        id: p.id, name: p.name, bot: p.bot, color: p.color, kills: p.kills, deaths: p.deaths,
        ready: p.bot || !!this.clients.get(p.id)?.ready, playing: !p.benched,
      })),
    };
    for (const c of this.clients.values()) this.sendJson(c.socket, msg);
  }

  private sendJson(socket: WebSocket, msg: ServerJson) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
  }
}
