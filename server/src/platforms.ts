// Expected platform: until a station announces a train's platform (big London termini
// hide it until minutes before departure), say which platform the same train has used
// on recent days. Every board the server reads is recorded, so the history builds up
// on the routes people actually use.
import type { Service } from "./types.ts";

export type DayType = "weekday" | "saturday" | "sunday";

/** Identifies "the same train" across days: where, when (UK clock) and where it's going. */
export interface ServiceKey {
  station: string;
  /** "07:32" on the UK clock, scheduled. */
  time: string;
  destination: string;
  dayType: DayType;
  /** YYYY-MM-DD, UK date. */
  date: string;
}

export interface PlatformHistory {
  /** Record what the board says now; later sightings on the same day replace earlier ones. */
  recordPlatform(key: ServiceKey, platform: string): void;
  /** Most recent first, one per day. Same day type only when `dayType` is given. */
  platformsSeen(key: Omit<ServiceKey, "date" | "dayType">, dayType: DayType | null, before: string, limit: number): string[];
}

/** Days of history looked at, and how sure we must be before saying anything. */
const LOOK_BACK = 10;
const MIN_SIGHTINGS = 2;
const MIN_SHARE = 0.6;

export function serviceKey(station: string, scheduled: number, destination: string): ServiceKey {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(new Date(scheduled * 1000))
      .map((p) => [p.type, p.value]),
  );
  const dayType: DayType = parts.weekday === "Sat" ? "saturday" : parts.weekday === "Sun" ? "sunday" : "weekday";
  return {
    station,
    time: `${parts.hour}:${parts.minute}`,
    destination,
    dayType,
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

/** The platform used on most recent days, if it's used often enough to be worth showing. */
export function predict(seen: string[]): string | null {
  if (seen.length < MIN_SIGHTINGS) return null;
  const counts = new Map<string, number>();
  for (const p of seen) counts.set(p, (counts.get(p) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  // Ties go to the most recent: `seen` is newest first and Map keeps first-seen order.
  for (const [p, n] of counts) {
    if (n > bestCount) {
      best = p;
      bestCount = n;
    }
  }
  return bestCount >= MIN_SIGHTINGS && bestCount / seen.length >= MIN_SHARE ? best : null;
}

/**
 * Records the platforms the board shows, and fills in `expectedPlatform` for services
 * that don't have one yet. Today's sighting is left out of the prediction, so an early
 * guess on the board can't confirm itself.
 */
export function applyHistory(history: PlatformHistory, station: string, services: Service[]): void {
  for (const s of services) {
    const key = serviceKey(station, s.scheduled, s.destination);
    if (s.platform && !s.cancelled) history.recordPlatform(key, s.platform);
    if (s.platform) continue;
    const where = { station: key.station, time: key.time, destination: key.destination };
    let seen = history.platformsSeen(where, key.dayType, key.date, LOOK_BACK);
    if (seen.length < MIN_SIGHTINGS) seen = history.platformsSeen(where, null, key.date, LOOK_BACK);
    s.expectedPlatform = predict(seen);
  }
}
