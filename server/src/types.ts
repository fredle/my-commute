// Shapes shared with the iOS app. Keep in step with ios/Shared/CommuteAttributes.swift
// and ios/MyCommute/CommuteConfig.swift.

export type Direction = "toWork" | "toHome";
export type Network = "nr" | "tfl";
/** How you get between home and your station. */
export type Travel = "drive" | "walk" | "cycle";

/** National Rail stations are keyed by CRS code ("HAY"), TfL ones by NaPTAN id ("940GZZLUOXC"). */
export interface Station {
  id: string;
  name: string;
  lat: number;
  lon: number;
  network: Network;
}

export interface Coordinate {
  lat: number;
  lon: number;
}

/** One alert window: on `day` (1 = Monday … 7 = Sunday) at `start` ("HH:mm", user's time zone). */
export interface ScheduleEntry {
  day: number;
  direction: Direction;
  start: string;
}

export type BankHolidayRegion = "england-and-wales" | "scotland" | "northern-ireland";

export interface UserConfig {
  timeZone: string;
  /** Rounded on the device to about 100 m; used only for drive-time estimates. */
  home: Coordinate | null;
  /** The station you drive to in the morning, and the one you travel to. */
  homeStation: Station | null;
  workStation: Station | null;
  /**
   * Where the journey changes trains, when it does (National Rail only). Older saved
   * configs don't have it, so read it as `?? null`.
   */
  changeStation?: Station | null;
  /** Minutes needed to get from one train to the next at `changeStation`; read as `?? 5`. */
  changeMinutes?: number;
  schedule: ScheduleEntry[];
  /** A drive this many minutes slower than it is with no traffic counts as a problem. */
  slowDriveMinutes: number;
  /** How you get to the station near home and back; read as `?? "drive"`. */
  travel?: Travel;
  /** Walk from work to its station, so evening trains you can't reach aren't shown. */
  walkMinutes: number;
  skipBankHolidays: boolean;
  bankHolidayRegion: BankHolidayRegion;
  /** ISO date (YYYY-MM-DD); no scheduled commutes up to and including this day. */
  pausedUntil: string | null;
  /** Live Activity push-to-start token, hex. */
  pushToStartToken: string | null;
  apnsEnvironment: "production" | "sandbox";
}

export type Stage = "beforeLeaving" | "driving" | "atStation" | "onTrain" | "arrived";

/** The train you'd change onto at the change station. */
export interface Onward {
  time: number;
  late: number | null;
  platform: string | null;
  expectedPlatform: string | null;
  destination: string;
}

export interface Departure {
  /** Unix seconds, expected (not scheduled) departure. */
  time: number;
  /** Unix seconds, expected arrival at the change station, when the journey has one. */
  arrive: number | null;
  /** The first train from the change station you can still catch after this one. */
  onward: Onward | null;
  /** Minutes late against the timetable, when known. */
  late: number | null;
  platform: string | null;
  /** When `platform` isn't announced yet: the one this train has usually used. */
  expectedPlatform: string | null;
  destination: string;
}

/** Mirrors CommuteAttributes.ContentState. Times are Unix seconds. */
export interface ContentState {
  problems: string[];
  departures: Departure[];
  /** Minutes for the leg between home and the station, by whichever way `travel` says. */
  driveMinutes: number | null;
  travel: Travel;
  stage: Stage;
  /** Unix seconds you reach the change station (on the train you're on, or the first you could catch). */
  changeAt: number | null;
  updated: number;
}

/** Mirrors CommuteAttributes (the fixed part of a Live Activity). */
export interface ActivityAttributes {
  commuteId: string;
  direction: Direction;
  fromName: string;
  toName: string;
  /** Where you change trains, if you do. */
  viaName: string | null;
}

export interface LineStatus {
  good: boolean;
  /** Short, Lock Screen sized, e.g. "Severe delays: signal failure at Reading". */
  text: string;
}

/** One train from the origin that reaches the destination, as the feed reports it. */
export interface Service {
  /** Unix seconds. TfL gives no timetable, so this equals `expected` there. */
  scheduled: number;
  /** Unix seconds; null when cancelled or "Delayed" with no estimate. */
  expected: number | null;
  cancelled: boolean;
  platform: string | null;
  /** Unix seconds, expected arrival at the destination the board was filtered to, when the feed says. */
  arrival?: number | null;
  /** Filled in from history (platforms.ts) when `platform` is null. */
  expectedPlatform?: string | null;
  destination: string;
  /** Why it is cancelled or late, shortened, when the feed says. */
  reason: string | null;
}

export interface TrainSnapshot {
  status: LineStatus;
  /** Soonest first. */
  services: Service[];
}

export interface DriveEstimate {
  minutes: number;
  /** Minutes the same drive takes with no traffic. */
  usualMinutes: number;
}
