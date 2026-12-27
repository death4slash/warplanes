// Combat checks for the shared simulation. Run: npm test
import assert from "node:assert/strict";
import { createPlane } from "./flight.ts";
import { World, COMBAT, IDLE_INPUT, setSimSeed, type ShipInput } from "./sim.ts";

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

console.log("combat: all checks passed");
