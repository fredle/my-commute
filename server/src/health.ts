// What the server knows about its own health, for the uptime check at /healthz/deep.
// One bad push or a blip in a train feed is normal; a run of them, or a push error
// that means our credentials are wrong, is something the owner needs to hear about.

/** APNs reasons that mean our key, topic or environment is wrong, not that one phone is. */
const CREDENTIAL_REASONS = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "BadCertificate",
  "BadCertificateEnvironment",
  "Forbidden",
  "MissingTopic",
  "TopicDisallowed",
  "BadEnvironmentKeyInToken",
]);

const PUSH_RUN = 3;
const FEED_RUN = 5;
const RECENT_MS = 30 * 60_000;
const CREDENTIAL_MS = 6 * 3_600_000;

interface Failure {
  at: number;
  reason: string;
}

export class Health {
  private readonly clock: () => number;
  private pushFailures: Failure[] = [];
  private pushOkAt = 0;
  private credentialFailure: Failure | null = null;
  private readonly notes = new Map<string, string>();
  private readonly feeds = new Map<string, { run: number; last: Failure | null }>();

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  /** A standing problem (a missing key, say) that stays until `text` is null. */
  note(key: string, text: string | null): void {
    if (text === null) this.notes.delete(key);
    else this.notes.set(key, text);
  }

  /** A push to APNs. Pushes to a token Apple says is dead say nothing about us: don't record them. */
  push(ok: boolean, reason = ""): void {
    const at = this.clock();
    if (ok) {
      this.pushOkAt = at;
      this.pushFailures = [];
      this.credentialFailure = null;
      return;
    }
    this.pushFailures = [...this.pushFailures, { at, reason }].slice(-PUSH_RUN);
    if (CREDENTIAL_REASONS.has(reason)) this.credentialFailure = { at, reason };
  }

  /** A fetch from an upstream feed: "trains" or "drive". */
  feed(name: string, ok: boolean, error = ""): void {
    const state = this.feeds.get(name) ?? { run: 0, last: null };
    if (ok) {
      state.run = 0;
      state.last = null;
    } else {
      state.run += 1;
      state.last = { at: this.clock(), reason: error };
    }
    this.feeds.set(name, state);
  }

  /** Empty when all is well. Short, plain lines: they end up in the owner's inbox. */
  problems(): string[] {
    const now = this.clock();
    const out: string[] = [...this.notes.values()];

    const cred = this.credentialFailure;
    if (cred && now - cred.at < CREDENTIAL_MS) {
      out.push(`Apple rejects our push credentials (${cred.reason}); no Live Activity can start or update`);
    }
    const recent = this.pushFailures.filter((f) => now - f.at < RECENT_MS);
    if (!cred && recent.length >= PUSH_RUN) {
      out.push(`The last ${PUSH_RUN} Live Activity pushes failed (${recent[recent.length - 1]!.reason || "no reason given"})`);
    }

    for (const [name, state] of this.feeds) {
      if (state.run >= FEED_RUN && state.last && now - state.last.at < RECENT_MS) {
        out.push(`The ${name} feed has failed ${state.run} times in a row (${state.last.reason.slice(0, 100)})`);
      }
    }
    return out;
  }
}
