import assert from "node:assert/strict";
import { test } from "node:test";
import { Advisor, tidy } from "../src/advisor.ts";
import type { Apns } from "../src/apns.ts";
import { Commutes } from "../src/commutes.ts";
import { Store } from "../src/db.ts";
import { makeState, newProblems, problemKey, type StateInput } from "../src/logic.ts";
import type { Service, TrainSnapshot, UserConfig } from "../src/types.ts";

const now = new Date("2026-11-12T17:30:00Z"); // 17:30 in London (GMT)
const t0 = now.getTime() / 1000;
const at = (min: number) => t0 + min * 60;
const good = { good: true, text: "Good service" };

function service(min: number, extra: Partial<Service> = {}): Service {
  return { scheduled: at(min), expected: at(min), cancelled: false, platform: "4", destination: "Reading", reason: null, ...extra };
}
const board = (...services: Service[]): TrainSnapshot => ({ status: good, services });

function input(extra: Partial<StateInput>): StateInput {
  return {
    direction: "toHome",
    stage: "beforeLeaving",
    train: board(service(13), service(24), service(40)),
    drive: null,
    slowDriveMinutes: 10,
    walkMinutes: 10,
    now,
    timeZone: "Europe/London",
    ...extra,
  };
}

test("leave now: the walk and the trains it gets you", () => {
  // 10 min walk + 2 on the platform = 12; the 17:43 leaves in 13, so you have a minute to spare.
  const s = makeState(input({}));
  assert.equal(s.plan, "Leave now: 10 min walk, you'll make the 17:43 or 17:54.");
  assert.equal(s.leaveNow, true);
});

test("with time in hand it says when to leave instead", () => {
  const s = makeState(input({ train: board(service(30), service(45)) }));
  assert.equal(s.plan, "Leave by 17:48 (10 min walk) for the 18:00 or 18:15.");
  assert.equal(s.leaveNow, false);
});

test("heavier traffic that costs a train says which, and how long you'll wait", () => {
  // Usually 10 min + 5 to park = 15: the 17:46 is catchable. Today 22 + 5 = 27: the 17:46 is gone.
  const train = board(service(16), service(48), service(60));
  const usual = makeState(input({ direction: "toWork", train, drive: { minutes: 10, usualMinutes: 10 } }));
  assert.equal(usual.plan, "Leave now: 10 min drive, you'll make the 17:46 or 18:18.");

  const heavy = makeState(input({ direction: "toWork", train, drive: { minutes: 22, usualMinutes: 10 } }));
  assert.equal(
    heavy.plan,
    "Traffic is heavier (+12 min): you'll miss the 17:46 and make the 18:18 or 18:30. Leave by 17:51, or wait 21 min at the station if you go now.",
  );
  assert.equal(heavy.leaveNow, false);
});

test("traffic that costs nothing is left out of the plan", () => {
  const train = board(service(60), service(75));
  const s = makeState(input({ direction: "toWork", train, drive: { minutes: 14, usualMinutes: 10 } }));
  assert.doesNotMatch(s.plan!, /Traffic/);
});

test("a journey with a change names it, and the plan only exists before you set off", () => {
  const first = board(service(13, { arrival: at(33) }), service(24, { arrival: at(44) }));
  const second = board(service(40, { platform: "9" }), service(55));
  const change = { name: "Reading", minutes: 5, train: second, boardedArrival: null };
  const s = makeState(input({ train: first, change }));
  assert.equal(s.plan, "Leave now: 10 min walk, you'll make the 17:43 (change at Reading for the 18:10) or 17:54 (change at Reading for the 18:25).");

  assert.equal(makeState(input({ stage: "atStation", train: first, change })).plan, null);
  assert.equal(makeState(input({ stage: "driving", train: first, change })).leaveNow, false);
});

test("a late first train that costs you the connection is a problem in itself", () => {
  // The 17:43 is 6 min late: it reaches Reading at 18:09 instead of 18:03 and misses the 18:08.
  const first = board(service(13, { expected: at(19), arrival: at(39) }));
  const second = board(service(38), service(53));
  const s = makeState(input({ train: first, change: { name: "Reading", minutes: 5, train: second, boardedArrival: null } }));
  assert.ok(
    s.problems.some((p) => p.includes("running 6 min late costs you the 18:08 at Reading: 18:23 instead")),
    s.problems.join(" | "),
  );
});

test("a problem's numbers moving a little is not news, a new problem or a new band is", () => {
  const state = (problems: string[]) => ({ ...makeState(input({})), problems });
  const before = state(["🚆 17:43 6 min late: signal failure", "🚗 Drive 23 min (+8)"]);
  assert.deepEqual(newProblems(before, state(["🚆 17:43 7 min late: signal failure", "🚗 Drive 24 min (+9)"])), []);
  assert.deepEqual(newProblems(before, state(["🚆 17:43 11 min late: signal failure", "🚗 Drive 23 min (+8)"])), ["🚆 17:43 11 min late: signal failure"]);
  assert.deepEqual(newProblems(before, state(["🚆 17:54 cancelled"])), ["🚆 17:54 cancelled"]);
  assert.equal(problemKey("🚆 Next train 18:10"), problemKey("🚆 Next train 18:20"));
});

test("at the station, the arrival time is for the train about to leave, not the one after", () => {
  // The 17:43 leaves in 13 min and the 17:54 in 24; we are at the station at 17:42 and board the 17:43.
  const at42 = new Date(now.getTime() + 12 * 60_000);
  const first = board(service(13, { arrival: at(33) }), service(24, { arrival: at(44) }));
  const change = { name: "Reading", minutes: 5, train: board(service(40)), boardedArrival: null };
  const s = makeState(input({ stage: "atStation", now: at42, train: first, change }));
  assert.equal(s.changeAt, at(33), "the departing train's arrival, although it has dropped off the list of catchable ones");
});

// ---------------------------------------------------- the return commute and presence
interface Sent {
  payload: { aps: Record<string, unknown> };
}
const apns = (sent: Sent[]) =>
  ({
    send: async (_e: string, _t: string, payload: object) => {
      sent.push({ payload: payload as Sent["payload"] });
      return { ok: true, status: 200, gone: false };
    },
    close() {},
  }) as unknown as Apns;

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

function setup(cfg: UserConfig = config) {
  const sent: Sent[] = [];
  const store = new Store(":memory:");
  store.putUser("u1", cfg);
  const commutes = new Commutes({ store, apns: apns(sent), drive: null, nationalRail: null, tfl: { appKey: null }, log: () => {} });
  return { sent, store, commutes };
}

test("the way home starts only while the phone says it is at work", async () => {
  const { sent, store, commutes } = setup();
  const start = new Date("2026-11-12T17:31:00Z");

  await commutes.startDue(start);
  assert.equal(sent.length, 0, "no word from the phone yet");

  store.setPresence("u1", false, start.getTime() - 60_000);
  await commutes.startDue(start);
  assert.equal(sent.length, 0, "already left the office");

  // Walks in a few minutes late, still inside the 20 minute grace.
  store.setPresence("u1", true, start.getTime());
  await commutes.startDue(new Date(start.getTime() + 5 * 60_000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.payload.aps.event, "start");

  await commutes.startDue(new Date(start.getTime() + 6 * 60_000));
  assert.equal(sent.length, 1, "still only once a day");
});

test("the way to work is not held back by where the phone is", async () => {
  const { sent, commutes } = setup();
  await commutes.startDue(new Date("2026-11-12T07:01:00Z"));
  assert.equal(sent.length, 1);
});

test("presence is ignored when the app can't track location, and goes stale", async () => {
  const off = setup({ ...config, requireAtWork: false });
  await off.commutes.startDue(new Date("2026-11-12T17:31:00Z"));
  assert.equal(off.sent.length, 1, "without location tracking it starts on schedule as before");

  const stale = setup();
  stale.store.setPresence("u1", true, Date.parse("2026-11-11T09:00:00Z")); // 32 hours ago
  await stale.commutes.startDue(new Date("2026-11-12T17:31:00Z"));
  assert.equal(stale.sent.length, 0, "an old 'at work' isn't believed");
});

// ------------------------------------------------------------------- AI layer
test("advice is one plain sentence or nothing", () => {
  assert.equal(tidy("  NONE  "), null);
  assert.equal(tidy("None."), null);
  assert.equal(tidy(""), null);
  assert.equal(tidy("Take the Elizabeth line\nfrom Twyford."), "Take the Elizabeth line from Twyford.");
  assert.equal(tidy("x".repeat(300))!.length, 138);
});

test("the advisor sends facts only, caches, and fails quietly", async () => {
  const realFetch = globalThis.fetch;
  const requests: { url: string; body: { model: string; messages: { content: string }[] } }[] = [];
  let reply: () => Response = () => Response.json({ content: [{ type: "text", text: "Take the Elizabeth line from Twyford." }] });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(init.body as string) });
    return reply();
  }) as typeof fetch;
  try {
    const advisor = new Advisor("test-key", "claude-haiku-5-5", () => {});
    const ctx = { route: "Twyford → Paddington", stage: "beforeLeaving" as const, now: "07:40", problems: ["🚆 07:52 cancelled"], trains: ["08:10 platform 4"] };

    assert.equal(await advisor.advise(ctx), "Take the Elizabeth line from Twyford.");
    assert.equal(await advisor.advise(ctx), "Take the Elizabeth line from Twyford.");
    assert.equal(requests.length, 1, "the second answer came from the cache");
    assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
    assert.equal(requests[0]!.body.model, "claude-haiku-5-5");
    assert.match(requests[0]!.body.messages[0]!.content, /Twyford → Paddington[\s\S]*07:52 cancelled[\s\S]*08:10 platform 4/);

    reply = () => new Response("nope", { status: 500 });
    assert.equal(await advisor.advise({ ...ctx, problems: ["🚆 08:10 cancelled"] }), null, "a failing API just means no advice");
    reply = () => Response.json({ content: [{ type: "text", text: "NONE" }] });
    assert.equal(await advisor.advise({ ...ctx, problems: ["🚆 08:20 delayed"] }), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});
