import assert from "node:assert/strict";
import { test } from "node:test";
import { makeState, type StateInput } from "../src/logic.ts";
import type { Service, TrainSnapshot } from "../src/types.ts";

const now = new Date("2026-11-12T17:30:00Z"); // 17:30 in London (GMT)
const t0 = now.getTime() / 1000;
const at = (min: number) => t0 + min * 60;
const good = { good: true, text: "Good service" };

function service(min: number, arriveMin: number, extra: Partial<Service> = {}): Service {
  return { scheduled: at(min), expected: at(min), arrival: at(arriveMin), cancelled: false, platform: "4", destination: "Reading", reason: null, ...extra };
}
const board = (...services: Service[]): TrainSnapshot => ({ status: good, services });

function input(extra: Partial<StateInput>): StateInput {
  return {
    direction: "toHome",
    stage: "beforeLeaving",
    train: board(service(13, 70), service(24, 70)),
    drive: null,
    slowDriveMinutes: 10,
    walkMinutes: 10,
    now,
    timeZone: "Europe/London",
    ...extra,
  };
}

test("an earlier train that arrives later is flagged, and the plan names the faster one", () => {
  const s = makeState(input({ train: board(service(13, 70), service(24, 60)) }));
  assert.equal(s.departures[0].slower, true);
  assert.equal(s.departures[1].slower, undefined);
  assert.match(s.plan ?? "", /The 17:43 stops more: the 17:54 gets there first \(18:30\)\./);
});

test("normal ordering leaves slower undefined", () => {
  const s = makeState(input({ train: board(service(13, 60), service(24, 70)) }));
  assert.ok(s.departures.every((d) => d.slower === undefined));
  assert.ok(!JSON.stringify(s).includes("slower"));
  assert.ok(!(s.plan ?? "").includes("stops more"));
});

test("a difference under 2 minutes is not flagged", () => {
  const s = makeState(input({ train: board(service(13, 61), service(24, 60)) }));
  assert.equal(s.departures[0].slower, undefined);
});

test("a cancelled faster train doesn't count", () => {
  const s = makeState(input({ train: board(service(13, 70), service(24, 60, { cancelled: true })) }));
  assert.equal(s.departures[0].slower, undefined);
  assert.ok(!(s.plan ?? "").includes("stops more"));
});

test("a journey with a change never sets slower", () => {
  const second = board(service(80, 120), service(95, 130));
  const s = makeState(
    input({
      train: board(service(13, 70), service(24, 60)),
      change: { name: "Reading", minutes: 5, train: second, boardedArrival: null },
    }),
  );
  assert.ok(s.departures.every((d) => d.slower === undefined));
});
