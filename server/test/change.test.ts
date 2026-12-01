import assert from "node:assert/strict";
import { test } from "node:test";
import { makeState, needs, type StateInput } from "../src/logic.ts";
import { parseBoard, type BoardDTO } from "../src/rail/nationalRail.ts";
import type { Service, TrainSnapshot } from "../src/types.ts";
import { Invalid, userConfig } from "../src/validate.ts";

const now = new Date("2026-11-12T07:00:00Z"); // 07:00 in London (GMT)
const t0 = now.getTime() / 1000;
const at = (min: number) => t0 + min * 60;
const good = { good: true, text: "Good service" };

function service(min: number, extra: Partial<Service> = {}): Service {
  return { scheduled: at(min), expected: at(min), cancelled: false, platform: "4", destination: "Paddington", reason: null, ...extra };
}
const board = (...services: Service[]): TrainSnapshot => ({ status: good, services });

function input(extra: Partial<StateInput>): StateInput {
  return {
    direction: "toWork",
    stage: "atStation",
    train: null,
    drive: null,
    slowDriveMinutes: 10,
    walkMinutes: 8,
    now,
    timeZone: "Europe/London",
    ...extra,
  };
}

const change = (second: TrainSnapshot | null, boardedArrival: number | null = null) => ({
  name: "Reading",
  minutes: 5,
  train: second,
  boardedArrival,
});

test("each first train is paired with the first one it can connect to", () => {
  // Train A reaches Reading at +25 and needs until +30; train B reaches it at +45.
  const first = board(service(5, { arrival: at(25) }), service(25, { arrival: at(45) }));
  const second = board(service(28, { platform: "9" }), service(35, { platform: "10" }), service(55, { platform: null }));
  const s = makeState(input({ train: first, change: change(second) }));
  assert.equal(s.departures[0]!.arrive, at(25));
  assert.equal(s.departures[0]!.onward?.time, at(35), "the 07:28 leaves before A can have changed");
  assert.equal(s.departures[0]!.onward?.platform, "10");
  assert.equal(s.departures[1]!.onward?.time, at(55));
  assert.equal(s.changeAt, at(25));
  assert.deepEqual(s.problems, []);
});

test("a first train with no known arrival has no connection and no complaint", () => {
  const first = board(service(5));
  const s = makeState(input({ train: first, change: change(board(service(30))) }));
  assert.equal(s.departures[0]!.onward, null);
  assert.equal(s.changeAt, null);
  assert.deepEqual(s.problems, []);
});

test("a cancelled connection is reported by station", () => {
  const first = board(service(5, { arrival: at(25) }));
  const second = board(service(32, { cancelled: true, expected: null, reason: "a fault" }), service(50));
  const s = makeState(input({ train: first, change: change(second) }));
  assert.ok(s.problems.some((p) => p.includes("Reading 07:32 cancelled: a fault")), s.problems.join("|"));
  assert.equal(s.departures[0]!.onward?.time, at(50));
});

test("a long wait and a quiet change station are called out", () => {
  const first = board(service(5, { arrival: at(25) }));
  const wait = makeState(input({ train: first, change: change(board(service(70))) }));
  assert.ok(wait.problems.some((p) => p.startsWith("🚆 Reading: next train")), wait.problems.join("|"));
  const none = makeState(input({ train: first, change: change(board()) }));
  assert.ok(none.problems.includes("🚆 Reading: no trains listed"));
});

test("on the first train, it lists what leaves the change station after you arrive", () => {
  const second = board(service(20), service(31, { platform: "9" }), service(50));
  const s = makeState(input({ stage: "onTrain", train: null, change: change(second, at(25)) }));
  assert.deepEqual(s.departures.map((d) => d.time), [at(31), at(50)], "07:20 and anything before 07:30 are gone");
  assert.equal(s.changeAt, at(25), "the arrival time is carried forward");
});

test("after the change there is nothing more to add", () => {
  const later = new Date(now.getTime() + 60 * 60_000);
  const s = makeState(input({ stage: "onTrain", now: later, change: change(board(service(90)), at(25)) }));
  assert.deepEqual(s.departures, []);
  assert.deepEqual(s.problems, []);
});

test("trains stay needed on the first train only when the journey changes", () => {
  assert.equal(needs("toWork", "onTrain").trains, false);
  assert.equal(needs("toWork", "onTrain", true).trains, true);
  assert.equal(needs("toHome", "onTrain", true).trains, true);
  assert.equal(needs("toWork", "arrived", true).trains, false);
});

test("the board gives each train's arrival at the stop it was filtered to", () => {
  const dto: BoardDTO = {
    trainServices: [
      {
        std: "07:05",
        etd: "07:10",
        platform: "3",
        destination: [{ locationName: "Paddington" }],
        subsequentCallingPoints: [{ callingPoint: [{ crs: "DID", st: "07:25", et: "07:30" }, { crs: "RDG", st: "07:40", et: "Delayed" }] }],
      },
      {
        std: "07:20",
        etd: "On time",
        destination: [{ locationName: "Paddington" }],
        subsequentCallingPoints: [{ callingPoint: [{ crs: "RDG", st: "07:50", et: "On time" }] }],
      },
      {
        std: "07:35",
        etd: "07:36",
        destination: [{ locationName: "Paddington" }],
        subsequentCallingPoints: [{ callingPoint: [{ crs: "RDG", st: "08:05", et: "08:09" }] }],
      },
      { std: "07:45", etd: "On time", destination: [{ locationName: "Paddington" }] },
    ],
  };
  const out = parseBoard(dto, now, "RDG").services;
  assert.equal(out[0]!.arrival, at(45), "delayed with no estimate: timetable plus the 5 minutes it's already late");
  assert.equal(out[1]!.arrival, at(50));
  assert.equal(out[2]!.arrival, at(69));
  assert.equal(out[3]!.arrival, null, "no calling points, no arrival");
  assert.equal(parseBoard(dto, now).services[0]!.arrival, null, "without a destination there is no arrival");
});

const station = (id: string, network = "nr") => ({ id, name: id, lat: 51.5, lon: -0.1, network });
const base = {
  timeZone: "Europe/London",
  home: { lat: 51.4, lon: -0.9 },
  homeStation: station("TWY"),
  workStation: station("LST"),
  schedule: [],
  slowDriveMinutes: 10,
  walkMinutes: 5,
  bankHolidayRegion: "england-and-wales",
};

test("a change station is checked", () => {
  const ok = userConfig({ ...base, changeStation: station("RDG"), changeMinutes: 8 });
  assert.equal(ok.changeStation?.id, "RDG");
  assert.equal(ok.changeMinutes, 8);
  assert.equal(userConfig(base).changeStation, null);
  assert.equal(userConfig({ ...base, changeStation: station("RDG") }).changeMinutes, 5);

  assert.throws(() => userConfig({ ...base, changeStation: station("940GZZLUOXC", "tfl") }), Invalid);
  assert.throws(() => userConfig({ ...base, homeStation: station("940GZZLUBNK", "tfl"), changeStation: station("RDG") }), Invalid);
  assert.throws(() => userConfig({ ...base, changeStation: station("TWY") }), Invalid);
  assert.throws(() => userConfig({ ...base, changeStation: station("RDG"), changeMinutes: 99 }), Invalid);
});

test("a journey splits at the change station, in travel order each way", async () => {
  const { journey, attributesFor } = await import("../src/commutes.ts");
  const config = { ...userConfig({ ...base, changeStation: station("RDG") }) };
  const out = journey(config, "toWork")!;
  assert.deepEqual(out.legs.map((l) => `${l.from.id}>${l.to.id}`), ["TWY>RDG", "RDG>LST"]);
  const back = journey(config, "toHome")!;
  assert.deepEqual(back.legs.map((l) => `${l.from.id}>${l.to.id}`), ["LST>RDG", "RDG>TWY"]);
  assert.equal(attributesFor(config, "id", "toWork")?.viaName, "RDG");
  assert.equal(attributesFor(config, "id", "toWork")?.toName, "LST");

  const direct = journey({ ...config, changeStation: null }, "toWork")!;
  assert.equal(direct.legs.length, 1);
  assert.equal(attributesFor({ ...config, changeStation: null }, "id", "toWork")?.viaName, null);
  // An older saved config has no change fields at all.
  const { changeStation: _a, changeMinutes: _b, ...old } = config;
  assert.equal(journey(old, "toWork")!.legs.length, 1);
});
