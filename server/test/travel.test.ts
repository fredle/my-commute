import assert from "node:assert/strict";
import { test } from "node:test";
import { makeState, minutesToPlatform, type StateInput } from "../src/logic.ts";
import type { Service } from "../src/types.ts";
import { Invalid, userConfig } from "../src/validate.ts";

const now = new Date("2026-11-12T07:00:00Z");
const t0 = now.getTime() / 1000;
const at = (min: number) => t0 + min * 60;
const service = (min: number): Service => ({
  scheduled: at(min), expected: at(min), cancelled: false, platform: "4", destination: "Paddington", reason: null,
});

function input(extra: Partial<StateInput>): StateInput {
  return {
    direction: "toWork",
    stage: "beforeLeaving",
    train: { status: { good: true, text: "Good service" }, services: [service(10), service(20), service(30)] },
    drive: { minutes: 12, usualMinutes: 8 },
    slowDriveMinutes: 3,
    walkMinutes: 8,
    now,
    timeZone: "Europe/London",
    ...extra,
  };
}

test("getting to the station on foot or by bike needs less spare time than parking", () => {
  const base = { direction: "toWork" as const, stage: "beforeLeaving" as const, drive: { minutes: 12, usualMinutes: 12 }, walkMinutes: 8 };
  assert.equal(minutesToPlatform({ ...base }), 17, "no travel set means driving: 12 + 5 to park");
  assert.equal(minutesToPlatform({ ...base, travel: "drive" }), 17);
  assert.equal(minutesToPlatform({ ...base, travel: "cycle" }), 15);
  assert.equal(minutesToPlatform({ ...base, travel: "walk" }), 12);
});

test("which trains you can still catch depends on how you get there", () => {
  const catchable = (travel: "drive" | "walk" | "cycle") =>
    makeState(input({ travel, drive: { minutes: 12, usualMinutes: 12 } })).departures.map((d) => (d.time - t0) / 60);
  assert.deepEqual(catchable("drive"), [20, 30], "the 07:10 leaves before the 17-minute drive and park");
  assert.deepEqual(catchable("walk"), [20, 30], "a 12-minute walk still misses the 07:10 by two minutes");
});

test("traffic is only reported for drivers", () => {
  const slow = { minutes: 12, usualMinutes: 8 };
  assert.ok(makeState(input({ travel: "drive", drive: slow })).problems.some((p) => p.startsWith("🚗")));
  assert.equal(makeState(input({ travel: "cycle", drive: slow })).problems.some((p) => p.startsWith("🚗")), false);
  assert.equal(makeState(input({ travel: "walk", drive: slow })).problems.some((p) => p.startsWith("🚗")), false);
  const state = makeState(input({ travel: "walk", drive: slow }));
  assert.equal(state.travel, "walk");
  assert.equal(state.driveMinutes, 12, "the leg's time is still shown");
  assert.equal(makeState(input({})).travel, "drive");
});

test("travel is validated and defaults to driving", () => {
  const base = {
    timeZone: "Europe/London", schedule: [], slowDriveMinutes: 10, walkMinutes: 5, bankHolidayRegion: "england-and-wales",
  };
  assert.equal(userConfig(base).travel, "drive");
  assert.equal(userConfig({ ...base, travel: "cycle" }).travel, "cycle");
  assert.throws(() => userConfig({ ...base, travel: "teleport" }), Invalid);
});
