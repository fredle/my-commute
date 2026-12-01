// Turns train and drive readings into what the Live Activity shows. It leads with
// whatever is wrong and stays quiet when nothing is.
import type { ContentState, Departure, Direction, DriveEstimate, Stage, Travel, TrainSnapshot } from "./types.ts";

/** A next train further off than this is a problem in itself. */
export const TRAIN_GAP_MINUTES = 20;
/** Time to park (or lock the bike) and get to the platform. Walking has none. */
export const PARK_MINUTES: Record<Travel, number> = { drive: 5, cycle: 3, walk: 0 };
/** Trains leaving sooner than this can't be caught even from the platform. */
export const PLATFORM_MINUTES = 2;
/** A train at least this late is called out. */
export const LATE_MINUTES = 5;
/** Leaving within this long of the latest you can is "leave now". */
const NOW_SLACK_MINUTES = 4;
/** Heavier traffic than usual by this much is worth saying so when it costs you a train. */
const TRAFFIC_NOTE_MINUTES = 3;
const NOUN: Record<Travel, string> = { drive: "drive", cycle: "ride", walk: "walk" };
/** Only trains leaving within this window are checked for cancellations and delays. */
const WATCH_MINUTES = 30;

export interface ChangeInput {
  /** Where the journey changes trains. */
  name: string;
  /** Minutes needed to get off one train and onto the next. */
  minutes: number;
  /** Trains from the change station to the end; null when that feed failed. */
  train: TrainSnapshot | null;
  /** Unix seconds you reach the change station on the train you're on, from the last state. */
  boardedArrival: number | null;
}

export interface StateInput {
  direction: Direction;
  stage: Stage;
  /** Trains from the start station (to the change station, if there is one). */
  train: TrainSnapshot | null;
  /** The second leg; present only for journeys with a change. */
  change?: ChangeInput | null;
  drive: DriveEstimate | null;
  slowDriveMinutes: number;
  /** How you get to the station near home; defaults to driving. */
  travel?: Travel;
  /** Walk between work and its station, for the evening. */
  walkMinutes: number;
  now: Date;
  timeZone: string;
}

/**
 * Which data a stage needs: no point fetching trains once you're on one, unless the
 * journey changes, when the second train still matters.
 */
export function needs(direction: Direction, stage: Stage, hasChange = false): { trains: boolean; drive: boolean } {
  if (stage === "arrived") return { trains: false, drive: false };
  if (direction === "toWork") {
    return { trains: stage !== "onTrain" || hasChange, drive: stage === "beforeLeaving" };
  }
  return { trains: stage === "beforeLeaving" || stage === "atStation" || (hasChange && stage === "onTrain"), drive: true };
}

/** Minutes from now until you could be on the platform. */
export function minutesToPlatform(
  input: Pick<StateInput, "direction" | "stage" | "drive" | "walkMinutes" | "travel">,
): number {
  if (input.stage !== "beforeLeaving") return PLATFORM_MINUTES;
  if (input.direction === "toWork") {
    return input.drive ? input.drive.minutes + PARK_MINUTES[input.travel ?? "drive"] : PLATFORM_MINUTES;
  }
  return input.walkMinutes + PLATFORM_MINUTES;
}

/**
 * Problems and the next catchable trains from one board. `label` names the station for
 * a change, so its lines read "Reading 08:12 cancelled" rather than being mistaken for
 * the first train's.
 */
function inspect(train: TrainSnapshot, earliest: number, timeZone: string, label = "") {
  const problems: string[] = [];
  const at = (t: number) => (label ? `${label} ${clock(t, timeZone)}` : clock(t, timeZone));
  // A train counts as catchable on whichever of its times is later.
  const reachable = train.services.filter((s) => Math.max(s.scheduled, s.expected ?? s.scheduled) >= earliest);

  if (!train.status.good) problems.push(`🚆 ${label ? `${label}: ` : ""}${train.status.text}`);

  for (const s of reachable.filter((s) => s.scheduled - earliest <= WATCH_MINUTES * 60).slice(0, 3)) {
    const why = s.reason ? `: ${s.reason}` : "";
    if (s.cancelled) {
      problems.push(`🚆 ${at(s.scheduled)} cancelled${why}`);
    } else if (s.expected === null) {
      problems.push(`🚆 ${at(s.scheduled)} delayed${why}`);
    } else if (s.expected - s.scheduled >= LATE_MINUTES * 60) {
      problems.push(`🚆 ${at(s.scheduled)} ${Math.round((s.expected - s.scheduled) / 60)} min late${why}`);
    }
  }

  const departures: Departure[] = reachable
    .filter((s) => !s.cancelled && s.expected !== null)
    .sort((a, b) => (a.expected as number) - (b.expected as number))
    .slice(0, 3)
    .map((s) => ({
      time: s.expected as number,
      arrive: s.arrival ?? null,
      onward: null,
      late: s.expected === s.scheduled ? null : Math.round(((s.expected as number) - s.scheduled) / 60),
      platform: s.platform,
      expectedPlatform: s.platform ? null : (s.expectedPlatform ?? null),
      destination: s.destination,
    }));

  const first = departures[0];
  if (!first) {
    problems.push(label ? `🚆 ${label}: no trains listed` : "🚆 No trains listed");
  } else if (problems.length === 0 && first.time - earliest > TRAIN_GAP_MINUTES * 60) {
    problems.push(label ? `🚆 ${label}: next train ${clock(first.time, timeZone)}` : `🚆 Next train ${clock(first.time, timeZone)}`);
  }
  return { problems, departures };
}

const SLOWER_MINUTES = 2;

/** The later departure that reaches the end soonest, if it beats `d` by SLOWER_MINUTES or more. */
function fasterThan(departures: Departure[], i: number): Departure | null {
  const d = departures[i];
  if (d.arrive === null) return null;
  let best: Departure | null = null;
  for (const o of departures.slice(i + 1)) {
    if (o.arrive === null || o.arrive > d.arrive - SLOWER_MINUTES * 60) continue;
    if (!best || o.arrive < (best.arrive as number)) best = o;
  }
  return best;
}

/** Flags trains that a later one overtakes (no-change journeys only). */
function markSlower(departures: Departure[]): Departure[] {
  return departures.map((d, i) => (fasterThan(departures, i) ? { ...d, slower: true } : d));
}

function fasterTrain(departures: Departure[]): Departure | null {
  return departures.length ? fasterThan(departures, 0) : null;
}

export function makeState(input: StateInput): ContentState {
  const { train, drive, now, timeZone } = input;
  const change = input.change ?? null;
  const travel = input.travel ?? "drive";
  const problems: string[] = [];
  let departures: Departure[] = [];
  let changeAt: number | null = null;
  const nowSec = Math.floor(now.getTime() / 1000);

  if (change && input.stage === "onTrain") {
    // On the first train: what matters is what leaves the change station.
    changeAt = change.boardedArrival;
    const readyAt = Math.max(nowSec + PLATFORM_MINUTES * 60, (changeAt ?? nowSec) + change.minutes * 60);
    // Once you've had time to change, you're on the second train and there's nothing to add.
    const changed = changeAt !== null && nowSec > changeAt + (change.minutes + 10) * 60;
    if (change.train && !changed) {
      const r = inspect(change.train, readyAt, timeZone, change.name);
      problems.push(...r.problems);
      departures = r.departures;
    }
  } else if (train) {
    const r = inspect(train, nowSec + minutesToPlatform(input) * 60, timeZone);
    problems.push(...r.problems);
    departures = r.departures;
    if (!change) departures = markSlower(departures);

    const second = change?.train;
    if (change && second) {
      const options = second.services
        .filter((s) => !s.cancelled && s.expected !== null)
        .sort((a, b) => (a.expected as number) - (b.expected as number));
      // Pair each train with the first one from the change station it can still connect to.
      departures = departures.map((d) => {
        if (d.arrive === null) return d;
        const ready = d.arrive + change.minutes * 60;
        const next = options.find((s) => (s.expected as number) >= ready);
        if (!next) return d;
        return {
          ...d,
          onward: {
            time: next.expected as number,
            late: next.expected === next.scheduled ? null : Math.round(((next.expected as number) - next.scheduled) / 60),
            platform: next.platform,
            expectedPlatform: next.platform ? null : (next.expectedPlatform ?? null),
            destination: next.destination,
          },
        };
      });
      const arrive = departures[0]?.arrive ?? null;
      if (arrive !== null) problems.push(...inspect(second, arrive + change.minutes * 60, timeZone, change.name).problems);

      // A late first train that costs you the connection you'd planned on.
      const d0 = departures[0];
      if (d0?.arrive != null && d0.onward && (d0.late ?? 0) >= LATE_MINUTES) {
        const late = d0.late as number;
        const planned = options.find((s) => (s.expected as number) >= d0.arrive! - late * 60 + change.minutes * 60);
        if (planned && (planned.expected as number) < d0.onward.time) {
          problems.push(
            `🔁 The ${clock(d0.time - late * 60, timeZone)} running ${late} min late costs you the ${clock(planned.expected as number, timeZone)} at ${change.name}: ${clock(d0.onward.time, timeZone)} instead`,
          );
        }
      }
    }
    changeAt = departures[0]?.arrive ?? null;
    // At the station you board the train that is about to leave, which has dropped off the list
    // by then: use the first one not yet gone, not the one after it.
    if (change && input.stage === "atStation") {
      const boarding = train.services
        .filter((s) => !s.cancelled && s.expected !== null && s.arrival != null && s.expected >= nowSec - 60)
        .sort((a, b) => (a.expected as number) - (b.expected as number))[0];
      changeAt = boarding?.arrival ?? changeAt;
    }
  }

  const made = input.stage === "beforeLeaving" ? makePlan(input, departures) : { plan: null, leaveNow: false };
  const { leaveNow } = made;
  let plan = made.plan;
  const fast = plan ? fasterTrain(departures) : null;
  if (plan && fast && departures[0]?.slower) {
    const c = (t: number) => clock(t, timeZone);
    plan += ` The ${c(departures[0].time)} stops more: the ${c(fast.time)} gets there first (${c(fast.arrive as number)}).`;
  }

  const showDrive = drive !== null && needs(input.direction, input.stage, change !== null).drive;
  // Traffic only matters in a car.
  if (showDrive && travel === "drive" && drive.minutes - drive.usualMinutes >= input.slowDriveMinutes) {
    problems.push(`🚗 Drive ${drive.minutes} min (+${drive.minutes - drive.usualMinutes})`);
  }

  return {
    problems,
    departures,
    driveMinutes: showDrive ? drive.minutes : null,
    travel,
    plan,
    leaveNow,
    advice: null,
    stage: input.stage,
    changeAt,
    updated: nowSec,
  };
}

/**
 * The sentence the Lock Screen leads with before you set off: when to go and which
 * trains that gets you. It says what traffic is costing you only when it costs a train,
 * and names the change for journeys that have one.
 */
function makePlan(input: StateInput, departures: Departure[]): { plan: string | null; leaveNow: boolean } {
  const first = departures[0];
  if (!first) return { plan: null, leaveNow: false };
  const { timeZone, drive } = input;
  const nowSec = Math.floor(input.now.getTime() / 1000);
  const c = (t: number) => clock(t, timeZone);
  const travel = input.travel ?? "drive";
  const via = input.change?.name ?? null;

  // The latest you can set off and still make the first train.
  const leaveBy = first.time - minutesToPlatform(input) * 60;
  const leaveNow = leaveBy - nowSec < NOW_SLACK_MINUTES * 60;

  const one = (d: Departure) => (via && d.onward ? `${c(d.time)} (change at ${via} for the ${c(d.onward.time)})` : c(d.time));
  const second = departures[1];
  const trains = `the ${one(first)}${second ? ` or ${one(second)}` : ""}`;

  let leg: string | null = null;
  if (input.direction === "toWork") {
    if (drive) leg = `${drive.minutes} min ${NOUN[travel]}`;
  } else if (input.walkMinutes > 0) {
    leg = `${input.walkMinutes} min walk`;
  }

  // Heavier traffic that costs you the train you'd usually catch.
  if (input.direction === "toWork" && travel === "drive" && drive && input.train) {
    const extra = drive.minutes - drive.usualMinutes;
    const usualReady = nowSec + (drive.usualMinutes + PARK_MINUTES.drive) * 60;
    const usual = input.train.services
      .filter((s) => !s.cancelled && s.expected !== null && Math.max(s.scheduled, s.expected) >= usualReady)
      .sort((a, b) => (a.expected as number) - (b.expected as number))[0];
    if (extra >= TRAFFIC_NOTE_MINUTES && usual && (usual.expected as number) < first.time) {
      const wait = Math.round((leaveBy - nowSec) / 60);
      const cost = `Traffic is heavier (+${extra} min): you'll miss the ${c(usual.expected as number)} and make ${trains}.`;
      if (leaveNow) return { leaveNow, plan: `Leave now. ${cost}` };
      // Setting off now means standing at the station until the train.
      if (wait >= 5) return { leaveNow, plan: `${cost} Leave by ${c(leaveBy)}, or wait ${wait} min at the station if you go now.` };
      return { leaveNow, plan: `Leave by ${c(leaveBy)}. ${cost}` };
    }
  }

  if (leaveNow) return { leaveNow, plan: leg ? `Leave now: ${leg}, you'll make ${trains}.` : `Leave now for ${trains}.` };
  return { leaveNow, plan: `Leave by ${c(leaveBy)}${leg ? ` (${leg})` : ""} for ${trains}.` };
}

/** Same content, ignoring when it was worked out. */
export function sameContent(a: ContentState, b: ContentState): boolean {
  return JSON.stringify({ ...a, updated: 0 }) === JSON.stringify({ ...b, updated: 0 });
}

/**
 * A problem with its changing numbers smoothed, so "6 min late" turning into "7 min late"
 * isn't news but crossing into a new band is. Train and kind stay in the key.
 */
export function problemKey(problem: string): string {
  return problem
    .replace(/(\d+) min late/g, (_m, n: string) => `${Math.floor(Number(n) / 5) * 5}+ min late`)
    .replace(/Drive \d+ min \(\+(\d+)\)/, (_m, extra: string) => `Drive slow ${Math.floor(Number(extra) / 5) * 5}+`)
    .replace(/([Nn]ext train) \d{2}:\d{2}/, "$1");
}

/** Problems in `next` that weren't in `previous`: worth an alert, not just a quiet update. */
export function newProblems(previous: ContentState | null, next: ContentState): string[] {
  const seen = new Set((previous?.problems ?? []).map(problemKey));
  return next.problems.filter((p) => !seen.has(problemKey(p)));
}

export function clock(unixSeconds: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(
    new Date(unixSeconds * 1000),
  );
}
