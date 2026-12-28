// Wire format between browser and game server. Binary for the hot path
// (inputs and snapshots), JSON for rare messages (join, roster).
import { createPlane, WORLD, type PlaneState } from "./flight.ts";
import type { KillCause, PickupKind, ShipInput } from "./sim.ts";

export const TICK_RATE = 30; // server simulation steps per second
export const SNAPSHOT_RATE = 30; // snapshots per second: one per tick, so they arrive evenly spaced
export const MAX_PLAYERS = 10;
/** Match flow: lobby (ready up) -> countdown -> match -> results -> lobby. Seconds. */
export const COUNTDOWN_SECONDS = 3;
export const MATCH_SECONDS = 180;
export const RESULTS_SECONDS = 10;
export type Phase = "lobby" | "countdown" | "match" | "results";
export const MIN_PLANES = 4; // when a room turns bots on, they fill up to this many planes

export const MSG_INPUT = 1;
export const MSG_SNAPSHOT = 2;

// ---------- JSON messages ----------
export interface JoinMsg { t: "join"; room: string; name: string; touch?: boolean }
export interface WelcomeMsg { t: "welcome"; id: number; room: string }
export interface RosterMsg {
  t: "roster";
  bots: boolean;
  phase: Phase;
  /** seconds left in the countdown, match or results; 0 in the lobby */
  timeLeft: number;
  players: { id: number; name: string; bot: boolean; color: number; kills: number; deaths: number; ready: boolean; playing: boolean }[];
}
export interface FullMsg { t: "full" }
/** Client -> server: anyone in the room can turn bots on or off for everyone. Off by default. */
export interface BotsMsg { t: "bots"; on: boolean }
/** Client -> server: tick or untick Ready in the lobby. */
export interface ReadyMsg { t: "ready"; on: boolean }
/** Client -> server: join a match that is already running. */
export interface JumpInMsg { t: "jump_in" }
/** Sent to the shooter and the plane that was hit. */
export interface HitMsg { t: "hit"; by: number; target: number; health: number }
/** Sent to everyone in the room. killer is -1 for a crash with nobody to credit. */
export interface KillMsg { t: "kill"; killer: number; victim: number; cause: KillCause }
/** Where the heal and shield orbs are; sent when one is taken or comes back. */
export interface PickupsMsg { t: "pickups"; list: { id: number; kind: PickupKind; x: number; y: number; z: number; active: boolean }[] }
/** To the pilot who grabbed a pickup. */
export interface PickedMsg { t: "picked"; kind: PickupKind }
/** To the pilot who earned a killstreak reward. */
export interface RewardMsg { t: "reward"; kind: "missile" | "overdrive" }
/** To both planes in a mid-air collision. */
export interface BumpMsg { t: "bump" }
/** To the shooter and the plane a missile is chasing. */
export interface MissileMsg { t: "missile"; owner: number; target: number }
export type ServerJson = WelcomeMsg | RosterMsg | FullMsg | HitMsg | KillMsg | PickupsMsg | PickedMsg | RewardMsg | BumpMsg | MissileMsg;

// ---------- input: 6 bytes ----------
export function encodeInput(seq: number, input: ShipInput): ArrayBuffer {
  const b = new ArrayBuffer(6);
  const v = new DataView(b);
  v.setUint8(0, MSG_INPUT);
  v.setUint16(1, seq & 0xffff);
  v.setInt8(3, Math.round(clamp1(input.turn) * 127));
  v.setInt8(4, Math.round(clamp1(input.pitch) * 127));
  v.setUint8(5, (input.boost ? 1 : 0) | (input.quickTurn ? 2 : 0) | (input.fire ? 4 : 0) | (input.missile ? 8 : 0));
  return b;
}

export function decodeInput(buf: ArrayBuffer | Uint8Array): { seq: number; input: ShipInput } | null {
  const v = view(buf);
  if (v.byteLength !== 6 || v.getUint8(0) !== MSG_INPUT) return null;
  const flags = v.getUint8(5);
  return {
    seq: v.getUint16(1),
    input: {
      turn: v.getInt8(3) / 127,
      pitch: v.getInt8(4) / 127,
      boost: (flags & 1) !== 0,
      quickTurn: (flags & 2) !== 0,
      fire: (flags & 4) !== 0,
      missile: (flags & 8) !== 0,
    },
  };
}

// ---------- snapshot ----------
// Header 8 bytes: type u8, tick u32, ackSeq u16, count u8
// Own plane, full precision: 13 x float32 = 52 bytes (needed to replay inputs exactly),
//   then health u8, flags u8, respawn countdown in tenths u8
// Other planes, 16 bytes each: id u8, x i16, y u16, z i16, yaw u16, pitch i16, roll i16, speed u8,
//   health u8, flags u8
// flags: 1 = alive, 2 = shielded, 4 = firing
const OWN_FIELDS = [
  "x", "y", "z", "yaw", "pitch", "roll", "speed", "boostMeter",
  "quickTurnCooldown", "quickTurnLeft", "quickTurnDir", "turnCmd", "pitchCmd",
] as const;
const OWN_BYTES = OWN_FIELDS.length * 4 + 6;
const MISSILE_BYTES = 8;
const OTHER_BYTES = 16;
export const FLAG_ALIVE = 1, FLAG_SHIELD = 2, FLAG_FIRING = 4;

/** What the snapshot carries about a plane besides its flight state. */
export interface PlaneStatus { health: number; alive: boolean; shield: boolean; firing: boolean }
export interface OwnStatus extends PlaneStatus { respawnIn: number; missiles: number; overdrive: number; streak: number }
export interface RemoteMissile { id: number; x: number; y: number; z: number }
const flagsOf = (st: PlaneStatus) => (st.alive ? FLAG_ALIVE : 0) | (st.shield ? FLAG_SHIELD : 0) | (st.firing ? FLAG_FIRING : 0);
const statusOf = (health: number, f: number): PlaneStatus => ({ health, alive: (f & FLAG_ALIVE) !== 0, shield: (f & FLAG_SHIELD) !== 0, firing: (f & FLAG_FIRING) !== 0 });
const HALF = WORLD.size / 2 + 200; // position range +-1500 m
const Y_MAX = 1000;
const TAU = Math.PI * 2;

export interface RemotePlane extends PlaneStatus { id: number; x: number; y: number; z: number; yaw: number; pitch: number; roll: number; speed: number }
export interface Snapshot { tick: number; ackSeq: number; own: PlaneState | null; ownStatus: OwnStatus | null; others: RemotePlane[]; missiles: RemoteMissile[] }

export function encodeSnapshot(
  tick: number, ackSeq: number, own: { s: PlaneState; st: OwnStatus } | null, others: { id: number; s: PlaneState; st: PlaneStatus }[],
  missiles: RemoteMissile[] = [],
): ArrayBuffer {
  const ms = missiles.slice(0, 255);
  const b = new ArrayBuffer(8 + (own ? OWN_BYTES : 0) + others.length * OTHER_BYTES + 1 + ms.length * MISSILE_BYTES);
  const v = new DataView(b);
  v.setUint8(0, MSG_SNAPSHOT);
  v.setUint32(1, tick >>> 0);
  v.setUint16(5, ackSeq & 0xffff);
  v.setUint8(7, others.length | (own ? 0x80 : 0));
  let o = 8;
  if (own) {
    for (const f of OWN_FIELDS) { v.setFloat32(o, own.s[f]); o += 4; }
    v.setUint8(o, Math.round(clamp(own.st.health, 0, 255)));
    v.setUint8(o + 1, flagsOf(own.st));
    v.setUint8(o + 2, Math.round(clamp(own.st.respawnIn * 10, 0, 255)));
    v.setUint8(o + 3, clamp(own.st.missiles, 0, 255));
    v.setUint8(o + 4, Math.round(clamp(own.st.overdrive * 10, 0, 255)));
    v.setUint8(o + 5, clamp(own.st.streak, 0, 255));
    o += 6;
  }
  for (const { id, s, st } of others) {
    v.setUint8(o, id);
    v.setInt16(o + 1, q16(s.x / HALF));
    v.setUint16(o + 3, Math.round(clamp(s.y / Y_MAX, 0, 1) * 65535));
    v.setInt16(o + 5, q16(s.z / HALF));
    v.setUint16(o + 7, Math.round((((s.yaw % TAU) + TAU) % TAU) / TAU * 65535));
    v.setInt16(o + 9, q16(s.pitch / Math.PI));
    v.setInt16(o + 11, q16(s.roll / Math.PI));
    v.setUint8(o + 13, Math.round(clamp(s.speed, 0, 255)));
    v.setUint8(o + 14, Math.round(clamp(st.health, 0, 255)));
    v.setUint8(o + 15, flagsOf(st));
    o += OTHER_BYTES;
  }
  v.setUint8(o, ms.length);
  o += 1;
  for (const m of ms) {
    v.setUint16(o, m.id & 0xffff);
    v.setInt16(o + 2, q16(m.x / HALF));
    v.setUint16(o + 4, Math.round(clamp(m.y / Y_MAX, 0, 1) * 65535));
    v.setInt16(o + 6, q16(m.z / HALF));
    o += MISSILE_BYTES;
  }
  return b;
}

export function decodeSnapshot(buf: ArrayBuffer | Uint8Array): Snapshot | null {
  const v = view(buf);
  if (v.byteLength < 8 || v.getUint8(0) !== MSG_SNAPSHOT) return null;
  const countByte = v.getUint8(7);
  const hasOwn = (countByte & 0x80) !== 0;
  const count = countByte & 0x7f;
  const base = 8 + (hasOwn ? OWN_BYTES : 0) + count * OTHER_BYTES;
  if (v.byteLength < base + 1) return null;
  const mCount = v.getUint8(base);
  if (v.byteLength !== base + 1 + mCount * MISSILE_BYTES) return null;
  let o = 8;
  let own: PlaneState | null = null;
  let ownStatus: OwnStatus | null = null;
  if (hasOwn) {
    own = createPlane();
    for (const f of OWN_FIELDS) { own[f] = v.getFloat32(o); o += 4; }
    ownStatus = {
      ...statusOf(v.getUint8(o), v.getUint8(o + 1)), respawnIn: v.getUint8(o + 2) / 10,
      missiles: v.getUint8(o + 3), overdrive: v.getUint8(o + 4) / 10, streak: v.getUint8(o + 5),
    };
    o += 6;
  }
  const others: RemotePlane[] = [];
  for (let i = 0; i < count; i++) {
    others.push({
      id: v.getUint8(o),
      x: (v.getInt16(o + 1) / 32767) * HALF,
      y: (v.getUint16(o + 3) / 65535) * Y_MAX,
      z: (v.getInt16(o + 5) / 32767) * HALF,
      yaw: (v.getUint16(o + 7) / 65535) * TAU,
      pitch: (v.getInt16(o + 9) / 32767) * Math.PI,
      roll: (v.getInt16(o + 11) / 32767) * Math.PI,
      speed: v.getUint8(o + 13),
      ...statusOf(v.getUint8(o + 14), v.getUint8(o + 15)),
    });
    o += OTHER_BYTES;
  }
  o += 1;
  const missiles: RemoteMissile[] = [];
  for (let i = 0; i < mCount; i++) {
    missiles.push({
      id: v.getUint16(o),
      x: (v.getInt16(o + 2) / 32767) * HALF,
      y: (v.getUint16(o + 4) / 65535) * Y_MAX,
      z: (v.getInt16(o + 6) / 32767) * HALF,
    });
    o += MISSILE_BYTES;
  }
  return { tick: v.getUint32(1), ackSeq: v.getUint16(5), own, ownStatus, others, missiles };
}

/** Is sequence number a newer than b, allowing for 16-bit wraparound? */
export function seqNewer(a: number, b: number): boolean {
  return ((a - b) & 0xffff) !== 0 && ((a - b) & 0xffff) < 0x8000;
}

export const PLANE_COLORS = [0xe8833a, 0x3a9ee8, 0x8fd14f, 0xe8d23a, 0xc65ae8, 0xe85a8f, 0x3ae8c4, 0xf2f2f2, 0x8a6b4a, 0x5a6f8c, 0xd94c4c];

function clamp(v: number, lo: number, hi: number) { return Math.min(hi, Math.max(lo, v)); }
function clamp1(v: number) { return clamp(v, -1, 1); }
function q16(v: number) { return Math.round(clamp1(v) * 32767); }
function view(buf: ArrayBuffer | Uint8Array): DataView {
  return buf instanceof Uint8Array ? new DataView(buf.buffer, buf.byteOffset, buf.byteLength) : new DataView(buf);
}
