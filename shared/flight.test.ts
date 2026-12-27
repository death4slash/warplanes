// Quick checks for the shared flight model. Run: npm test
import assert from "node:assert/strict";
import { createPlane, stepPlane, terrainHeight, steerToward, FLIGHT, WORLD } from "./flight.ts";

const idle = { turn: 0, pitch: 0, boost: false, quickTurn: false };
const dt = 1 / 30;

// Flies forward (toward -z at yaw 0) at base speed
{
  const p = createPlane(0, 300, 0, 0);
  for (let i = 0; i < 30; i++) stepPlane(p, idle, dt);
  assert.ok(p.z < -55 && p.z > -65, `moved ~60 m forward, got z=${p.z}`);
  assert.ok(Math.abs(p.x) < 1e-6);
}

// Turning right moves the plane toward +x and banks right (negative roll)
{
  const p = createPlane(0, 300, 0, 0);
  for (let i = 0; i < 30; i++) stepPlane(p, { ...idle, turn: 1 }, dt);
  assert.ok(p.x > 5, `turned right, x=${p.x}`);
  assert.ok(p.roll < -0.3, `banked right, roll=${p.roll}`);
}

// Pitch is clamped and levels out by itself
{
  const p = createPlane(0, 300, 0, 0);
  for (let i = 0; i < 90; i++) stepPlane(p, { ...idle, pitch: 1 }, dt);
  assert.ok(p.pitch <= FLIGHT.maxPitch + 1e-9);
  for (let i = 0; i < 150; i++) stepPlane(p, idle, dt);
  assert.ok(Math.abs(p.pitch) < 0.1, `auto-levelled, pitch=${p.pitch}`);
}

// Never goes below terrain or water
{
  const p = createPlane(150, 100, -120, 0);
  for (let i = 0; i < 300; i++) {
    stepPlane(p, { ...idle, pitch: -1 }, dt);
    assert.ok(p.y >= Math.max(0, terrainHeight(p.x, p.z)) + FLIGHT.minClearance - 1e-6);
  }
}

// Boost drains the meter and raises speed
{
  const p = createPlane(0, 300, 0, 0);
  for (let i = 0; i < 60; i++) stepPlane(p, { ...idle, boost: true }, dt);
  assert.ok(p.speed > FLIGHT.baseSpeed + 20, `boosted speed ${p.speed}`);
  assert.ok(p.boostMeter < 0.5);
}

// Quick turn reverses heading in under a second, then is on cooldown
{
  const p = createPlane(0, 300, 0, 0);
  stepPlane(p, { ...idle, quickTurn: true }, dt);
  for (let i = 0; i < 30; i++) stepPlane(p, idle, dt);
  assert.ok(Math.abs(Math.abs(p.yaw) - Math.PI) < 0.05, `yaw ~180 deg, got ${p.yaw}`);
  assert.ok(p.quickTurnCooldown > 4);
}

// Soft wall: a plane flying outward gets turned back
{
  const p = createPlane(0, 300, -WORLD.arenaRadius + 50, 0); // heading out toward -z
  for (let i = 0; i < 600; i++) stepPlane(p, idle, dt);
  assert.ok(Math.hypot(p.x, p.z) < WORLD.arenaRadius + 250, `stayed near arena, r=${Math.hypot(p.x, p.z)}`);
}

// Bot steering reaches a target
{
  const p = createPlane(0, 200, 0, 0);
  let best = Infinity;
  for (let i = 0; i < 600; i++) {
    stepPlane(p, steerToward(p, 400, 250, 300), dt);
    best = Math.min(best, Math.hypot(p.x - 400, p.y - 250, p.z - 300));
  }
  assert.ok(best < 60, `bot got within ${best.toFixed(1)} m`);
}

console.log("flight model: all checks passed");
