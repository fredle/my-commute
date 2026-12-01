import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/db.ts";
import { applyHistory, predict, serviceKey } from "../src/platforms.ts";
import type { Service } from "../src/types.ts";

/** 17:43 London time on the given day (GMT in November). */
const at = (day: string) => Date.parse(`${day}T17:43:00Z`) / 1000;

function service(day: string, platform: string | null, extra: Partial<Service> = {}): Service {
  const t = at(day);
  return { scheduled: t, expected: t, cancelled: false, platform, destination: "Reading", reason: null, ...extra };
}

test("serviceKey uses the UK clock and day type", () => {
  // 2026-07-04 is a Saturday; 23:30 UTC is 00:30 BST on Sunday the 5th.
  const k = serviceKey("PAD", Date.parse("2026-07-04T23:30:00Z") / 1000, "Reading");
  assert.deepEqual(k, { station: "PAD", time: "00:30", destination: "Reading", dayType: "sunday", date: "2026-07-05" });
  assert.equal(serviceKey("PAD", at("2026-11-23"), "Reading").dayType, "weekday");
});

test("predict needs repeat sightings and a clear majority", () => {
  assert.equal(predict([]), null);
  assert.equal(predict(["4"]), null);
  assert.equal(predict(["4", "4"]), "4");
  assert.equal(predict(["4", "5", "4", "4", "9"]), "4");
  assert.equal(predict(["4", "5", "4", "5"]), null);
  assert.equal(predict(["4", "5", "6"]), null);
});

test("history fills in the expected platform until the real one is announced", () => {
  const store = new Store(":memory:");
  // Last week's weekdays: platform 11 three times, 12 once.
  for (const [day, p] of [["2026-11-23", "11"], ["2026-11-24", "11"], ["2026-11-25", "12"], ["2026-11-26", "11"]] as const) {
    applyHistory(store, "PAD", [service(day, p)]);
  }
  const today = [service("2026-11-30", null), service("2026-11-30", "9", { destination: "Oxford" })];
  applyHistory(store, "PAD", today);
  assert.equal(today[0]!.expectedPlatform, "11");
  assert.equal(today[1]!.expectedPlatform, undefined, "an announced platform needs no guess");

  // A different destination at the same time is a different train.
  const other = [service("2026-11-30", null, { destination: "Didcot Parkway" })];
  applyHistory(store, "PAD", other);
  assert.equal(other[0]!.expectedPlatform, null);
  store.close();
});

test("weekend trains use weekend history when there is enough", () => {
  const store = new Store(":memory:");
  for (const day of ["2026-11-23", "2026-11-24", "2026-11-25"]) applyHistory(store, "PAD", [service(day, "11")]);
  for (const day of ["2026-11-21", "2026-11-14"]) applyHistory(store, "PAD", [service(day, "3")]); // Saturdays
  const sat = [service("2026-11-28", null)];
  applyHistory(store, "PAD", sat);
  assert.equal(sat[0]!.expectedPlatform, "3");

  // Not enough Sunday history: fall back to every day.
  const sun = [service("2026-11-29", null)];
  applyHistory(store, "PAD", sun);
  assert.equal(sun[0]!.expectedPlatform, "11");
  store.close();
});

test("today's own sighting doesn't count, and cancelled trains aren't recorded", () => {
  const store = new Store(":memory:");
  applyHistory(store, "PAD", [service("2026-11-23", "11", { cancelled: true }), service("2026-11-24", "11")]);
  const later = [service("2026-11-25", "11")];
  applyHistory(store, "PAD", later);
  const s = [service("2026-11-25", null)];
  applyHistory(store, "PAD", s);
  assert.equal(s[0]!.expectedPlatform, null, "one earlier day isn't enough");
  store.close();
});
