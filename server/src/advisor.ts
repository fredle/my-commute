// A small AI layer for the cases rules can't read well: when a commute has a problem,
// one short, practical sentence on what to do about it ("the Reading to Paddington line
// is blocked, so take the Elizabeth line from Twyford"). It is off unless an API key is
// set, runs only when a problem is new, is cached and capped. A push waits for it at
// most four seconds: if it is slower than that or fails, the push goes without it.
//
// Privacy: the model sees station names, train times and the feeds' own wording. Never
// a user ID, a location, or anything about the person.
import type { Stage } from "./types.ts";

export interface AdviceContext {
  /** "Hayes & Harlington → London Liverpool Street via Reading" */
  route: string;
  stage: Stage;
  /** "07:42" on the user's clock. */
  now: string;
  problems: string[];
  /** The trains you could catch, as the app shows them. */
  trains: string[];
}

const SYSTEM = [
  "You help a UK rail commuter whose journey has a problem.",
  "Reply with ONE short practical sentence, at most 110 characters, saying what they could do about it.",
  "Use only the facts given. Never invent trains, times, platforms or stations that are not in them.",
  "If you cannot add anything useful beyond the problem lines themselves, reply with exactly: NONE",
].join(" ");

const MAX_CALLS_PER_HOUR = 120;
const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 4_000;

export class Advisor {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly cache = new Map<string, { at: number; advice: string | null }>();
  private calls: number[] = [];

  constructor(apiKey: string, model: string, log: (msg: string, extra?: Record<string, unknown>) => void) {
    this.apiKey = apiKey;
    this.model = model;
    this.log = log;
  }

  /** One sentence of advice, or null when there is none, it is capped, or the call fails. */
  async advise(ctx: AdviceContext): Promise<string | null> {
    const key = JSON.stringify([ctx.route, ctx.stage, ctx.problems, ctx.trains]);
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < CACHE_MS) return hit.advice;

    this.calls = this.calls.filter((t) => now - t < 3_600_000);
    if (this.calls.length >= MAX_CALLS_PER_HOUR) return null;
    this.calls.push(now);

    let advice: string | null = null;
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": this.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          // Room for the model to think before it answers; the answer itself is one sentence.
          max_tokens: 1024,
          system: SYSTEM,
          messages: [
            {
              role: "user",
              content: [
                `Journey: ${ctx.route}`,
                `Stage: ${ctx.stage}. Time now: ${ctx.now}.`,
                `Problems:\n${ctx.problems.map((p) => `- ${p}`).join("\n")}`,
                `Trains you could still catch:\n${ctx.trains.length ? ctx.trains.map((t) => `- ${t}`).join("\n") : "- none listed"}`,
              ].join("\n"),
            },
          ],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { content?: { type: string; text?: string }[] };
      advice = tidy(body.content?.find((c) => c.type === "text")?.text ?? "");
    } catch (error) {
      this.log("advice failed", { error: String(error) });
    }
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(key, { at: now, advice });
    return advice;
  }
}

/** Keeps a single plain sentence that fits a Lock Screen, or nothing. */
export function tidy(text: string): string | null {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line || /^none\.?$/i.test(line)) return null;
  return line.length <= 140 ? line : `${line.slice(0, 137).trimEnd()}…`;
}
