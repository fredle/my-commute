// Starts, refreshes and ends commutes. Live Activity content is only ever written
// from here (the phone reports where it is; it never edits the activity itself),
// so there is a single source of truth.
import { randomUUID } from "node:crypto";
import type { Advisor } from "./advisor.ts";
import type { Analytics } from "./analytics.ts";
import { endPayload, startPayload, updatePayload, type Apns, type Alert, type PushResult } from "./apns.ts";
import { bankHolidays } from "./bankHolidays.ts";
import type { CommuteRow, Store } from "./db.ts";
import type { DriveTimes } from "./drive.ts";
import type { Health } from "./health.ts";
import { clock, makeState, needs, newProblems, sameContent } from "./logic.ts";
import { applyHistory } from "./platforms.ts";
import * as nationalRail from "./rail/nationalRail.ts";
import type { NationalRailConfig } from "./rail/nationalRail.ts";
import * as tfl from "./rail/tfl.ts";
import type { TflConfig } from "./rail/tfl.ts";
import { dueEntries, localTime, MAX_HOURS, nextStage, type RegionEvent } from "./schedule.ts";
import type { ActivityAttributes, ContentState, Direction, DriveEstimate, Stage, Station, TrainSnapshot, UserConfig } from "./types.ts";

/** Routine refresh interval while a commute runs. */
const REFRESH_SECONDS = 120;
/** Push even an unchanged state this often, so the Lock Screen never looks stale. */
const HEARTBEAT_SECONDS = 300;
/** "At work" is believed this long after the phone last said so (it only reports crossings). */
const PRESENCE_HOURS = 16;
/** Walking out of work a little before the start time still counts as being there for it. */
const LEFT_RECENTLY_MINUTES = 20;

export interface Deps {
  store: Store;
  apns: Apns | null;
  drive: DriveTimes | null;
  nationalRail: NationalRailConfig | null;
  tfl: TflConfig;
  /** Feeds the uptime check; optional so tests can leave it out. */
  health?: Health;
  /** The AI layer; absent unless an API key is set. */
  advisor?: Advisor;
  /** Usage metrics; absent in most tests. */
  analytics?: Analytics;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export function legs(config: UserConfig, direction: Direction): { from: Station; to: Station } | null {
  if (!config.homeStation || !config.workStation) return null;
  return direction === "toWork"
    ? { from: config.homeStation, to: config.workStation }
    : { from: config.workStation, to: config.homeStation };
}

const DEFAULT_CHANGE_MINUTES = 5;

export interface Journey {
  /** One leg, or two when the journey changes trains. In travel order. */
  legs: { from: Station; to: Station }[];
  via: Station | null;
  changeMinutes: number;
}

export function journey(config: UserConfig, direction: Direction): Journey | null {
  const route = legs(config, direction);
  if (!route) return null;
  const via = config.changeStation ?? null;
  const changeMinutes = config.changeMinutes ?? DEFAULT_CHANGE_MINUTES;
  // A change only works with National Rail at both ends; anything else is a single leg.
  if (!via || route.from.network !== "nr" || route.to.network !== "nr") return { legs: [route], via: null, changeMinutes };
  return { legs: [{ from: route.from, to: via }, { from: via, to: route.to }], via, changeMinutes };
}

export function attributesFor(config: UserConfig, commuteId: string, direction: Direction): ActivityAttributes | null {
  const route = journey(config, direction);
  if (!route) return null;
  const { from } = route.legs[0]!;
  const { to } = route.legs[route.legs.length - 1]!;
  return { commuteId, direction, fromName: from.name, toName: to.name, viaName: route.via?.name ?? null };
}

export class Commutes {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /** Scheduled starts skipped because the phone wasn't at work, logged once per user a day. */
  private readonly skipLogged = new Set<string>();
  /** After a failed push-to-start, not before this time (Unix ms), per user and day. */
  private readonly retryAfter = new Map<string, number>();

  private async trains(route: { from: Station; to: Station }, now: Date, offsetMinutes = 0): Promise<TrainSnapshot> {
    const snap = await this.liveTrains(route, now, offsetMinutes);
    // Only the National Rail feed has timetabled times that identify a train from day to day.
    if (route.from.network === "nr" && route.to.network === "nr" && this.deps.nationalRail) {
      try {
        applyHistory(this.deps.store, route.from.id, snap.services);
      } catch (error) {
        this.deps.log("platform history failed", { error: String(error) });
      }
    }
    return snap;
  }

  private async liveTrains(route: { from: Station; to: Station }, now: Date, offsetMinutes: number): Promise<TrainSnapshot> {
    if (route.from.network === "nr" && route.to.network === "nr") {
      if (this.deps.nationalRail) {
        return nationalRail.snapshot(this.deps.nationalRail, route.from.id, route.to.id, now, offsetMinutes);
      }
      // No National Rail feed: TfL covers the stations on the Elizabeth line and Overground.
      const [from, to] = await Promise.all(
        [route.from, route.to].map((s) => tfl.railStationsNear(this.deps.tfl, s.lat, s.lon)),
      );
      if (!from?.length || !to?.length) {
        return { status: { good: false, text: "No live times for this route yet" }, services: [] };
      }
      return tfl.snapshot(this.deps.tfl, from, to, now);
    }
    if (route.from.network === "tfl" && route.to.network === "tfl") {
      return tfl.snapshot(this.deps.tfl, route.from.id, route.to.id, now);
    }
    return { status: { good: false, text: "Pick two stations on the same network" }, services: [] };
  }

  private async driveTime(config: UserConfig, direction: Direction): Promise<DriveEstimate | null> {
    if (!this.deps.drive || !config.home || !config.homeStation) return null;
    const station = { lat: config.homeStation.lat, lon: config.homeStation.lon };
    const travel = config.travel ?? "drive";
    return direction === "toWork"
      ? this.deps.drive.estimate(config.home, station, travel)
      : this.deps.drive.estimate(station, config.home, travel);
  }

  /** What the Live Activity should show now. Feeds that fail are left out rather than failing it all. */
  async compute(
    config: UserConfig,
    direction: Direction,
    stage: Stage,
    now = new Date(),
    previous: ContentState | null = null,
  ): Promise<ContentState> {
    const plan = journey(config, direction);
    const want = needs(direction, stage, plan?.via != null);
    const nowSec = Math.floor(now.getTime() / 1000);
    const leg = (i: number, offsetMinutes = 0) =>
      plan && want.trains
        ? this.trains(plan.legs[i]!, now, offsetMinutes).then(
            (snap) => {
              this.deps.health?.feed("trains", true);
              return snap;
            },
            (e: unknown) => {
              this.deps.log("trains failed", { error: String(e) });
              this.deps.health?.feed("trains", false, String(e));
              return null;
            },
          )
        : null;
    const drivePromise = want.drive
      ? this.driveTime(config, direction).then(
          (estimate) => {
            if (estimate) this.deps.health?.feed("drive", true);
            return estimate;
          },
          (e: unknown) => {
            this.deps.log("drive failed", { error: String(e) });
            this.deps.health?.feed("drive", false, String(e));
            return null;
          },
        )
      : null;
    // Once on the first train only the second leg matters.
    const train = plan?.via && stage === "onTrain" ? null : await leg(0);
    let offset = 0;
    if (plan?.via) {
      // Start the second board when you reach the change station, so a long first leg can't push
      // the onward trains past the end of it.
      const arrivals = (train?.services ?? [])
        .filter((s) => !s.cancelled && s.arrival != null && (s.expected ?? s.scheduled) >= nowSec)
        .map((s) => s.arrival as number);
      const arrive = stage === "onTrain" ? (previous?.changeAt ?? null) : arrivals.length > 0 ? Math.min(...arrivals) : null;
      if (arrive !== null) offset = Math.max(0, Math.floor((arrive + plan.changeMinutes * 60 - nowSec) / 300) * 5);
    }
    const [change, drive] = await Promise.all([plan?.via ? leg(1, offset) : null, drivePromise]);
    return makeState({
      direction,
      stage,
      train,
      change: plan?.via
        ? { name: plan.via.name, minutes: plan.changeMinutes, train: change, boardedArrival: previous?.changeAt ?? null }
        : null,
      drive,
      slowDriveMinutes: config.slowDriveMinutes,
      travel: config.travel ?? "drive",
      walkMinutes: config.walkMinutes,
      now,
      timeZone: config.timeZone,
    });
  }

  /**
   * A commute the app started itself (button, Shortcut or Siri). The app creates the
   * Live Activity from the returned attributes and state, then sends its push token.
   */
  async startManual(userId: string, config: UserConfig, direction: Direction, now = new Date()) {
    const id = randomUUID();
    const attributes = attributesFor(config, id, direction);
    if (!attributes) return null;
    // Starting a new one replaces any that is running.
    for (const running of this.deps.store.runningCommutesFor(userId)) await this.end(running, now);
    const state = await this.compute(config, direction, "beforeLeaving", now);
    this.deps.analytics?.count("commutes_manual");
    this.deps.store.insertCommute({
      id,
      userId,
      direction,
      dayKey: null,
      started: now.getTime(),
      ends: now.getTime() + MAX_HOURS[direction] * 3_600_000,
      stage: "beforeLeaving",
      activityToken: null,
      lastState: state,
      lastPush: now.getTime(),
      ended: null,
    });
    return { attributes, state };
  }

  /** Starts any scheduled commutes that are due, by push-to-start. */
  async startDue(now = new Date()): Promise<void> {
    if (!this.deps.apns) return;
    for (const user of this.deps.store.schedulableUsers()) {
      const holidays = user.config.skipBankHolidays ? await bankHolidays(user.config.bankHolidayRegion) : new Set<string>();
      for (const entry of dueEntries(user.config, now, holidays)) {
        // The way home starts only from the office. If the phone isn't there yet (or has
        // left already), skip; it can still start later in the grace window if it arrives.
        if (entry.direction === "toHome" && user.config.requireAtWork && !this.atWork(user.id, now)) {
          const key = `${user.id}|${localTime(now, user.config.timeZone).date}`;
          if (!this.skipLogged.has(key)) {
            if (this.skipLogged.size > 1000) this.skipLogged.clear();
            this.skipLogged.add(key);
            this.deps.log("return commute held: the phone has not said it is at work");
          }
          continue;
        }
        await this.startScheduled(user.id, user.config, entry.direction, now).catch((e: unknown) =>
          this.deps.log("scheduled start failed", { error: String(e) }),
        );
      }
    }
  }

  private async startScheduled(userId: string, config: UserConfig, direction: Direction, now: Date) {
    const id = randomUUID();
    const attributes = attributesFor(config, id, direction);
    if (!attributes || !config.pushToStartToken || !this.deps.apns) return;
    const dayKey = localTime(now, config.timeZone).date;
    const retryKey = `${userId}|${direction}|${dayKey}`;
    if ((this.retryAfter.get(retryKey) ?? 0) > now.getTime()) return;
    const inserted = this.deps.store.insertCommute({
      id,
      userId,
      direction,
      dayKey,
      started: now.getTime(),
      ends: now.getTime() + MAX_HOURS[direction] * 3_600_000,
      stage: "beforeLeaving",
      activityToken: null,
      lastState: null,
      lastPush: 0,
      ended: null,
    });
    if (!inserted) return; // Already started today.
    this.deps.analytics?.count("commutes_scheduled");

    for (const running of this.deps.store.runningCommutesFor(userId)) {
      if (running.id !== id) await this.end(running, now);
    }
    const state = await this.withAdvice(
      await this.compute(config, direction, "beforeLeaving", now),
      null,
      `${attributes.fromName} → ${attributes.toName}${attributes.viaName ? ` via ${attributes.viaName}` : ""}`,
    );
    const alert = startAlert(attributes, state);
    const result = await this.push(
      config.apnsEnvironment,
      config.pushToStartToken,
      startPayload(attributes, state, alert, sec(now)),
      10,
    );
    this.deps.log("push-to-start", { status: result.status, reason: result.reason });
    if (result.ok) {
      this.deps.store.updateCommute(id, { lastState: state, lastPush: now.getTime() });
    } else if (result.gone) {
      this.deps.store.updateCommute(id, { ended: now.getTime() });
      // Re-read the settings: the user may have changed them, or deleted themselves, since this tick began.
      const current = this.deps.store.getUser(userId);
      if (current) this.deps.store.putUser(userId, { ...current, pushToStartToken: null });
    } else {
      // A network or Apple hiccup: free today's slot so a later tick can try again while it is still in
      // the grace window, rather than losing the whole commute to one failed push.
      this.deps.store.deleteCommute(id);
      this.retryAfter.set(retryKey, now.getTime() + 60_000);
      if (this.retryAfter.size > 1000) this.retryAfter.clear();
    }
  }

  /** Sends a push and tells the health check how it went. A dead phone token says nothing about us. */
  private async push(...args: Parameters<Apns["send"]>): Promise<PushResult> {
    const result = await this.deps.apns!.send(...args);
    this.deps.analytics?.count(result.ok ? "pushes_sent" : "pushes_failed");
    if (!result.gone) this.deps.health?.push(result.ok, result.reason ?? (result.status ? `HTTP ${result.status}` : ""));
    return result;
  }

  private atWork(userId: string, now: Date): boolean {
    const p = this.deps.store.getPresence(userId);
    if (!p) return false;
    if (p.atWork) return now.getTime() - p.updated < PRESENCE_HOURS * 3_600_000;
    return p.leftWork !== null && now.getTime() - p.leftWork < LEFT_RECENTLY_MINUTES * 60_000;
  }

  /** Adds the AI layer's one-liner when there is a problem to advise on, reusing the last while it stands. */
  private async withAdvice(state: ContentState, previous: ContentState | null, route: string): Promise<ContentState> {
    const advisor = this.deps.advisor;
    if (!advisor || state.problems.length === 0) return { ...state, advice: null };
    if (previous?.advice && JSON.stringify(previous.problems) === JSON.stringify(state.problems)) {
      return { ...state, advice: previous.advice };
    }
    const tz = "Europe/London";
    this.deps.analytics?.count("advice_requests");
    const advice = await advisor.advise({
      route,
      stage: state.stage,
      now: clock(state.updated, tz),
      problems: state.problems,
      trains: state.departures.map(
        (d) => `${clock(d.time, tz)}${d.late ? ` (${d.late} min late)` : ""}${d.platform ? ` platform ${d.platform}` : ""}${d.onward ? `, then ${clock(d.onward.time, tz)} onward` : ""}`,
      ),
    });
    return { ...state, advice };
  }

  /** The app reports the update token of an activity it now shows. */
  setActivityToken(commute: CommuteRow, token: string): void {
    this.deps.store.updateCommute(commute.id, { activityToken: token });
    // The commute ended before the phone got round to sending its token: end that activity too,
    // or it would sit on the Lock Screen with nothing left to update it.
    const user = commute.ended ? this.deps.store.getUser(commute.userId) : null;
    if (user && this.deps.apns) {
      const now = new Date();
      const state = { ...(commute.lastState ?? emptyState(commute.stage, now)), stage: commute.stage, updated: sec(now) };
      void this.push(user.apnsEnvironment, token, endPayload(state, sec(now)), 10).catch(() => {});
    }
  }

  /** The phone crossed a geofence. Moves the commute on and pushes straight away if that changes it. */
  async regionEvent(commute: CommuteRow, config: UserConfig, event: RegionEvent, now = new Date()): Promise<Stage> {
    const stage = nextStage(commute.direction, commute.stage, event);
    if (stage === commute.stage) return stage;
    this.deps.store.updateCommute(commute.id, { stage });
    const updated = { ...commute, stage };
    if (stage === "arrived") await this.end(updated, now);
    else await this.refresh(updated, config, now, true);
    return stage;
  }

  async end(commute: CommuteRow, now = new Date()): Promise<void> {
    this.deps.store.updateCommute(commute.id, { ended: now.getTime() });
    const user = this.deps.store.getUser(commute.userId);
    if (!commute.activityToken || !this.deps.apns || !user) return;
    const state = { ...(commute.lastState ?? emptyState(commute.stage, now)), stage: commute.stage, updated: sec(now) };
    await this.push(user.apnsEnvironment, commute.activityToken, endPayload(state, sec(now)), 10);
  }

  /** Refreshes every running commute that is due a refresh, and ends the ones that ran out. */
  async refreshAll(now = new Date()): Promise<void> {
    for (const commute of this.deps.store.runningCommutes()) {
      const config = this.deps.store.getUser(commute.userId);
      if (!config) continue;
      if (now.getTime() >= commute.ends) {
        await this.end(commute, now);
        continue;
      }
      // Without an update token there's nobody to push to yet. Give up after 15 minutes.
      if (!commute.activityToken) {
        if (now.getTime() - commute.started > 15 * 60_000) {
          this.deps.log("no update token 15 minutes after the start: giving up on this commute");
          this.deps.store.updateCommute(commute.id, { ended: now.getTime() });
        }
        continue;
      }
      if (now.getTime() - commute.lastPush < REFRESH_SECONDS * 1000 - 5_000) continue;
      await this.refresh(commute, config, now, false).catch((e: unknown) =>
        this.deps.log("refresh failed", { error: String(e) }),
      );
    }
  }

  private async refresh(commute: CommuteRow, config: UserConfig, now: Date, force: boolean): Promise<void> {
    if (!commute.activityToken || !this.deps.apns) return;
    const route = journey(config, commute.direction);
    const state = await this.withAdvice(
      await this.compute(config, commute.direction, commute.stage, now, commute.lastState),
      commute.lastState,
      route ? `${route.legs[0]!.from.name} → ${route.legs[route.legs.length - 1]!.to.name}${route.via ? ` via ${route.via.name}` : ""}` : "",
    );
    const changed = !commute.lastState || !sameContent(commute.lastState, state);
    const heartbeat = now.getTime() - commute.lastPush >= HEARTBEAT_SECONDS * 1000;
    if (!force && !changed && !heartbeat) return;

    const fresh = newProblems(commute.lastState, state);
    let alert: Alert | null =
      fresh.length > 0 ? { title: "Commute problem", body: [...fresh, state.advice].filter(Boolean).join("\n") } : null;
    // No new problem, but it has just become time to go. Nothing else about the plan is worth a sound.
    if (!alert && commute.lastState && !commute.lastState.leaveNow && state.leaveNow && state.stage === "beforeLeaving" && state.plan) {
      alert = { title: "Leave now", body: state.plan };
    }
    const result = await this.push(
      config.apnsEnvironment,
      commute.activityToken,
      updatePayload(state, alert, sec(now)),
      alert || force ? 10 : 5,
    );
    if (result.ok) {
      this.deps.store.updateCommute(commute.id, { lastState: state, lastPush: now.getTime() });
    } else if (result.gone) {
      // The user dismissed the activity, or it expired.
      this.deps.store.updateCommute(commute.id, { ended: now.getTime(), activityToken: null });
    } else {
      // Wait a full refresh interval before trying again, rather than every tick.
      this.deps.store.updateCommute(commute.id, { lastPush: now.getTime() });
      this.deps.log("update push failed", { status: result.status, reason: result.reason });
    }
  }
}

function sec(d: Date): number {
  return Math.floor(d.getTime() / 1000);
}

function emptyState(stage: Stage, now: Date): ContentState {
  return { problems: [], departures: [], driveMinutes: null, travel: "drive", plan: null, leaveNow: false, advice: null, stage, changeAt: null, updated: sec(now) };
}

function startAlert(a: ActivityAttributes, state: ContentState): Alert {
  const title = state.leaveNow ? "Leave now" : a.direction === "toWork" ? "Commute to work" : "Commute home";
  const body = [state.plan ?? state.problems[0], state.advice].filter(Boolean).join("\n");
  return { title, body: body || `${a.fromName} → ${a.toName}: all clear` };
}
