import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Apns } from "../src/apns.ts";
import { Commutes } from "../src/commutes.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { snapshot } from "../src/rail/nationalRail.ts";
import type { UserConfig } from "../src/types.ts";

const config: UserConfig = {
  timeZone: "Europe/London",
  home: { lat: 51.53, lon: -0.45 },
  homeStation: { id: "HAY", name: "Hayes & Harlington", lat: 51.503, lon: -0.419, network: "nr" },
  workStation: { id: "LST", name: "London Liverpool Street", lat: 51.518, lon: -0.081, network: "nr" },
  schedule: [
    { day: 4, direction: "toWork", start: "07:00" },
    { day: 4, direction: "toHome", start: "17:30" },
  ],
  requireAtWork: true,
  slowDriveMinutes: 10,
  walkMinutes: 5,
  skipBankHolidays: false,
  bankHolidayRegion: "england-and-wales",
  pausedUntil: null,
  pushToStartToken: "aa".repeat(40),
  apnsEnvironment: "production",
};

function setup(results: { ok: boolean; status: number; gone?: boolean }[]) {
  const sent: object[] = [];
  const store = new Store(":memory:");
  store.putUser("u1", config);
  const apns = {
    send: async (_e: string, _t: string, payload: object) => {
      sent.push(payload);
      const r = results.shift() ?? { ok: true, status: 200 };
      return { gone: false, ...r };
    },
    close() {},
  } as unknown as Apns;
  return { sent, store, commutes: new Commutes({ store, apns, drive: null, nationalRail: null, tfl: { appKey: null }, log: () => {} }) };
}

test("leaving work a minute before the start time still counts as being there", async () => {
  const { sent, store, commutes } = setup([]);
  const start = new Date("2026-11-12T17:30:00Z");
  store.setPresence("u1", true, start.getTime() - 3 * 3_600_000); // got in at 14:30
  store.setPresence("u1", false, start.getTime() - 2 * 60_000); // walked out at 17:28
  await commutes.startDue(start);
  assert.equal(sent.length, 1, "17:30 start, left at 17:28");
});

test("having left long ago, or never having been there, does not", async () => {
  const gone = setup([]);
  const start = new Date("2026-11-12T17:30:00Z");
  gone.store.setPresence("u1", true, start.getTime() - 5 * 3_600_000);
  gone.store.setPresence("u1", false, start.getTime() - 60 * 60_000); // left an hour ago
  await gone.commutes.startDue(start);
  assert.equal(gone.sent.length, 0);

  // A "not at work" reading with no "at work" before it (the phone's first report) isn't a departure.
  const never = setup([]);
  never.store.setPresence("u1", false, start.getTime() - 60_000);
  await never.commutes.startDue(start);
  assert.equal(never.sent.length, 0);
});

test("a failed push-to-start is tried again, a dead token is not", async () => {
  const { sent, store, commutes } = setup([{ ok: false, status: 0 }]);
  const t = new Date("2026-11-12T07:01:00Z");
  await commutes.startDue(t);
  assert.equal(sent.length, 1);
  assert.equal(store.runningCommutes().length, 0, "the day's slot is free again");

  await commutes.startDue(new Date(t.getTime() + 30_000));
  assert.equal(sent.length, 1, "not within a minute");
  await commutes.startDue(new Date(t.getTime() + 90_000));
  assert.equal(sent.length, 2, "a minute and a half later it goes again");
  assert.equal(store.runningCommutes().length, 1);

  const dead = setup([{ ok: false, status: 410, gone: true }]);
  await dead.commutes.startDue(t);
  assert.equal(dead.store.getUser("u1")!.pushToStartToken, null);
  await dead.commutes.startDue(new Date(t.getTime() + 90_000));
  assert.equal(dead.sent.length, 1, "no token, no more tries");
});

test("the push that starts an activity asks for its update token", async () => {
  const { sent, commutes } = setup([]);
  await commutes.startDue(new Date("2026-11-12T07:01:00Z"));
  const aps = (sent[0] as { aps: Record<string, unknown> }).aps;
  assert.equal(aps["input-push-token"], 1);
});

test("presence is accepted before the settings have arrived", async () => {
  const store = new Store(":memory:");
  const commutes = new Commutes({ store, apns: null, drive: null, nationalRail: null, tfl: { appKey: null }, log: () => {} });
  const server = createApi({ store, commutes, tfl: { appKey: null }, log: () => {} });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/v1/presence`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${"b".repeat(43)}`, "content-type": "application/json" },
    body: JSON.stringify({ atWork: true }),
  });
  assert.equal(res.status, 200, "no 409 for a phone that is still sending its settings");
  await new Promise((r) => server.close(r));
});

test("the change station's board starts when you get there", async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return Response.json({ trainServices: [] });
  }) as typeof fetch;
  try {
    const cfg = { apiKey: "k", baseUrl: "https://rail.example/api" };
    await snapshot(cfg, "TWY", "RDG", new Date());
    await snapshot(cfg, "RDG", "PAD", new Date(), 55);
    await snapshot(cfg, "RDG", "PAD", new Date(), 500);
    assert.doesNotMatch(urls[0]!, /timeOffset/);
    assert.match(urls[1]!, /timeOffset=55&/);
    assert.match(urls[2]!, /timeOffset=119&/, "capped at what the service allows");
    assert.match(urls[0]!, /numRows=10/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
