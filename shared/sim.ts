// Shared game simulation: planes, bullets, health, shoot-downs and respawns.
// The server runs one World per room. Practice mode runs the same World in
// the browser, so offline and online play follow the same rules.
import {
  createPlane, forwardVector, stepPlane, steerToward, terrainHeight, FLIGHT, WORLD,
  type FlightInput, type PlaneState,
} from "./flight.ts";

export const COMBAT = {
  maxHealth: 100,
  damage: 6, // per bullet: about 17 hits to shoot a plane down
  fireInterval: 0.1, // seconds between shots (10 per second)
  bulletSpeed: 420, // m/s, added to the plane's own speed
  bulletLife: 1.4, // seconds (about 600 m of range)
  hitRadius: 9, // metres around a plane's centre
  aimAssist: 0.05, // radians (~3 degrees): a player's bullets bend onto a target this close to the gun line
  spread: 0.006, // radians of random spread for players
  botSpread: 0.03,
  respawnTime: 3, // seconds after being shot down
  shieldTime: 3, // seconds of protection after respawning
  crashDamage: 35, // hitting the ground nose-first
  rewindTicks: 4, // lag compensation for human shooters (~130 ms at 30 Hz)
  historyTicks: 10,
} as const;

export const IDLE_INPUT: FlightInput & { fire: boolean } = { turn: 0, pitch: 0, boost: false, quickTurn: false, fire: false };
export type ShipInput = FlightInput & { fire: boolean };

export interface Pilot {
  id: number;
  name: string;
  color: number;
  bot: boolean;
  state: PlaneState;
  health: number;
  alive: boolean;
  respawnIn: number;
  shield: number;
  kills: number;
  deaths: number;
  firing: boolean;
  fireCooldown: number;
  lastHitBy: number; // pilot id, or -1
  lastHitAt: number; // tick
  crashCooldown: number;
  /** Sitting out (lobby, results, or joined mid-match and not in yet): not flying, not a target. */
  benched: boolean;
  history: { x: number; y: number; z: number }[]; // newest first
  // bots
  target?: { x: number; y: number; z: number };
  aimJitter?: number;
}

export interface Bullet {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number;
  owner: number;
  rewind: number;
}

export type GameEvent =
  | { type: "hit"; shooter: number; target: number; health: number }
  | { type: "kill"; killer: number; victim: number; cause: "shot" | "crash" }
  | { type: "respawn"; id: number };

let seed = 12345;
export function setSimSeed(s: number) { seed = s >>> 0 || 1; }
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

export function spawnState(): PlaneState {
  const a = rnd() * Math.PI * 2;
  const r = WORLD.islandRadius + 50;
  return createPlane(Math.sin(a) * r, 180 + rnd() * 60, Math.cos(a) * r, a);
}

function botWaypoint() {
  const a = rnd() * Math.PI * 2, r = 200 + rnd() * 700;
  const x = Math.sin(a) * r, z = Math.cos(a) * r;
  return { x, y: Math.max(0, terrainHeight(x, z)) + 80 + rnd() * 200, z };
}

export class World {
  pilots = new Map<number, Pilot>();
  bullets: Bullet[] = [];
  tick = 0;
  events: GameEvent[] = [];

  nextId(): number {
    for (let i = 1; i < 127; i++) if (!this.pilots.has(i)) return i;
    throw new Error("no free plane ids");
  }

  addPilot(name: string, color: number, bot: boolean): Pilot {
    const id = this.nextId();
    const p: Pilot = {
      id, name, color, bot, state: spawnState(), health: COMBAT.maxHealth, alive: true, respawnIn: 0,
      shield: COMBAT.shieldTime, kills: 0, deaths: 0, firing: false, fireCooldown: 0,
      lastHitBy: -1, lastHitAt: -1000, crashCooldown: 0, history: [], benched: false,
      target: bot ? botWaypoint() : undefined, aimJitter: bot ? 0.5 + rnd() : undefined,
    };
    this.pilots.set(id, p);
    return p;
  }

  removePilot(id: number) {
    this.pilots.delete(id);
    this.bullets = this.bullets.filter((b) => b.owner !== id);
  }

  /** Advance the world by one tick. inputs holds the human players' inputs. */
  step(dt: number, inputs: Map<number, ShipInput>) {
    this.tick++;
    for (const p of this.pilots.values()) {
      if (p.benched) continue;
      if (!p.alive) {
        p.respawnIn -= dt;
        if (p.respawnIn <= 0) this.respawn(p);
        continue;
      }
      p.shield = Math.max(0, p.shield - dt);
      p.crashCooldown = Math.max(0, p.crashCooldown - dt);
      const input = p.bot ? this.botInput(p) : inputs.get(p.id) ?? IDLE_INPUT;
      const prePitch = p.state.pitch;
      stepPlane(p.state, input, dt);
      this.checkCrash(p, prePitch);
      if (!p.alive) continue;

      // guns
      p.firing = input.fire;
      p.fireCooldown = Math.max(0, p.fireCooldown - dt);
      if (input.fire && p.fireCooldown === 0) {
        this.fire(p);
        p.fireCooldown = COMBAT.fireInterval;
      }
    }
    // position history for lag compensation
    for (const p of this.pilots.values()) {
      p.history.unshift({ x: p.state.x, y: p.state.y, z: p.state.z });
      if (p.history.length > COMBAT.historyTicks) p.history.pop();
    }
    this.moveBullets(dt);
  }

  private fire(p: Pilot) {
    const s = p.state;
    const spread = p.bot ? COMBAT.botSpread * (p.aimJitter ?? 1) : COMBAT.spread;
    const yaw = s.yaw + (rnd() - 0.5) * 2 * spread;
    const pitch = s.pitch + (rnd() - 0.5) * 2 * spread;
    let [fx, fy, fz] = forwardVector({ yaw, pitch });
    const v = COMBAT.bulletSpeed + s.speed;
    // Light aim assist for players: if a target's lead point is within a few degrees, aim at it
    if (!p.bot) {
      const lead = this.assistTarget(p, fx, fy, fz, v);
      if (lead) [fx, fy, fz] = lead;
    }
    this.bullets.push({
      x: s.x + fx * 7, y: s.y + fy * 7, z: s.z + fz * 7,
      vx: fx * v, vy: fy * v, vz: fz * v,
      life: COMBAT.bulletLife, owner: p.id, rewind: p.bot ? 0 : COMBAT.rewindTicks,
    });
  }

  private assistTarget(p: Pilot, fx: number, fy: number, fz: number, v: number): [number, number, number] | null {
    const s = p.state;
    let best: [number, number, number] | null = null, bestCos = Math.cos(COMBAT.aimAssist);
    for (const t of this.pilots.values()) {
      if (t.id === p.id || !t.alive || t.shield > 0) continue;
      // use where the shooter sees the target, like the hit check does
      const h = t.history[Math.min(COMBAT.rewindTicks, t.history.length - 1)] ?? t.state;
      const d = Math.hypot(h.x - s.x, h.y - s.y, h.z - s.z);
      if (d > v * COMBAT.bulletLife) continue;
      const tof = d / v;
      const [tx, ty, tz] = forwardVector(t.state);
      const lx = h.x + tx * t.state.speed * tof - s.x, ly = h.y + ty * t.state.speed * tof - s.y, lz = h.z + tz * t.state.speed * tof - s.z;
      const ll = Math.hypot(lx, ly, lz) || 1;
      const cos = (lx * fx + ly * fy + lz * fz) / ll;
      if (cos > bestCos) { bestCos = cos; best = [lx / ll, ly / ll, lz / ll]; }
    }
    return best;
  }

  private moveBullets(dt: number) {
    const r2 = COMBAT.hitRadius * COMBAT.hitRadius;
    const keep: Bullet[] = [];
    for (const b of this.bullets) {
      const x1 = b.x + b.vx * dt, y1 = b.y + b.vy * dt, z1 = b.z + b.vz * dt;
      let hit: Pilot | null = null;
      for (const t of this.pilots.values()) {
        if (t.id === b.owner || !t.alive || t.shield > 0) continue;
        // where the shooter saw this plane when they pulled the trigger
        const h = t.history[Math.min(b.rewind, t.history.length - 1)] ?? t.state;
        if (segPointDist2(b.x, b.y, b.z, x1, y1, z1, h.x, h.y, h.z) < r2) { hit = t; break; }
      }
      if (hit) { this.damage(hit, b.owner, COMBAT.damage, "shot"); continue; }
      b.x = x1; b.y = y1; b.z = z1;
      b.life -= dt;
      if (b.life > 0 && b.y > Math.max(0, terrainHeight(b.x, b.z))) keep.push(b);
    }
    this.bullets = keep;
  }

  private checkCrash(p: Pilot, prePitch: number) {
    const s = p.state;
    const floor = Math.max(0, terrainHeight(s.x, s.z)) + FLIGHT.minClearance;
    if (s.y <= floor + 0.01 && prePitch < -0.25 && p.crashCooldown === 0 && p.shield === 0) {
      p.crashCooldown = 1;
      this.damage(p, -1, COMBAT.crashDamage, "crash");
    }
  }

  private damage(t: Pilot, shooter: number, amount: number, cause: "shot" | "crash") {
    t.health = Math.max(0, t.health - amount);
    if (shooter >= 0) { t.lastHitBy = shooter; t.lastHitAt = this.tick; }
    this.events.push({ type: "hit", shooter, target: t.id, health: t.health });
    if (t.health > 0) return;
    t.alive = false;
    t.firing = false;
    t.respawnIn = COMBAT.respawnTime;
    t.deaths++;
    // a crash soon after being shot counts for the shooter
    let killer = shooter;
    if (killer < 0 && this.tick - t.lastHitAt < 150) killer = t.lastHitBy;
    const k = this.pilots.get(killer);
    if (k && k.id !== t.id) k.kills++;
    this.events.push({ type: "kill", killer: k ? k.id : -1, victim: t.id, cause });
  }

  /** Take a plane out of the sky without counting a death (lobby, results). */
  bench(p: Pilot) {
    p.benched = true;
    p.alive = false;
    p.respawnIn = 0;
    p.firing = false;
    this.bullets = this.bullets.filter((b) => b.owner !== p.id);
  }

  /** Put a benched plane back in the sky at a fresh spawn point. */
  unbench(p: Pilot) {
    p.benched = false;
    this.respawn(p);
  }

  /** Start of a match: everyone's score back to zero. */
  resetScores() {
    for (const p of this.pilots.values()) { p.kills = 0; p.deaths = 0; }
  }

  private respawn(p: Pilot) {
    p.state = spawnState();
    p.health = COMBAT.maxHealth;
    p.alive = true;
    p.shield = COMBAT.shieldTime;
    p.history = [];
    p.lastHitBy = -1;
    this.events.push({ type: "respawn", id: p.id });
  }

  /** Bots chase the nearest plane in front of them and fire when lined up. */
  private botInput(p: Pilot): ShipInput {
    const s = p.state;
    let best: Pilot | null = null, bestScore = Infinity;
    for (const o of this.pilots.values()) {
      if (o.id === p.id || !o.alive || o.shield > 0) continue;
      const d = Math.hypot(o.state.x - s.x, o.state.y - s.y, o.state.z - s.z);
      if (d < 900 && d < bestScore) { best = o; bestScore = d; }
    }
    if (!best) {
      const t = p.target!;
      if (Math.hypot(t.x - s.x, t.y - s.y, t.z - s.z) < 60) p.target = botWaypoint();
      return { ...steerToward(s, p.target!.x, p.target!.y, p.target!.z), fire: false };
    }
    // lead the target a little
    const o = best.state;
    const tof = bestScore / (COMBAT.bulletSpeed + s.speed);
    const [ox, oy, oz] = forwardVector(o);
    const lx = o.x + ox * o.speed * tof, ly = o.y + oy * o.speed * tof, lz = o.z + oz * o.speed * tof;
    const steer = steerToward(s, lx, ly, lz);
    const [fx, fy, fz] = forwardVector(s);
    const dx = lx - s.x, dy = ly - s.y, dz = lz - s.z;
    const dl = Math.hypot(dx, dy, dz) || 1;
    const cos = (fx * dx + fy * dy + fz * dz) / dl;
    return { ...steer, boost: bestScore > 500, fire: cos > 0.985 && bestScore < 480 };
  }
}

function segPointDist2(ax: number, ay: number, az: number, bx: number, by: number, bz: number, px: number, py: number, pz: number) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const len2 = abx * abx + aby * aby + abz * abz || 1;
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / len2));
  const cx = ax + abx * t - px, cy = ay + aby * t - py, cz = az + abz * t - pz;
  return cx * cx + cy * cy + cz * cz;
}
