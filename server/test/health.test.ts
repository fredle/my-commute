import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Commutes } from "../src/commutes.ts";
import { Store } from "../src/db.ts";
import { Health } from "../src/health.ts";
import { createApi } from "../src/http.ts";

function clocked() {
  let now = Date.parse("2026-12-01T07:00:00Z");
  const health = new Health(() => now);
  return { health, advance: (minutes: number) => (now += minutes * 60_000) };
}

test("a couple of failed pushes is noise; a run of them is a problem; one success clears it", () => {
  const { health } = clocked();
  health.push(false, "ECONNRESET");
  health.push(false, "ECONNRESET");
  assert.deepEqual(health.problems(), []);
  health.push(false, "ECONNRESET");
  assert.match(health.problems()[0]!, /last 3 Live Activity pushes failed \(ECONNRESET\)/);
  health.push(true);
  assert.deepEqual(health.problems(), []);
});

test("failures stop counting once they are old", () => {
  const { health, advance } = clocked();
  for (let i = 0; i < 3; i++) health.push(false, "HTTP 500");
  assert.equal(health.problems().length, 1);
  advance(31);
  assert.deepEqual(health.problems(), []);
});

test("a credential error is reported straight away and for hours", () => {
  const { health, advance } = clocked();
  health.push(false, "InvalidProviderToken");
  assert.match(health.problems()[0]!, /rejects our push credentials \(InvalidProviderToken\)/);
  advance(5 * 60);
  assert.equal(health.problems().length, 1, "still reported 5 hours later: nothing has proved it fixed");
  advance(2 * 60);
  assert.deepEqual(health.problems(), []);
});

test("feeds need five failures in a row, and recover on the first success", () => {
  const { health } = clocked();
  for (let i = 0; i < 4; i++) health.feed("trains", false, "HTTP 500 from api1.raildata.org.uk");
  assert.deepEqual(health.problems(), []);
  health.feed("trains", false, "HTTP 500 from api1.raildata.org.uk");
  assert.match(health.problems()[0]!, /trains feed has failed 5 times in a row \(HTTP 500 from api1\.raildata\.org\.uk\)/);
  health.feed("drive", false, "x");
  assert.equal(health.problems().length, 1, "drive has failed once only");
  health.feed("trains", true);
  assert.deepEqual(health.problems(), []);
});

test("/healthz/deep answers 503 with the reasons while something is wrong", async () => {
  const store = new Store(":memory:");
  const { health } = clocked();
  const commutes = new Commutes({ store, apns: null, drive: null, nationalRail: null, tfl: { appKey: null }, health, log: () => {} });
  const server = createApi({ store, commutes, tfl: { appKey: null }, health, log: () => {} });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await fetch(`${base}/healthz/deep`)).status, 200);
  health.push(false, "TopicDisallowed");
  const bad = await fetch(`${base}/healthz/deep`);
  assert.equal(bad.status, 503);
  const body = (await bad.json()) as { ok: boolean; problems: string[] };
  assert.equal(body.ok, false);
  assert.match(body.problems[0]!, /TopicDisallowed/);
  assert.equal((await fetch(`${base}/healthz`)).status, 200, "the plain liveness check stays green");

  await new Promise((r) => server.close(r));
  store.close();
});
