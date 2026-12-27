// Match flow without waiting three minutes: drive the room's phases directly.
import assert from "node:assert/strict";
import { Room } from "../src/game.ts";

const sent: string[] = [];
const fakeSocket = () => ({ readyState: 1, OPEN: 1, send: (m: unknown) => { if (typeof m === "string") sent.push(m); } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const room = new Room("t", () => {}) as any;
const a = room.join(fakeSocket(), "A");
const b = room.join(fakeSocket(), "B");
assert.equal(room.phase, "lobby");
room.setReady(a, true);
room.setReady(b, true);
assert.equal(room.phase, "countdown");
room.phaseTicks = 1; room.advancePhase();
assert.equal(room.phase, "match");
assert.equal(a.pilot.benched, false, "ready players fly when the match starts");
a.pilot.kills = 3;
room.phaseTicks = 1; room.advancePhase();
assert.equal(room.phase, "results");
assert.equal(a.pilot.benched, true, "everyone lands for the results");
assert.equal(a.pilot.kills, 3, "scores stay up during the results");
room.phaseTicks = 1; room.advancePhase();
assert.equal(room.phase, "lobby");
assert.equal(a.ready, false, "everyone readies up again for the next match");
room.setReady(a, true); room.setReady(b, true);
room.phaseTicks = 1; room.advancePhase();
assert.equal(a.pilot.kills, 0, "a new match resets scores");
const last = JSON.parse(sent.filter((m) => m.includes('"roster"')).at(-1)!);
assert.equal(last.phase, "match");
assert.ok(last.players.every((p: { playing: boolean }) => p.playing));
room.leave(a); room.leave(b);
console.log("phases: all checks passed");
