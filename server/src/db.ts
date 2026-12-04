// SQLite storage (Node's built-in driver): what each user set up, the commutes that
// are running or have run, and the platforms trains have used (no user data in that one).
import { DatabaseSync } from "node:sqlite";
import type { DayType, PlatformHistory, ServiceKey } from "./platforms.ts";
import type { ContentState, Direction, Stage, UserConfig } from "./types.ts";

export interface CommuteRow {
  id: string;
  userId: string;
  direction: Direction;
  /** Local date for scheduled commutes, so each one starts at most once a day; null for manual ones. */
  dayKey: string | null;
  started: number;
  ends: number;
  stage: Stage;
  activityToken: string | null;
  lastState: ContentState | null;
  lastPush: number;
  ended: number | null;
}

interface RawCommute {
  id: string;
  user_id: string;
  direction: string;
  day_key: string | null;
  started: number;
  ends: number;
  stage: string;
  activity_token: string | null;
  last_state: string | null;
  last_push: number;
  ended: number | null;
}

function toCommute(r: RawCommute): CommuteRow {
  return {
    id: r.id,
    userId: r.user_id,
    direction: r.direction as Direction,
    dayKey: r.day_key,
    started: r.started,
    ends: r.ends,
    stage: r.stage as Stage,
    activityToken: r.activity_token,
    lastState: r.last_state ? (JSON.parse(r.last_state) as ContentState) : null,
    lastPush: r.last_push,
    ended: r.ended,
  };
}

export class Store implements PlatformHistory {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commutes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        direction TEXT NOT NULL,
        day_key TEXT,
        started INTEGER NOT NULL,
        ends INTEGER NOT NULL,
        stage TEXT NOT NULL,
        activity_token TEXT,
        last_state TEXT,
        last_push INTEGER NOT NULL DEFAULT 0,
        ended INTEGER,
        UNIQUE (user_id, direction, day_key)
      );
      CREATE INDEX IF NOT EXISTS commutes_running ON commutes (ended);
      CREATE TABLE IF NOT EXISTS presence (
        user_id TEXT PRIMARY KEY,
        at_work INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        left_work INTEGER
      );
      CREATE TABLE IF NOT EXISTS attest_keys (
        user_id TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS platforms_seen (
        station TEXT NOT NULL,
        time TEXT NOT NULL,
        destination TEXT NOT NULL,
        day_type TEXT NOT NULL,
        date TEXT NOT NULL,
        platform TEXT NOT NULL,
        PRIMARY KEY (station, time, destination, date)
      );
    `);
    // A database made before `left_work` existed: add it. Fails harmlessly when it's already there.
    try {
      this.db.exec("ALTER TABLE presence ADD COLUMN left_work INTEGER");
    } catch {
      /* already present */
    }
  }

  getUser(id: string): UserConfig | null {
    const row = this.db.prepare("SELECT config FROM users WHERE id = ?").get(id) as { config: string } | undefined;
    return row ? (JSON.parse(row.config) as UserConfig) : null;
  }

  putUser(id: string, config: UserConfig): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO users (id, config, created, updated) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET config = excluded.config, updated = excluded.updated`,
      )
      .run(id, JSON.stringify(config), now, now);
  }

  deleteUser(id: string): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM attest_keys WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM presence WHERE user_id = ?").run(id);
  }

  /** Whether the phone says it is at work, and when it last said so. */
  setPresence(userId: string, atWork: boolean, now: number): void {
    this.db
      .prepare(
        `INSERT INTO presence (user_id, at_work, updated, left_work) VALUES (?, ?, ?, NULL)
         ON CONFLICT (user_id) DO UPDATE SET
           left_work = CASE
             WHEN excluded.at_work = 0 AND presence.at_work = 1 THEN excluded.updated
             WHEN excluded.at_work = 1 THEN NULL
             ELSE presence.left_work END,
           at_work = excluded.at_work,
           updated = excluded.updated`,
      )
      .run(userId, atWork ? 1 : 0, now);
  }

  /** `leftWork` is when it last went from at work to not at work, if it did. */
  getPresence(userId: string): { atWork: boolean; updated: number; leftWork: number | null } | null {
    const row = this.db.prepare("SELECT at_work, updated, left_work FROM presence WHERE user_id = ?").get(userId) as
      | { at_work: number; updated: number; left_work: number | null }
      | undefined;
    return row ? { atWork: row.at_work === 1, updated: row.updated, leftWork: row.left_work } : null;
  }

  deleteCommute(id: string): void {
    this.db.prepare("DELETE FROM commutes WHERE id = ?").run(id);
  }

  /** The App Attest key an install proved it holds. A new attestation replaces the old key. */
  putAttestKey(userId: string, keyId: string, publicKey: Buffer, now: number): void {
    this.db
      .prepare(
        `INSERT INTO attest_keys (user_id, key_id, public_key, counter, created) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT (user_id) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key, counter = 0, created = excluded.created`,
      )
      .run(userId, keyId, publicKey, now);
  }

  getAttestKey(userId: string): { keyId: string; publicKey: Buffer; counter: number } | null {
    const row = this.db.prepare("SELECT key_id, public_key, counter FROM attest_keys WHERE user_id = ?").get(userId) as
      | { key_id: string; public_key: Uint8Array; counter: number }
      | undefined;
    return row ? { keyId: row.key_id, publicKey: Buffer.from(row.public_key), counter: row.counter } : null;
  }

  setAttestCounter(userId: string, counter: number): void {
    this.db.prepare("UPDATE attest_keys SET counter = ? WHERE user_id = ?").run(counter, userId);
  }

  /** Users with a schedule and a way to start Live Activities. */
  schedulableUsers(): { id: string; config: UserConfig }[] {
    const rows = this.db.prepare("SELECT id, config FROM users").all() as { id: string; config: string }[];
    return rows
      .map((r) => ({ id: r.id, config: JSON.parse(r.config) as UserConfig }))
      .filter((u) => u.config.pushToStartToken && u.config.schedule.length > 0);
  }

  /**
   * Records a new commute. For a scheduled one, returns false if that day's commute in
   * that direction already exists.
   */
  insertCommute(c: CommuteRow): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO commutes (id, user_id, direction, day_key, started, ends, stage, activity_token, last_state, last_push, ended)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.id,
        c.userId,
        c.direction,
        c.dayKey,
        c.started,
        c.ends,
        c.stage,
        c.activityToken,
        c.lastState ? JSON.stringify(c.lastState) : null,
        c.lastPush,
        c.ended,
      );
    return result.changes > 0;
  }

  getCommute(id: string): CommuteRow | null {
    const row = this.db.prepare("SELECT * FROM commutes WHERE id = ?").get(id) as RawCommute | undefined;
    return row ? toCommute(row) : null;
  }

  countUsers(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);
  }

  runningCommutes(): CommuteRow[] {
    return (this.db.prepare("SELECT * FROM commutes WHERE ended IS NULL").all() as unknown as RawCommute[]).map(toCommute);
  }

  runningCommutesFor(userId: string): CommuteRow[] {
    return (
      this.db.prepare("SELECT * FROM commutes WHERE ended IS NULL AND user_id = ?").all(userId) as unknown as RawCommute[]
    ).map(toCommute);
  }

  updateCommute(id: string, fields: Partial<Pick<CommuteRow, "stage" | "activityToken" | "lastState" | "lastPush" | "ended">>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const column: Record<string, string> = {
      stage: "stage",
      activityToken: "activity_token",
      lastState: "last_state",
      lastPush: "last_push",
      ended: "ended",
    };
    for (const [key, value] of Object.entries(fields)) {
      sets.push(`${column[key]} = ?`);
      values.push(key === "lastState" && value ? JSON.stringify(value) : (value as string | number | null));
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE commutes SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  recordPlatform(key: ServiceKey, platform: string): void {
    this.db
      .prepare(
        `INSERT INTO platforms_seen (station, time, destination, day_type, date, platform) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (station, time, destination, date) DO UPDATE SET platform = excluded.platform`,
      )
      .run(key.station, key.time, key.destination, key.dayType, key.date, platform);
  }

  platformsSeen(
    key: Omit<ServiceKey, "date" | "dayType">,
    dayType: DayType | null,
    before: string,
    limit: number,
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT platform FROM platforms_seen
         WHERE station = ? AND time = ? AND destination = ? AND date < ? AND (? IS NULL OR day_type = ?)
         ORDER BY date DESC LIMIT ?`,
      )
      .all(key.station, key.time, key.destination, before, dayType, dayType, limit) as { platform: string }[];
    return rows.map((r) => r.platform);
  }

  /** Finished commutes are kept a week for troubleshooting, then dropped; platforms 90 days. */
  prune(now: number): void {
    this.db.prepare("DELETE FROM commutes WHERE ended IS NOT NULL AND ended < ?").run(now - 7 * 86_400_000);
    const cutoff = new Date(now - 90 * 86_400_000).toISOString().slice(0, 10);
    this.db.prepare("DELETE FROM platforms_seen WHERE date < ?").run(cutoff);
  }

  close(): void {
    this.db.close();
  }
}
