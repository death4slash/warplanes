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
  // mid-air collisions
  collisionRadius: 9, // metres between plane centres
  collisionDamage: 55, // to both planes: two bumps and you're done
  // aim help for phones and tablets: a wider cone than the mouse gets
  touchAimAssist: 0.09, // radians (~5 degrees)
} as const;

/** Killstreak rewards. The streak resets when you go down. */
export const STREAK = {
  missileEvery: 3, // a homing missile at 3, 6, 9... kills in a row
  overdriveAt: 5, // gun overdrive at 5 in a row
  missileMax: 3,
  missileSpeed: 230, // m/s on top of the plane's own speed
  missileTurn: 2.4, // rad/s it can turn while chasing
  missileLife: 5, // seconds
  missileDamage: 70,
  missileRadius: 14,
  missileLockCos: Math.cos(0.45), // locks onto a plane within ~26 degrees of your nose
  overdriveTime: 8, // seconds
  overdriveFireInterval: 0.06,
  overdriveDamage: 9,
} as const;

/** Heal and shield orbs floating in the sky. */
export const PICKUPS = {
  count: 5,
  radius: 20, // fly within this many metres to grab one
  respawnTime: 18,
  heal: 45,
  shieldTime: 6,
} as const;

export const IDLE_INPUT: ShipInput = { turn: 0, pitch: 0, boost: false, quickTurn: false, fire: false };
export type ShipInput = FlightInput & { fire: boolean; missile?: boolean };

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
  /** kills since last going down */
  streak: number;
  missiles: number;
  /** seconds of gun overdrive left */
  overdrive: number;
  /** playing on a phone or tablet: gets a wider aim-assist cone */
  touch: boolean;
  bumpCooldown: number;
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
  damage: number;
}

export interface Missile {
  id: number;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number;
  owner: number;
  target: number; // pilot id, or -1 to fly straight
}

export type PickupKind = "heal" | "shield";
export interface Pickup { id: number; kind: PickupKind; x: number; y: number; z: number; active: boolean; respawnIn: number }

export type GameEvent =
  | { type: "hit"; shooter: number; target: number; health: number }
  | { type: "kill"; killer: number; victim: number; cause: KillCause }
  | { type: "respawn"; id: number }
  | { type: "collision"; a: number; b: number }
  | { type: "missile_fired"; id: number; owner: number; target: number }
  | { type: "missile_boom"; id: number; x: number; y: number; z: number }
  | { type: "reward"; id: number; kind: "missile" | "overdrive" }
  | { type: "pickup"; pickup: number; pilot: number; kind: PickupKind }
  | { type: "pickups_changed" };
export type KillCause = "shot" | "crash" | "collision" | "missile";

let seed = 12345;
export function setSimSeed(s: number) { seed = s >>> 0 || 1; }
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

export function spawnState(): PlaneState {
  const a = rnd() * Math.PI * 2;
  const r = WORLD.islandRadius + 50;
  return createPlane(Math.sin(a) * r, 180 + rnd() * 60, Math.cos(a) * r, a);
}

function pickupSpot() {
  const a = rnd() * Math.PI * 2, r = 150 + rnd() * 700;
  const x = Math.sin(a) * r, z = Math.cos(a) * r;
  return { x, y: Math.max(0, terrainHeight(x, z)) + 110 + rnd() * 180, z };
}

function botWaypoint() {
  const a = rnd() * Math.PI * 2, r = 200 + rnd() * 700;
  const x = Math.sin(a) * r, z = Math.cos(a) * r;
  return { x, y: Math.max(0, terrainHeight(x, z)) + 80 + rnd() * 200, z };
}

export class World {
  pilots = new Map<number, Pilot>();
  bullets: Bullet[] = [];
  missiles: Missile[] = [];
  pickups: Pickup[] = [];
  tick = 0;
  events: GameEvent[] = [];
  private nextMissileId = 1;

  constructor() {
    for (let i = 0; i < PICKUPS.count; i++) {
      this.pickups.push({ id: i, kind: i % 5 < 3 ? "heal" : "shield", ...pickupSpot(), active: true, respawnIn: 0 });
    }
  }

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
      streak: 0, missiles: 0, overdrive: 0, touch: false, bumpCooldown: 0,
      target: bot ? botWaypoint() : undefined, aimJitter: bot ? 0.5 + rnd() : undefined,
    };
    this.pilots.set(id, p);
    return p;
  }

  removePilot(id: number) {
    this.pilots.delete(id);
    this.bullets = this.bullets.filter((b) => b.owner !== id);
    this.missiles = this.missiles.filter((m) => m.owner !== id);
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
      p.bumpCooldown = Math.max(0, p.bumpCooldown - dt);
      p.overdrive = Math.max(0, p.overdrive - dt);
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
        p.fireCooldown = p.overdrive > 0 ? STREAK.overdriveFireInterval : COMBAT.fireInterval;
      }
      if (input.missile && p.missiles > 0) this.launchMissile(p);
    }
    this.checkCollisions();
    this.checkPickups(dt);
    // position history for lag compensation
    for (const p of this.pilots.values()) {
      p.history.unshift({ x: p.state.x, y: p.state.y, z: p.state.z });
      if (p.history.length > COMBAT.historyTicks) p.history.pop();
    }
    this.moveBullets(dt);
    this.moveMissiles(dt);
  }

  // ---------- mid-air collisions ----------
  private checkCollisions() {
    const ps = [...this.pilots.values()].filter((p) => p.alive && !p.benched);
    const r2 = COMBAT.collisionRadius * COMBAT.collisionRadius;
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i], b = ps[j];
        if (!a.alive || !b.alive || a.bumpCooldown > 0 || b.bumpCooldown > 0) continue;
        const dx = b.state.x - a.state.x, dy = b.state.y - a.state.y, dz = b.state.z - a.state.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > r2) continue;
        // knock them apart so they don't stay locked together
        const d = Math.sqrt(d2) || 1;
        const push = (COMBAT.collisionRadius - d) / 2 + 2;
        a.state.x -= (dx / d) * push; a.state.y -= (dy / d) * push; a.state.z -= (dz / d) * push;
        b.state.x += (dx / d) * push; b.state.y += (dy / d) * push; b.state.z += (dz / d) * push;
        a.bumpCooldown = b.bumpCooldown = 1;
        this.events.push({ type: "collision", a: a.id, b: b.id });
        // a shield protects you, but the other plane still takes the hit
        if (a.shield === 0) this.damage(a, b.id, COMBAT.collisionDamage, "collision");
        if (b.shield === 0) this.damage(b, a.id, COMBAT.collisionDamage, "collision");
      }
    }
  }

  // ---------- pickups ----------
  private checkPickups(dt: number) {
    const r2 = PICKUPS.radius * PICKUPS.radius;
    for (const k of this.pickups) {
      if (!k.active) {
        k.respawnIn -= dt;
        if (k.respawnIn <= 0) {
          Object.assign(k, pickupSpot(), { active: true, respawnIn: 0 });
          this.events.push({ type: "pickups_changed" });
        }
        continue;
      }
      for (const p of this.pilots.values()) {
        if (!p.alive || p.benched) continue;
        if (k.kind === "heal" && p.health >= COMBAT.maxHealth) continue; // leave it for someone who needs it
        const dx = p.state.x - k.x, dy = p.state.y - k.y, dz = p.state.z - k.z;
        if (dx * dx + dy * dy + dz * dz > r2) continue;
        if (k.kind === "heal") p.health = Math.min(COMBAT.maxHealth, p.health + PICKUPS.heal);
        else p.shield = Math.max(p.shield, PICKUPS.shieldTime);
        k.active = false;
        k.respawnIn = PICKUPS.respawnTime;
        this.events.push({ type: "pickup", pickup: k.id, pilot: p.id, kind: k.kind }, { type: "pickups_changed" });
        break;
      }
    }
  }

  // ---------- homing missiles ----------
  private launchMissile(p: Pilot) {
    p.missiles--;
    const s = p.state;
    const [fx, fy, fz] = forwardVector(s);
    // lock onto the plane nearest your nose, if one is in front
    let target = -1, best = STREAK.missileLockCos;
    for (const t of this.pilots.values()) {
      if (t.id === p.id || !t.alive || t.benched) continue;
      const dx = t.state.x - s.x, dy = t.state.y - s.y, dz = t.state.z - s.z;
      const d = Math.hypot(dx, dy, dz) || 1;
      if (d > 1200) continue;
      const cos = (dx * fx + dy * fy + dz * fz) / d;
      if (cos > best) { best = cos; target = t.id; }
    }
    const v = STREAK.missileSpeed + s.speed;
    const m: Missile = {
      id: (this.nextMissileId = (this.nextMissileId % 65535) + 1),
      x: s.x + fx * 9, y: s.y + fy * 9 - 1.5, z: s.z + fz * 9,
      vx: fx * v, vy: fy * v, vz: fz * v, life: STREAK.missileLife, owner: p.id, target,
    };
    this.missiles.push(m);
    this.events.push({ type: "missile_fired", id: m.id, owner: p.id, target });
  }

  private moveMissiles(dt: number) {
    const keep: Missile[] = [];
    const r2 = STREAK.missileRadius * STREAK.missileRadius;
    for (const m of this.missiles) {
      const t = this.pilots.get(m.target);
      const speed = Math.hypot(m.vx, m.vy, m.vz);
      if (t && t.alive && !t.benched) {
        // turn toward the target, limited by how hard a missile can turn
        let dx = t.state.x - m.x, dy = t.state.y - m.y, dz = t.state.z - m.z;
        const dl = Math.hypot(dx, dy, dz) || 1;
        dx /= dl; dy /= dl; dz /= dl;
        let ux = m.vx / speed, uy = m.vy / speed, uz = m.vz / speed;
        const ang = Math.acos(Math.max(-1, Math.min(1, ux * dx + uy * dy + uz * dz)));
        const k = ang > 1e-4 ? Math.min(1, (STREAK.missileTurn * dt) / ang) : 1;
        ux += (dx - ux) * k; uy += (dy - uy) * k; uz += (dz - uz) * k;
        const ul = Math.hypot(ux, uy, uz) || 1;
        m.vx = (ux / ul) * speed; m.vy = (uy / ul) * speed; m.vz = (uz / ul) * speed;
      }
      const x1 = m.x + m.vx * dt, y1 = m.y + m.vy * dt, z1 = m.z + m.vz * dt;
      let hit: Pilot | null = null;
      for (const p of this.pilots.values()) {
        if (p.id === m.owner || !p.alive || p.benched) continue;
        if (segPointDist2(m.x, m.y, m.z, x1, y1, z1, p.state.x, p.state.y, p.state.z) < r2) { hit = p; break; }
      }
      m.x = x1; m.y = y1; m.z = z1;
      m.life -= dt;
      const ground = m.y <= Math.max(0, terrainHeight(m.x, m.z));
      if (hit || ground || m.life <= 0) {
        if (hit && hit.shield === 0) this.damage(hit, m.owner, STREAK.missileDamage, "missile");
        this.events.push({ type: "missile_boom", id: m.id, x: m.x, y: m.y, z: m.z });
        continue;
      }
      keep.push(m);
    }
    this.missiles = keep;
  }

  private fire(p: Pilot) {
    const s = p.state;
    const spread = p.bot ? COMBAT.botSpread * (p.aimJitter ?? 1) : COMBAT.spread;
    const damage = p.overdrive > 0 ? STREAK.overdriveDamage : COMBAT.damage;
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
      life: COMBAT.bulletLife, owner: p.id, rewind: p.bot ? 0 : COMBAT.rewindTicks, damage,
    });
  }

  private assistTarget(p: Pilot, fx: number, fy: number, fz: number, v: number): [number, number, number] | null {
    const s = p.state;
    let best: [number, number, number] | null = null, bestCos = Math.cos(p.touch ? COMBAT.touchAimAssist : COMBAT.aimAssist);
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
      if (hit) { this.damage(hit, b.owner, b.damage, "shot"); continue; }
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

  private damage(t: Pilot, shooter: number, amount: number, cause: KillCause) {
    if (!t.alive) return;
    t.health = Math.max(0, t.health - amount);
    if (shooter >= 0) { t.lastHitBy = shooter; t.lastHitAt = this.tick; }
    this.events.push({ type: "hit", shooter, target: t.id, health: t.health });
    if (t.health > 0) return;
    t.alive = false;
    t.firing = false;
    t.respawnIn = COMBAT.respawnTime;
    t.deaths++;
    t.streak = 0;
    t.overdrive = 0;
    // a crash soon after being shot counts for the shooter
    let killer = shooter;
    if (killer < 0 && this.tick - t.lastHitAt < 150) killer = t.lastHitBy;
    const k = this.pilots.get(killer);
    if (k && k.id !== t.id) {
      k.kills++;
      if (k.alive) {
        k.streak++;
        if (k.streak % STREAK.missileEvery === 0 && k.missiles < STREAK.missileMax) {
          k.missiles++;
          this.events.push({ type: "reward", id: k.id, kind: "missile" });
        }
        if (k.streak === STREAK.overdriveAt) {
          k.overdrive = STREAK.overdriveTime;
          this.events.push({ type: "reward", id: k.id, kind: "overdrive" });
        }
      }
    }
    this.events.push({ type: "kill", killer: k ? k.id : -1, victim: t.id, cause });
  }

  /** Take a plane out of the sky without counting a death (lobby, results). */
  bench(p: Pilot) {
    p.benched = true;
    p.alive = false;
    p.respawnIn = 0;
    p.firing = false;
    p.streak = 0; p.missiles = 0; p.overdrive = 0;
    this.bullets = this.bullets.filter((b) => b.owner !== p.id);
  }

  /** Put a benched plane back in the sky at a fresh spawn point. */
  unbench(p: Pilot) {
    p.benched = false;
    this.respawn(p);
  }

  /** Start of a match: everyone's score back to zero. */
  resetScores() {
    for (const p of this.pilots.values()) { p.kills = 0; p.deaths = 0; p.streak = 0; p.missiles = 0; p.overdrive = 0; }
    this.missiles = [];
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
      return { ...steerToward(s, p.target!.x, p.target!.y, p.target!.z), fire: false, missile: false };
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
    if (bestScore < 35) steer.pitch = s.y > o.y ? 1 : -1; // pull up or dive to avoid a head-on crash
    return { ...steer, boost: bestScore > 500, fire: cos > 0.985 && bestScore < 480, missile: p.missiles > 0 && cos > 0.95 && bestScore < 800 };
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
