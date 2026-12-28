// Combat checks for the shared simulation. Run: npm test
import assert from "node:assert/strict";
import { createPlane } from "./flight.ts";
import { World, COMBAT, IDLE_INPUT, PICKUPS, STREAK, setSimSeed, type ShipInput } from "./sim.ts";

const DT = 1 / 30;
setSimSeed(7);

// Two planes, A right behind B and flying the same way: A's guns should shoot B down
{
  const w = new World();
  const a = w.addPilot("A", 1, false), b = w.addPilot("B", 2, false);
  a.state = createPlane(0, 300, 0, 0);
  b.state = createPlane(0, 300, -150, 0);
  a.shield = 0; b.shield = 0;
  const inputs = new Map<number, ShipInput>([[a.id, { ...IDLE_INPUT, fire: true }], [b.id, IDLE_INPUT]]);
  let hits = 0, killed = false;
  for (let i = 0; i < 30 * 5 && !killed; i++) {
    w.step(DT, inputs);
    for (const e of w.events) {
      if (e.type === "hit" && e.target === b.id) hits++;
      if (e.type === "kill" && e.victim === b.id) { killed = true; assert.equal(e.killer, a.id); }
    }
    w.events.length = 0;
  }
  assert.ok(killed, `B was shot down (${hits} hits)`);
  assert.equal(a.kills, 1);
  assert.equal(b.deaths, 1);
  assert.equal(b.alive, false);
  assert.ok(hits >= Math.ceil(COMBAT.maxHealth / COMBAT.damage), "took enough hits");

  // B respawns after 3 seconds with full health and a shield
  for (let i = 0; i < 30 * (COMBAT.respawnTime + 0.2); i++) w.step(DT, inputs);
  assert.equal(b.alive, true);
  assert.equal(b.health, COMBAT.maxHealth);
}

// Shields block damage, and you can't shoot yourself
{
  const w = new World();
  const a = w.addPilot("A", 1, false), b = w.addPilot("B", 2, false);
  a.state = createPlane(0, 300, 0, 0);
  b.state = createPlane(0, 300, -120, 0);
  a.shield = 0; // b keeps its spawn shield
  const inputs = new Map<number, ShipInput>([[a.id, { ...IDLE_INPUT, fire: true }]]);
  for (let i = 0; i < 30 * 2; i++) w.step(DT, inputs);
  assert.equal(b.health, COMBAT.maxHealth, "shielded plane took no damage");
  assert.equal(a.health, COMBAT.maxHealth, "no self damage");
}

// Missing: a plane off to the side takes no damage
{
  const w = new World();
  const a = w.addPilot("A", 1, false), b = w.addPilot("B", 2, false);
  a.state = createPlane(0, 300, 0, 0);
  b.state = createPlane(200, 300, -150, 0);
  a.shield = 0; b.shield = 0;
  const inputs = new Map<number, ShipInput>([[a.id, { ...IDLE_INPUT, fire: true }]]);
  for (let i = 0; i < 30 * 2; i++) w.step(DT, inputs);
  assert.equal(b.health, COMBAT.maxHealth);
}

// Diving into the ground hurts
{
  const w = new World();
  const a = w.addPilot("A", 1, false);
  a.state = createPlane(0, 120, 0, 0);
  a.shield = 0;
  const inputs = new Map<number, ShipInput>([[a.id, { ...IDLE_INPUT, pitch: -1 }]]);
  for (let i = 0; i < 30 * 6; i++) w.step(DT, inputs);
  assert.ok(a.health < COMBAT.maxHealth || !a.alive, `crash damage applied (health ${a.health})`);
}

// Bots fight each other: within two minutes someone gets shot down
{
  const w = new World();
  for (let i = 0; i < 4; i++) w.addPilot(`Bot ${i}`, 0, true);
  let kills = 0;
  for (let i = 0; i < 30 * 120 && kills === 0; i++) {
    w.step(DT, new Map());
    kills += w.events.filter((e) => e.type === "kill" && e.cause === "shot").length;
    w.events.length = 0;
  }
  assert.ok(kills > 0, "bots shot each other down");
}


// Mid-air collision: two planes flying into each other both take a big hit and get knocked apart
{
  const w = new World();
  w.pickups.length = 0;
  const a = w.addPilot("A", 1, false), b = w.addPilot("B", 2, false);
  a.state = createPlane(0, 300, 0, 0);
  b.state = createPlane(0, 300, -40, Math.PI); // head-on
  a.shield = b.shield = 0;
  let bumped = false;
  for (let i = 0; i < 30 && !bumped; i++) {
    w.step(DT, new Map());
    bumped = w.events.some((e) => e.type === "collision");
    w.events.length = 0;
  }
  assert.ok(bumped, "head-on planes collide");
  assert.equal(a.health, COMBAT.maxHealth - COMBAT.collisionDamage);
  assert.equal(b.health, COMBAT.maxHealth - COMBAT.collisionDamage);
  const d = Math.hypot(a.state.x - b.state.x, a.state.y - b.state.y, a.state.z - b.state.z);
  assert.ok(d >= COMBAT.collisionRadius, `knocked apart (${d.toFixed(1)} m)`);
}

// Pickups: heal only when hurt, shield always
{
  const w = new World();
  const a = w.addPilot("A", 1, false);
  a.shield = 0;
  const heal = w.pickups.find((k) => k.kind === "heal")!;
  a.state = createPlane(heal.x, heal.y, heal.z + 5, 0);
  w.step(DT, new Map());
  assert.ok(heal.active, "a full-health plane leaves the heal for someone else");
  a.health = 30;
  a.state = createPlane(heal.x, heal.y, heal.z + 5, 0);
  w.step(DT, new Map());
  assert.equal(a.health, 30 + PICKUPS.heal, "heal restores health");
  assert.equal(heal.active, false, "the heal is used up");
  const shield = w.pickups.find((k) => k.kind === "shield")!;
  a.state = createPlane(shield.x, shield.y, shield.z + 5, 0);
  w.step(DT, new Map());
  assert.ok(a.shield >= PICKUPS.shieldTime - 0.1, "shield pickup protects you");
  for (let i = 0; i < 30 * (PICKUPS.respawnTime + 1); i++) w.step(DT, new Map([[a.id, IDLE_INPUT]]));
  assert.ok(heal.active, "pickups come back");
}

// Killstreak: 3 kills in a row earns a homing missile that chases and hits a turning plane
{
  const w = new World();
  w.pickups.length = 0;
  const a = w.addPilot("A", 1, false);
  a.shield = 0;
  const victims = [w.addPilot("V1", 2, false), w.addPilot("V2", 2, false), w.addPilot("V3", 2, false)];
  for (const v of victims) { v.shield = 0; v.health = 1; (w as unknown as { damage: (t: unknown, s: number, n: number, c: string) => void }).damage(v, a.id, 5, "shot"); }
  assert.equal(a.streak, 3);
  assert.equal(a.missiles, 1, "a missile after 3 kills in a row");
  const t = w.addPilot("T", 3, false);
  t.shield = 0;
  a.state = createPlane(0, 300, 0, 0);
  t.state = createPlane(60, 310, -350, 0); // ahead and off to one side
  const inputs = new Map<number, ShipInput>([[a.id, { ...IDLE_INPUT, missile: true }], [t.id, { ...IDLE_INPUT, turn: 1 }]]);
  let hit = false;
  for (let i = 0; i < 30 * STREAK.missileLife && !hit; i++) {
    w.step(DT, inputs);
    inputs.set(a.id, IDLE_INPUT);
    hit = w.events.some((e) => e.type === "hit" && e.target === t.id);
    w.events.length = 0;
  }
  assert.equal(a.missiles, 0, "the missile was used");
  assert.ok(hit, "the homing missile caught a turning plane");
  assert.equal(t.health, COMBAT.maxHealth - STREAK.missileDamage);
  // going down resets the streak
  a.health = 1;
  (w as unknown as { damage: (t: unknown, s: number, n: number, c: string) => void }).damage(a, t.id, 5, "shot");
  assert.equal(a.streak, 0, "streak resets when you go down");
}

// Phone players get a wider aim-assist cone
{
  const w = new World();
  w.pickups.length = 0;
  const a = w.addPilot("A", 1, false), b = w.addPilot("B", 2, false);
  a.shield = b.shield = 0;
  a.state = createPlane(0, 300, 0, 0);
  b.state = createPlane(30, 300, -400, 0); // about 4 degrees off the nose
  const assist = (w as unknown as { assistTarget: (p: unknown, fx: number, fy: number, fz: number, v: number) => unknown }).assistTarget.bind(w);
  assert.equal(assist(a, 0, 0, -1, 500), null, "mouse players: outside the cone");
  a.touch = true;
  assert.notEqual(assist(a, 0, 0, -1, 500), null, "phone players: inside the wider cone");
}

console.log("combat: all checks passed");
