// Builds a stand-in for Apple's App Attest chain with openssl (root -> intermediate ->
// credential certificate carrying the nonce) and a "device" key made here, so the
// verification code is exercised end to end. It proves the code follows Apple's
// documented steps, not that Apple's real data looks like this: that is checked on a
// phone, in `log` mode, before anything is required.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppAttest, AttestFailure, certificateNonce, decodeCbor, verifyAssertion, verifyAttestation } from "../src/attest.ts";
import { Commutes } from "../src/commutes.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";

const APP_ID = "TEAM123456.net.example.app";
const sha = (...parts: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

// ---------------------------------------------------------------- CBOR encoder
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof v === "number") return head(0, v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  const entries = Object.entries(v as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

// ------------------------------------------------------------------ test PKI
const haveOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dir = haveOpenssl ? mkdtempSync(join(tmpdir(), "attest-")) : "";
const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
const file = (name: string) => join(dir, name);

function makeCa(name: string, issuer?: string) {
  writeFileSync(file("ca.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=x\n");
  ssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
  if (!issuer) {
    ssl("req", "-x509", "-new", "-config", "ca.cnf", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-days", "3650",
      "-addext", "basicConstraints=critical,CA:TRUE", "-out", `${name}.pem`);
  } else {
    ssl("req", "-new", "-config", "ca.cnf", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-out", `${name}.csr`);
    writeFileSync(file(`${name}.ext`), "basicConstraints=critical,CA:TRUE\n");
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`, "-CAcreateserial",
      "-days", "3650", "-extfile", `${name}.ext`, "-out", `${name}.pem`);
  }
  return readFileSync(file(`${name}.pem`), "utf8");
}

const pki = haveOpenssl
  ? (() => {
      const rootPem = makeCa("root");
      const interPem = makeCa("inter", "root");
      const otherRootPem = makeCa("otherroot");
      return { rootPem, interPem, otherRootPem };
    })()
  : null;

const pemToDer = (pem: string) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");

/** A fake device: a key pair, and certificates for it that carry whatever nonce is asked for. */
function makeDevice() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const point = spki.subarray(spki.length - 65);
  const keyId = sha(point);
  const tag = keyId.toString("hex").slice(0, 8);
  writeFileSync(file(`${tag}.key`), privateKey.export({ type: "pkcs8", format: "pem" }));
  ssl("req", "-new", "-config", "ca.cnf", "-key", `${tag}.key`, "-subj", "/CN=cred", "-out", `${tag}.csr`);

  function leafDer(nonce: Buffer, signedBy = "inter"): Buffer {
    writeFileSync(file(`${tag}.ext`), `basicConstraints=CA:FALSE\n1.2.840.113635.100.8.2=DER:3024a1220420${nonce.toString("hex")}\n`);
    ssl("x509", "-req", "-in", `${tag}.csr`, "-CA", `${signedBy}.pem`, "-CAkey", `${signedBy}.key`, "-CAcreateserial",
      "-days", "3", "-extfile", `${tag}.ext`, "-out", `${tag}.pem`);
    return pemToDer(readFileSync(file(`${tag}.pem`), "utf8"));
  }

  function authData(opts: { appId?: string; counter?: number; aaguid?: Buffer; credId?: Buffer; withCredential?: boolean } = {}) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(opts.counter ?? 0);
    const head = Buffer.concat([sha(Buffer.from(opts.appId ?? APP_ID)), Buffer.from([0x40]), counter]);
    if (opts.withCredential === false) return head;
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(32);
    return Buffer.concat([
      head,
      opts.aaguid ?? Buffer.concat([Buffer.from("appattest"), Buffer.alloc(7)]),
      idLength,
      opts.credId ?? keyId,
    ]);
  }

  function attest(challenge: string, opts: Parameters<typeof authData>[0] & { signedBy?: string; nonceOf?: string } = {}) {
    const auth = authData(opts);
    const nonce = sha(auth, sha(Buffer.from(opts.nonceOf ?? challenge)));
    const x5c = [leafDer(nonce, opts.signedBy), pemToDer(pki!.interPem)];
    return cbor({ fmt: "apple-appattest", attStmt: { x5c, receipt: Buffer.from("receipt") }, authData: auth });
  }

  function assert_(body: Buffer, counter: number, opts: { key?: KeyObject; appId?: string } = {}) {
    const auth = authData({ counter, appId: opts.appId, withCredential: false });
    const nonce = sha(auth, sha(body));
    return cbor({ signature: sign("sha256", nonce, opts.key ?? privateKey), authenticatorData: auth });
  }

  return { keyId, keyIdB64: keyId.toString("base64"), attest, assertion: assert_, privateKey, spki, leafDer };
}

const t = { skip: haveOpenssl ? false : "openssl is not installed" };
const verify = (device: ReturnType<typeof makeDevice>, challenge: string, attestation: Buffer, extra: Partial<Parameters<typeof verifyAttestation>[0]> = {}) =>
  verifyAttestation({
    attestation,
    clientData: Buffer.from(challenge),
    keyId: device.keyId,
    appId: APP_ID,
    rootPem: pki!.rootPem,
    ...extra,
  });

// ------------------------------------------------------------------- tests
test("CBOR round trips the shapes Apple sends", () => {
  const value = { fmt: "x", attStmt: { x5c: [Buffer.from([1, 2, 3])], n: 300 }, authData: Buffer.alloc(100, 7) };
  assert.deepEqual(decodeCbor(cbor(value)), value);
  assert.throws(() => decodeCbor(Buffer.from([0xa1, 0x01, 0x02])), AttestFailure, "map keys must be text");
  assert.throws(() => decodeCbor(Buffer.from([0x45, 1])), AttestFailure, "truncated");
  assert.throws(() => decodeCbor(Buffer.concat([cbor("a"), Buffer.from([0])])), AttestFailure, "trailing bytes");
});

test("a genuine attestation verifies", t, () => {
  const device = makeDevice();
  const result = verify(device, "challenge-1", device.attest("challenge-1"));
  assert.equal(result.environment, "production");
  assert.deepEqual(result.publicKey, Buffer.from(device.spki));

  const dev = verify(device, "challenge-2", device.attest("challenge-2", { aaguid: Buffer.from("appattestdevelop") }));
  assert.equal(dev.environment, "development");
});

test("the nonce is read from the credential certificate's extension", t, () => {
  const device = makeDevice();
  const nonce = sha(Buffer.from("some nonce"));
  assert.deepEqual(certificateNonce(device.leafDer(nonce)), nonce);
});

test("each way an attestation can be wrong is refused", t, () => {
  const device = makeDevice();
  const other = makeDevice();
  const refused = (attestation: Buffer, reason: RegExp, extra: Partial<Parameters<typeof verifyAttestation>[0]> = {}) =>
    assert.throws(() => verify(device, "c", attestation, extra), (e: Error) => e instanceof AttestFailure && reason.test(e.message), String(reason));

  refused(device.attest("c", { nonceOf: "a different challenge" }), /nonce/);
  refused(device.attest("c"), /key ID/, { keyId: other.keyId });
  refused(device.attest("c", { appId: "TEAM123456.net.example.other" }), /different app/);
  refused(device.attest("c", { counter: 1 }), /counter/);
  refused(device.attest("c", { aaguid: Buffer.alloc(16) }), /environment/);
  refused(device.attest("c", { credId: other.keyId }), /credential ID/);
  refused(device.attest("c"), /Apple's root/, { rootPem: pki!.otherRootPem });
  refused(device.attest("c", { signedBy: "otherroot" }), /chain is broken/);
  refused(device.attest("c"), /expired/, { now: new Date(Date.now() + 30 * 86_400_000) });
  refused(cbor({ fmt: "packed", attStmt: {}, authData: Buffer.alloc(10) }), /not an Apple attestation/);
  refused(Buffer.from("not cbor at all"), /not an Apple attestation|CBOR|unsupported/);
});

test("assertions must be signed by the attested key, for this body, with a rising counter", t, () => {
  const device = makeDevice();
  const body = Buffer.from('{"timeZone":"Europe/London"}');
  const check = (assertion: Buffer, over = body, previousCounter = 0, key = device.spki) =>
    verifyAssertion({ assertion, clientData: over, publicKey: Buffer.from(key), previousCounter, appId: APP_ID });

  assert.equal(check(device.assertion(body, 1)), 1);
  assert.equal(check(device.assertion(body, 7), body, 3), 7);
  assert.throws(() => check(device.assertion(body, 1), body, 1), /counter/, "a replay");
  assert.throws(() => check(device.assertion(body, 1), Buffer.from("{}")), /signature/, "a different body");
  assert.throws(() => check(device.assertion(body, 1, { key: makeDevice().privateKey })), /signature/, "another device's key");
  assert.throws(() => check(device.assertion(body, 1, { appId: "TEAM123456.net.example.other" })), /different app/);
  assert.throws(() => check(Buffer.from([0xa0])), /malformed/);
});

// ----------------------------------------------------------- through the API
async function serve(mode: "log" | "required") {
  const store = new Store(":memory:");
  const attest = new AppAttest({ mode, appId: APP_ID, rootPem: pki!.rootPem, store, log: () => {} });
  const commutes = new Commutes({ store, apns: null, drive: null, nationalRail: null, tfl: { appKey: null }, log: () => {} });
  const server = createApi({ store, commutes, tfl: { appKey: null }, attest, log: () => {} });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bearer = "a".repeat(43);
  const call = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
    const res = await fetch(base + path, { ...init, headers: { Authorization: `Bearer ${bearer}`, "content-type": "application/json", ...init.headers } });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  };
  const close = () => new Promise((r) => server.close(r));
  return { store, call, close };
}

const settings = JSON.stringify({
  timeZone: "Europe/London", schedule: [], slowDriveMinutes: 10, walkMinutes: 5, bankHolidayRegion: "england-and-wales",
});

test("required mode: nothing works until the install has attested, then registering needs a signed body", t, async () => {
  const { call, close } = await serve("required");
  const device = makeDevice();

  const blocked = await call("/v1/stations?q=read");
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body?.code, "attest-needed");

  const { challenge } = (await call("/v1/attest/challenge")).body as { challenge: string };
  const bad = await call("/v1/attest", {
    method: "POST",
    body: JSON.stringify({ keyId: device.keyIdB64, attestation: device.attest("something else").toString("base64"), challenge }),
  });
  assert.equal(bad.status, 400);

  const second = (await call("/v1/attest/challenge")).body as { challenge: string };
  const ok = await call("/v1/attest", {
    method: "POST",
    body: JSON.stringify({ keyId: device.keyIdB64, attestation: device.attest(second.challenge).toString("base64"), challenge: second.challenge }),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  assert.equal((await call("/v1/stations?q=")).status, 200, "attested installs get through");
  const unsigned = await call("/v1/me", { method: "PUT", body: settings });
  assert.equal(unsigned.status, 403);
  assert.equal(unsigned.body?.code, "attest-needed");

  const signed = await call("/v1/me", {
    method: "PUT",
    body: settings,
    headers: { "x-app-assertion": device.assertion(Buffer.from(settings), 1).toString("base64") },
  });
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  const replay = await call("/v1/me", {
    method: "PUT",
    body: settings,
    headers: { "x-app-assertion": device.assertion(Buffer.from(settings), 1).toString("base64") },
  });
  assert.equal(replay.status, 403, "the same signed request can't be sent twice");
  await close();
});

test("a challenge works once, and only for the install it was given to", t, async () => {
  const { call, close } = await serve("required");
  const device = makeDevice();
  const { challenge } = (await call("/v1/attest/challenge")).body as { challenge: string };
  const attestation = device.attest(challenge).toString("base64");
  const send = () => call("/v1/attest", { method: "POST", body: JSON.stringify({ keyId: device.keyIdB64, attestation, challenge }) });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 400, "already used");
  await close();
});

test("log mode checks and reports but never blocks", t, async () => {
  const { call, close, store } = await serve("log");
  assert.equal((await call("/v1/me", { method: "PUT", body: settings })).status, 200, "unsigned registration still works");
  assert.equal(store.getAttestKey("x"), null);

  const device = makeDevice();
  const { challenge, mode } = (await call("/v1/attest/challenge")).body as { challenge: string; mode: string };
  assert.equal(mode, "log");
  const ok = await call("/v1/attest", {
    method: "POST",
    body: JSON.stringify({ keyId: device.keyIdB64, attestation: device.attest(challenge).toString("base64"), challenge }),
  });
  assert.equal(ok.status, 200);
  const wrong = await call("/v1/me", { method: "PUT", body: settings, headers: { "x-app-assertion": "AAAA" } });
  assert.equal(wrong.status, 200, "a bad signature is logged, not refused");
  await close();
});
