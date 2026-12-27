// End-to-end check of the game server with scripted players (no browser needed).
// Run: npm run test:mp
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { stepPlane, type PlaneState } from "../../shared/flight.ts";
import type { ShipInput } from "../../shared/sim.ts";
import { decodeSnapshot, encodeInput, seqNewer, TICK_RATE, type RosterMsg, type Snapshot } from "../../shared/protocol.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3999;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["--import", "tsx", path.join(here, "../src/index.ts")], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise<void>((resolve) => server.stdout!.on("data", (d) => String(d).includes("server on") && resolve()));

class Bot {
  ws: WebSocket;
  id = -1;
  roster: RosterMsg["players"] = [];
  botsOn: boolean | null = null;
  phase = "";
  timeLeft = 0;
  last: Snapshot | null = null;
  snapshots = 0;
  bytes = 0;
  seq = 0;
  pending: { seq: number; input: ShipInput }[] = [];
  predicted: PlaneState | null = null;
  maxPredictionError = 0;
  errorSum = 0;
  errorCount = 0;

  constructor(room: string, name: string) {
    this.ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    this.ws.on("open", () => this.ws.send(JSON.stringify({ t: "join", room, name })));
    this.ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        const m = JSON.parse(String(data));
        if (m.t === "welcome") this.id = m.id;
        if (m.t === "roster") { this.roster = m.players; this.botsOn = m.bots; this.phase = m.phase; this.timeLeft = m.timeLeft; }
        return;
      }
      const buf = data as Buffer;
      this.bytes += buf.byteLength;
      const snap = decodeSnapshot(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))!;
      assert.ok(snap, "snapshot decodes");
      this.snapshots++;
      this.last = snap;
      // same reconciliation as the browser: server state + replay of unacknowledged inputs
      const s = snap.own!;
      this.pending = this.pending.filter((p) => seqNewer(p.seq, snap.ackSeq));
      for (const p of this.pending) stepPlane(s, p.input, 1 / TICK_RATE);
      if (this.predicted && this.snapshots > 5) {
        const err = Math.hypot(this.predicted.x - s.x, this.predicted.y - s.y, this.predicted.z - s.z);
        this.maxPredictionError = Math.max(this.maxPredictionError, err);
        this.errorSum += err;
        this.errorCount++;
      }
      this.predicted = s;
    });
  }

  send(input: ShipInput) {
    if (!this.predicted) return;
    this.seq = (this.seq + 1) & 0xffff;
    this.pending.push({ seq: this.seq, input });
    stepPlane(this.predicted, input, 1 / TICK_RATE);
    this.ws.send(encodeInput(this.seq, input));
  }
  humans() { return this.roster.filter((p) => !p.bot).length; }
}

try {
  const a = new Bot("room-one", "Alice");
  await sleep(400);
  assert.ok(a.id > 0, "A got an id");
  assert.equal(a.humans(), 1);
  assert.equal(a.phase, "lobby", "a new room starts in the lobby");
  assert.equal(a.last!.ownStatus!.alive, false, "you wait on the joining screen, not in the sky");
  assert.equal(a.last!.others.length, 0, "bots are off by default");
  assert.equal(a.botsOn, false, "roster says bots are off");
  a.ws.send(JSON.stringify({ t: "bots", on: true }));
  await sleep(300);
  assert.equal(a.botsOn, true, "turning bots on reaches the roster");
  assert.equal(a.last!.others.length, 3, "bots fill the room to 4 planes");

  const b = new Bot("room-one", "Bob");
  const c = new Bot("room-two", "Cara");
  await sleep(400);
  assert.equal(a.humans(), 2, "A sees B join");
  assert.equal(c.humans(), 1, "rooms are separate");
  assert.equal(c.last!.others.length, 0, "the other room still has no bots");

  // Ready up: the countdown waits for everyone
  a.ws.send(JSON.stringify({ t: "ready", on: true }));
  await sleep(300);
  assert.equal(a.phase, "lobby", "one of two ready is not enough");
  b.ws.send(JSON.stringify({ t: "ready", on: true }));
  await sleep(300);
  assert.equal(a.phase, "countdown", "everyone ready starts the countdown");
  b.ws.send(JSON.stringify({ t: "ready", on: false }));
  await sleep(300);
  assert.equal(a.phase, "lobby", "un-readying cancels the countdown");
  b.ws.send(JSON.stringify({ t: "ready", on: true }));
  await sleep(3500);
  assert.equal(a.phase, "match", "the match starts after the countdown");
  assert.ok(a.last!.ownStatus!.alive, "A is flying");
  assert.equal(a.last!.others.length, 3, "a player replaced a bot");
  assert.ok(a.timeLeft > 170 && a.timeLeft <= 180, `the match runs about 3 minutes (${a.timeLeft.toFixed(1)}s left)`);
  // start prediction tracking fresh now that the plane is in the sky
  for (const p of [a, b]) { p.predicted = null; p.pending = []; p.maxPredictionError = 0; p.errorSum = 0; p.errorCount = 0; p.snapshots = 0; }
  await sleep(300);

  // A newcomer mid-match waits until they jump in
  const d = new Bot("room-one", "Dee");
  await sleep(400);
  assert.equal(d.last!.ownStatus!.alive, false, "a late joiner starts on the joining screen");
  d.ws.send(JSON.stringify({ t: "jump_in" }));
  await sleep(300);
  assert.ok(d.last!.ownStatus!.alive, "jumping in puts them in the sky");
  d.ws.close();

  // A turns hard right for 2 seconds at 30 inputs per second, B flies level
  const startYaw = a.predicted!.yaw;
  const t0 = Date.now(), bytes0 = a.bytes;
  for (let i = 0; i < 60; i++) {
    a.send({ turn: 1, pitch: 0.3, boost: i < 30, quickTurn: false, fire: i % 2 === 0 });
    b.send({ turn: 0, pitch: 0, boost: false, quickTurn: false, fire: false });
    await sleep(1000 / TICK_RATE);
  }
  await sleep(300);
  const secs = (Date.now() - t0) / 1000;
  const kbps = (a.bytes - bytes0) / 1024 / secs;

  assert.ok(a.last!.own!.yaw < startYaw - 0.8, `A turned right on the server (yaw ${startYaw.toFixed(2)} -> ${a.last!.own!.yaw.toFixed(2)})`);
  const aSeenByB = b.last!.others.find((p) => p.id === a.id)!;
  assert.ok(aSeenByB, "B sees A's plane");
  assert.ok(aSeenByB.alive && aSeenByB.health > 0, "B sees A's health and status");
  assert.ok(a.last!.ownStatus && a.last!.ownStatus.health > 0, "A gets its own health");
  const dist = Math.hypot(aSeenByB.x - a.last!.own!.x, aSeenByB.y - a.last!.own!.y, aSeenByB.z - a.last!.own!.z);
  assert.ok(dist < 10, `B's view of A matches the server within one snapshot (${dist.toFixed(1)} m)`);
  // Timer jitter means the server sometimes steps a tick with no new input; the
  // browser hides these small corrections by fading them out over ~0.1 s.
  const meanErr = a.errorSum / Math.max(1, a.errorCount);
  assert.ok(a.maxPredictionError < 8, `prediction correction stays under ~1.5 ticks of travel (${a.maxPredictionError.toFixed(2)} m)`);
  assert.ok(a.snapshots / ((Date.now() - t0) / 1000 + 0.8) > 14, "about 20 snapshots a second");

  b.ws.close();
  await sleep(300);
  assert.equal(a.humans(), 1, "A sees B leave");
  assert.equal(a.last!.others.length, 3, "a bot refills the empty seat");
  a.ws.send(JSON.stringify({ t: "bots", on: false }));
  await sleep(300);
  assert.equal(a.last!.others.length, 0, "turning bots off removes them");

  console.log(`multiplayer: all checks passed · ${kbps.toFixed(2)} KB/s per player with 4 planes · prediction correction avg ${meanErr.toFixed(2)} m, worst ${a.maxPredictionError.toFixed(2)} m`);
  a.ws.close();
  c.ws.close();
} finally {
  server.kill();
}
