// The JSON API the app talks to. Each install identifies itself with a random secret
// it generated (kept in its Keychain); the server stores only that secret's hash, so
// there are no accounts, emails or passwords.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AnalyseFailure, type Analyst } from "./analyse.ts";
import type { Analytics } from "./analytics.ts";
import { AttestFailure, type AppAttest } from "./attest.ts";
import type { Commutes } from "./commutes.ts";
import type { Store } from "./db.ts";
import type { Health } from "./health.ts";
import type { TflConfig } from "./rail/tfl.ts";
import { nearestNationalRail, search } from "./stations.ts";
import * as validate from "./validate.ts";

export interface ApiDeps {
  store: Store;
  commutes: Commutes;
  tfl: TflConfig;
  health?: Health;
  attest?: AppAttest;
  analyst?: Analyst;
  /** Usage metrics, served at GET /internal/analytics. */
  analytics?: Analytics;
  /** ANALYTICS_TOKEN: bearer token for that route (404 when unset). */
  analyticsToken?: string;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

class HttpFailure extends Error {
  readonly status: number;
  /** Lets the app tell "attest again" from other refusals. */
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_BODY = 32 * 1024;
/** The setup summary is bigger than anything else the app sends. */
const MAX_ANALYSE_BODY = 64 * 1024;

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpFailure(413, "Body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8") || "null");
  } catch {
    throw new HttpFailure(400, "Body is not JSON");
  }
}

async function readJson(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  return parseJson(await readBody(req, max));
}

/** What App Attest refusing a request looks like to the app: 403, and "attest again" when that helps. */
function attestRefusal(error: unknown, analytics?: Analytics): never {
  if (error instanceof AttestFailure) analytics?.count("attest_failures");
  if (error instanceof AttestFailure) throw new HttpFailure(403, error.message, error.retry ? "attest-needed" : "attest-refused");
  throw error;
}

function userId(req: IncomingMessage): string {
  const m = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization ?? "");
  if (!m?.[1]) throw new HttpFailure(401, "Missing or malformed bearer token");
  return createHash("sha256").update(m[1]).digest("hex");
}

/** A small per-client budget so one broken or hostile client can't run up the upstream APIs. */
function limiter(perMinute: number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string) => {
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    if (b.tokens < 1) throw new HttpFailure(429, "Too many requests");
    b.tokens -= 1;
    buckets.set(key, b);
    if (buckets.size > 50_000) buckets.clear();
  };
}

export function createApi(deps: ApiDeps) {
  const { store, commutes } = deps;
  const limit = limiter(60);
  const ipLimit = limiter(300);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    // Alive, for Docker and deploys.
    if (path === "/healthz") return { ok: true };
    // Working, for the uptime check: 503 with the reasons when something upstream or in
    // our credentials is broken, so the check fails and the owner is told.
    if (path === "/healthz/deep") {
      const problems = deps.health?.problems() ?? [];
      if (problems.length > 0) res.statusCode = 503;
      return { ok: problems.length === 0, problems };
    }

    // Behind Cloudflare every request carries the caller's address. Tokens are free to make, so a
    // per-token budget alone doesn't stop one machine minting thousands of them.
    const ip = req.headers["cf-connecting-ip"];
    if (typeof ip === "string") ipLimit(ip);
    const user = userId(req);
    limit(user);
    deps.analytics?.active("devices_active", user);

    // App Attest: get a challenge, then send Apple's attestation of a key made for it.
    if (path === "/v1/attest/challenge" && method === "GET") {
      if (!deps.attest || deps.attest.mode === "off") throw new HttpFailure(404, "App Attest is off");
      return { challenge: deps.attest.challenge(user), mode: deps.attest.mode };
    }
    if (path === "/v1/attest" && method === "POST") {
      if (!deps.attest || deps.attest.mode === "off") throw new HttpFailure(404, "App Attest is off");
      const body = (await readJson(req)) as { keyId?: unknown; attestation?: unknown; challenge?: unknown } | null;
      if (typeof body?.keyId !== "string" || typeof body.attestation !== "string" || typeof body.challenge !== "string") {
        throw new HttpFailure(400, "keyId, attestation and challenge are needed");
      }
      try {
        deps.attest.attest(user, body.keyId, body.attestation, body.challenge);
        deps.analytics?.count("attest_ok");
      } catch (error) {
        if (!(error instanceof AttestFailure)) throw error;
        deps.analytics?.count("attest_failures");
        deps.log("attestation failed", { mode: deps.attest.mode, reason: error.message });
        // Never blocks in log mode; the app carries on and the log shows what went wrong.
        throw new HttpFailure(400, error.message, error.retry ? "attest-retry" : "attest-failed");
      }
      return { ok: true };
    }
    try {
      deps.attest?.requireAttested(user);
    } catch (error) {
      attestRefusal(error, deps.analytics);
    }

    if (path === "/v1/stations" && method === "GET") {
      const near = /^(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)$/.exec(url.searchParams.get("near") ?? "");
      if (near) return { stations: nearestNationalRail(Number(near[1]), Number(near[2])) };
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 60);
      return { stations: q.length < 2 ? [] : await search(deps.tfl, q) };
    }

    if (path === "/v1/me") {
      if (method === "GET") return store.getUser(user) ?? new HttpFailure(404, "Not set up");
      if (method === "PUT") {
        const body = await readBody(req);
        try {
          deps.attest?.checkRegistration(user, body, req.headers["x-app-assertion"]?.toString());
        } catch (error) {
          attestRefusal(error, deps.analytics);
        }
        const config = validate.userConfig(parseJson(body));
        const isNew = !store.getUser(user);
        store.putUser(user, config);
        if (isNew) deps.analytics?.count("devices_new");
        return { ok: true };
      }
      if (method === "DELETE") {
        for (const c of store.runningCommutesFor(user)) await commutes.end(c);
        store.deleteUser(user);
        res.statusCode = 204;
        return null;
      }
    }

    // The phone crossed the work geofence: the return commute starts only while it's there. It can
    // arrive before the settings do (they are sent a second later), so it needs no settings row.
    if (path === "/v1/presence" && method === "PUT") {
      const body = (await readJson(req)) as { atWork?: unknown } | null;
      if (typeof body?.atWork !== "boolean") throw new HttpFailure(400, "atWork must be true or false");
      store.setPresence(user, body.atWork, Date.now());
      return { ok: true };
    }

    // AI setup analysis. Nothing about the request or the answer is stored or logged.
    if (path === "/v1/setup/status" && method === "GET") return { enabled: deps.analyst !== undefined };
    if (path === "/v1/setup/analyse" && method === "POST") {
      if (!deps.analyst) throw new HttpFailure(503, "AI analysis is switched off");
      const body = (await readJson(req, MAX_ANALYSE_BODY)) as { summary?: unknown } | null;
      deps.analytics?.count("analyses");
      try {
        return { proposal: await deps.analyst.analyse(user, body?.summary) };
      } catch (error) {
        if (error instanceof AnalyseFailure) throw new HttpFailure(error.status, error.message);
        throw error;
      }
    }

    const config = store.getUser(user);
    if (!config) throw new HttpFailure(409, "Send your settings (PUT /v1/me) first");

    if (path === "/v1/status" && method === "GET") {
      const direction = validate.direction(url.searchParams.get("direction"));
      return await commutes.compute(config, direction, "beforeLeaving");
    }

    if (path === "/v1/commutes" && method === "POST") {
      const body = (await readJson(req)) as { direction?: unknown } | null;
      const started = await commutes.startManual(user, config, validate.direction(body?.direction));
      if (!started) throw new HttpFailure(409, "Choose your stations first");
      return started;
    }

    const m = /^\/v1\/commutes\/([0-9a-f-]{36})(\/token|\/events)?$/.exec(path);
    if (m?.[1]) {
      const commute = store.getCommute(m[1]);
      if (!commute || commute.userId !== user) throw new HttpFailure(404, "No such commute");
      if (m[2] === "/token" && method === "PUT") {
        commutes.setActivityToken(commute, validate.activityToken(await readJson(req)));
        return { ok: true };
      }
      if (m[2] === "/events" && method === "POST") {
        if (commute.ended) return { stage: commute.stage, ended: true };
        const stage = await commutes.regionEvent(commute, config, validate.regionEvent(await readJson(req)));
        return { stage, ended: stage === "arrived" };
      }
      if (!m[2] && method === "DELETE") {
        if (!commute.ended) await commutes.end(commute);
        res.statusCode = 204;
        return null;
      }
    }

    throw new HttpFailure(404, "Not found");
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    if (deps.analytics?.serve(req, res, deps.analyticsToken)) return;
    route(req, res)
      .then((result) => {
        if (result instanceof HttpFailure) throw result;
        if (res.statusCode === 204) return res.end();
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(result));
      })
      .catch((error: unknown) => {
        const status = error instanceof HttpFailure ? error.status : error instanceof validate.Invalid ? 400 : 500;
        if (status === 500) deps.log("request failed", { path: req.url, error: String(error) });
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        const code = error instanceof HttpFailure ? error.code : null;
        res.end(JSON.stringify({ error: status === 500 ? "Server error" : (error as Error).message, ...(code ? { code } : {}) }));
      });
  };
  // Every request feeds the HTTP health numbers (not the analytics route itself).
  return createServer(deps.analytics ? deps.analytics.wrap(handler) : handler);
}
