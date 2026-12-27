// Shared flight model and world shape.
// Pure TypeScript with no imports, so the browser and (later) the Colyseus
// server run exactly the same code. That is what makes prediction work.

export interface FlightInput {
  /** -1 = turn left, 1 = turn right */
  turn: number;
  /** -1 = nose down, 1 = nose up */
  pitch: number;
  boost: boolean;
  /** true on the frame the quick-turn button is pressed */
  quickTurn: boolean;
}

export interface PlaneState {
  x: number;
  y: number;
  z: number;
  /** heading in radians, 0 = flying toward -z */
  yaw: number;
  /** nose angle in radians, positive = climbing */
  pitch: number;
  /** visual bank in radians, derived from turning */
  roll: number;
  speed: number;
  /** 0..1 */
  boostMeter: number;
  /** seconds until quick turn is ready again */
  quickTurnCooldown: number;
  /** seconds left in an active quick turn */
  quickTurnLeft: number;
  /** direction of the active quick turn, -1 or 1 */
  quickTurnDir: number;
  /** smoothed steering commands, so the plane eases into and out of turns */
  turnCmd: number;
  pitchCmd: number;
}

export const FLIGHT = {
  baseSpeed: 60, // m/s
  boostSpeed: 95,
  speedResponse: 1.5, // how fast speed moves toward its target, per second
  turnRate: 0.95, // rad/s at base speed (about 6.6 s for a full circle)
  boostTurnRate: 0.7, // boosting widens the turn
  pitchRate: 0.75, // rad/s
  inputResponse: 3.5, // how fast the plane follows the stick, per second
  maxPitch: 1.2, // about 69 degrees, so the plane never flips upside down
  autoLevel: 0.9, // how fast the nose levels out with no pitch input
  maxBank: 1.0,
  bankResponse: 4,
  boostDrain: 0.35, // meter per second while boosting
  boostRefill: 0.15,
  quickTurnTime: 0.9,
  quickTurnCooldown: 6,
  minClearance: 6, // metres above terrain or water
  ceiling: 600,
} as const;

export const WORLD = {
  islandRadius: 900,
  /** soft wall: planes past this get steered back toward the centre */
  arenaRadius: 1200,
  size: 2600,
} as const;

/** Deterministic terrain height. Water is at y = 0. */
export function terrainHeight(x: number, z: number): number {
  const r = Math.sqrt(x * x + z * z);
  const falloff = Math.max(0, 1 - r / WORLD.islandRadius);
  const shape = falloff * falloff * (3 - 2 * falloff); // smoothstep
  const hills =
    Math.sin(x * 0.006) * Math.cos(z * 0.005) * 60 +
    Math.sin(x * 0.013 + 1.7) * Math.sin(z * 0.011 + 0.4) * 30 +
    Math.cos((x + z) * 0.021) * 12;
  const peak = Math.exp(-((x - 150) ** 2 + (z + 120) ** 2) / (2 * 220 * 220)) * 190;
  return shape * (40 + hills + peak) - 12 * (1 - shape);
}

export function createPlane(x: number = 0, y: number = 150, z: number = WORLD.islandRadius, yaw: number = 0): PlaneState {
  return {
    x, y, z, yaw, pitch: 0, roll: 0,
    speed: FLIGHT.baseSpeed,
    boostMeter: 1,
    quickTurnCooldown: 0,
    quickTurnLeft: 0,
    quickTurnDir: 1,
    turnCmd: 0,
    pitchCmd: 0,
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function forwardVector(s: Pick<PlaneState, "yaw" | "pitch">): [number, number, number] {
  const cp = Math.cos(s.pitch);
  return [-Math.sin(s.yaw) * cp, Math.sin(s.pitch), -Math.cos(s.yaw) * cp];
}

/** Advance one plane by dt seconds. Mutates and returns the state. */
export function stepPlane(s: PlaneState, input: FlightInput, dt: number): PlaneState {
  let turn = clamp(input.turn, -1, 1);
  let pitchIn = clamp(input.pitch, -1, 1);

  // Boost meter
  const boosting = input.boost && s.boostMeter > 0.02;
  s.boostMeter = clamp(
    s.boostMeter + (boosting ? -FLIGHT.boostDrain : FLIGHT.boostRefill) * dt,
    0,
    1,
  );
  const targetSpeed = boosting ? FLIGHT.boostSpeed : FLIGHT.baseSpeed;
  s.speed += (targetSpeed - s.speed) * Math.min(1, FLIGHT.speedResponse * dt);

  // Quick turn: a fast 180-degree turn on a cooldown
  s.quickTurnCooldown = Math.max(0, s.quickTurnCooldown - dt);
  if (input.quickTurn && s.quickTurnCooldown === 0 && s.quickTurnLeft === 0) {
    s.quickTurnLeft = FLIGHT.quickTurnTime;
    s.quickTurnCooldown = FLIGHT.quickTurnCooldown;
    s.quickTurnDir = turn < 0 ? -1 : 1;
  }

  let yawRate: number;
  let yawTime = dt;
  if (s.quickTurnLeft > 0) {
    yawTime = Math.min(dt, s.quickTurnLeft);
    s.quickTurnLeft = Math.max(0, s.quickTurnLeft - dt);
    yawRate = (s.quickTurnDir * Math.PI) / FLIGHT.quickTurnTime;
    pitchIn = 0;
  } else {
    // Soft arena wall: steer back toward the centre
    const r = Math.hypot(s.x, s.z);
    if (r > WORLD.arenaRadius) {
      const toCentre = Math.atan2(s.x, s.z); // yaw that points at the centre
      const diff = Math.atan2(Math.sin(toCentre - s.yaw), Math.cos(toCentre - s.yaw));
      turn = clamp(-diff * 2, -1, 1);
    }
    s.turnCmd += (turn - s.turnCmd) * Math.min(1, FLIGHT.inputResponse * dt);
    yawRate = -s.turnCmd * (boosting ? FLIGHT.boostTurnRate : FLIGHT.turnRate);
  }
  s.yaw += yawRate * yawTime;

  // Pitch with auto-level
  s.pitchCmd += (pitchIn - s.pitchCmd) * Math.min(1, FLIGHT.inputResponse * dt);
  if (Math.abs(s.pitchCmd) > 0.05) {
    s.pitch += s.pitchCmd * FLIGHT.pitchRate * dt;
  } else {
    s.pitch -= s.pitch * Math.min(1, FLIGHT.autoLevel * dt);
  }
  s.pitch = clamp(s.pitch, -FLIGHT.maxPitch, FLIGHT.maxPitch);

  // Visual bank follows the turn rate
  const targetRoll = clamp(yawRate / FLIGHT.turnRate, -1.6, 1.6) * FLIGHT.maxBank;
  s.roll += (targetRoll - s.roll) * Math.min(1, FLIGHT.bankResponse * dt);

  // Move
  const [fx, fy, fz] = forwardVector(s);
  s.x += fx * s.speed * dt;
  s.y += fy * s.speed * dt;
  s.z += fz * s.speed * dt;

  // Ground, water and ceiling
  const floor = Math.max(0, terrainHeight(s.x, s.z)) + FLIGHT.minClearance;
  if (s.y < floor) {
    s.y = floor;
    if (s.pitch < 0.15) s.pitch = 0.15; // push the nose up off the ground
  }
  if (s.y > FLIGHT.ceiling) {
    s.y = FLIGHT.ceiling;
    if (s.pitch > 0) s.pitch = 0;
  }
  return s;
}

/** Simple bot: steer toward a target point. Used for practice planes. */
export function steerToward(s: PlaneState, tx: number, ty: number, tz: number): FlightInput {
  const dx = tx - s.x, dy = ty - s.y, dz = tz - s.z;
  const wantYaw = Math.atan2(-dx, -dz);
  const yawDiff = Math.atan2(Math.sin(wantYaw - s.yaw), Math.cos(wantYaw - s.yaw));
  const wantPitch = Math.atan2(dy, Math.hypot(dx, dz));
  return {
    turn: clamp(-yawDiff * 1.5, -1, 1),
    pitch: clamp((wantPitch - s.pitch) * 2, -1, 1),
    boost: false,
    quickTurn: false,
  };
}
