// Apple App Attest: proves a request comes from a genuine copy of this app on a real
// Apple device, so scripts can't register thousands of fake installs and run up the
// train, traffic and push bills. No dependencies: a small CBOR reader, DER walking for
// the one certificate extension we need, and node:crypto for the rest.
//
// How it works (https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server):
//  1. The app makes a key in the Secure Enclave and asks us for a one-time challenge.
//  2. It has Apple attest that key, binding the challenge in. We check Apple's
//     signature chain, that the attestation is for our app and this key, and keep the
//     public key.
//  3. To register (PUT /v1/me) the app signs the request body with that key, a
//     "assertion". We check the signature and that its counter only goes up.
import { createHash, createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import type { Store } from "./db.ts";

/** off: nothing checked. log: checked and reported, never blocks. required: no valid attestation, no service. */
export type AttestMode = "off" | "log" | "required";

export class AttestFailure extends Error {
  /** The app can recover by attesting again. */
  readonly retry: boolean;
  constructor(message: string, retry = false) {
    super(message);
    this.retry = retry;
  }
}

const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

// ------------------------------------------------------------------ CBOR

/** Enough CBOR for attestation and assertion objects: ints, byte and text strings, arrays, maps. */
export function decodeCbor(buf: Buffer): unknown {
  let pos = 0;
  const need = (n: number) => {
    if (pos + n > buf.length) throw new AttestFailure("truncated CBOR");
  };
  function read(depth: number): unknown {
    if (depth > 8) throw new AttestFailure("CBOR nested too deeply");
    need(1);
    const initial = buf[pos++]!;
    const major = initial >> 5;
    const info = initial & 31;
    let len: number;
    if (info < 24) len = info;
    else if (info === 24) (need(1), (len = buf[pos++]!));
    else if (info === 25) (need(2), (len = buf.readUInt16BE(pos)), (pos += 2));
    else if (info === 26) (need(4), (len = buf.readUInt32BE(pos)), (pos += 4));
    else throw new AttestFailure("unsupported CBOR length");
    switch (major) {
      case 0:
        return len;
      case 1:
        return -1 - len;
      case 2:
      case 3: {
        need(len);
        const bytes = buf.subarray(pos, pos + len);
        pos += len;
        return major === 2 ? Buffer.from(bytes) : bytes.toString("utf8");
      }
      case 4: {
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) out.push(read(depth + 1));
        return out;
      }
      case 5: {
        const out: Record<string, unknown> = {};
        for (let i = 0; i < len; i++) {
          const key = read(depth + 1);
          if (typeof key !== "string") throw new AttestFailure("CBOR map key is not text");
          out[key] = read(depth + 1);
        }
        return out;
      }
      case 7:
        if (len === 20) return false;
        if (len === 21) return true;
        if (len === 22) return null;
        throw new AttestFailure("unsupported CBOR simple value");
      default:
        throw new AttestFailure("unsupported CBOR type");
    }
  }
  const value = read(0);
  if (pos !== buf.length) throw new AttestFailure("trailing bytes after CBOR");
  return value;
}

// ------------------------------------------------------------------- DER

interface Tlv {
  tag: number;
  /** Start of the content. */
  start: number;
  end: number;
}

function tlv(buf: Buffer, pos: number): Tlv {
  if (pos + 2 > buf.length) throw new AttestFailure("truncated DER");
  const tag = buf[pos]!;
  let len = buf[pos + 1]!;
  let start = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3 || start + n > buf.length) throw new AttestFailure("bad DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[start + i]!;
    start += n;
  }
  if (start + len > buf.length) throw new AttestFailure("DER length past the end");
  return { tag, start, end: start + len };
}

/** 1.2.840.113635.100.8.2, where Apple puts the nonce in the attestation certificate. */
const NONCE_OID = Buffer.from("2a864886f763640802", "hex");

/** The 32-byte nonce from the credential certificate's extension. */
export function certificateNonce(der: Buffer): Buffer {
  const cert = tlv(der, 0);
  const tbs = tlv(der, cert.start);
  for (let p = tbs.start; p < tbs.end; ) {
    const field = tlv(der, p);
    p = field.end;
    if (field.tag !== 0xa3) continue; // [3] extensions
    const extensions = tlv(der, field.start);
    for (let e = extensions.start; e < extensions.end; ) {
      const ext = tlv(der, e);
      e = ext.end;
      const oid = tlv(der, ext.start);
      if (oid.tag !== 0x06 || !der.subarray(oid.start, oid.end).equals(NONCE_OID)) continue;
      let v = tlv(der, oid.end);
      if (v.tag === 0x01) v = tlv(der, v.end); // optional "critical" flag
      const value = der.subarray(v.start, v.end);
      const seq = tlv(value, 0); // SEQUENCE { [1] { OCTET STRING } }
      const wrapper = tlv(value, seq.start);
      const octets = tlv(value, wrapper.start);
      if (octets.tag !== 0x04 || octets.end - octets.start !== 32) throw new AttestFailure("nonce extension has the wrong shape");
      return Buffer.from(value.subarray(octets.start, octets.end));
    }
  }
  throw new AttestFailure("certificate has no nonce extension");
}

// ------------------------------------------------------------ verification

export interface AttestedKey {
  /** SPKI DER of the key the Secure Enclave made. */
  publicKey: Buffer;
  environment: "production" | "development";
}

const AAGUID_PRODUCTION = Buffer.concat([Buffer.from("appattest"), Buffer.alloc(7)]);
const AAGUID_DEVELOPMENT = Buffer.from("appattestdevelop");

function validNow(cert: X509Certificate, now: Date): boolean {
  return new Date(cert.validFrom) <= now && now <= new Date(cert.validTo);
}

/** Checks an attestation object as Apple's documentation lays out the steps. Throws AttestFailure. */
export function verifyAttestation(opts: {
  attestation: Buffer;
  /** What the app hashed with the challenge: we use the challenge string's UTF-8 bytes. */
  clientData: Buffer;
  keyId: Buffer;
  appId: string;
  rootPem: string;
  now?: Date;
}): AttestedKey {
  const now = opts.now ?? new Date();
  const obj = decodeCbor(opts.attestation) as { fmt?: unknown; attStmt?: { x5c?: unknown[] }; authData?: unknown };
  if (obj.fmt !== "apple-appattest") throw new AttestFailure("not an Apple attestation");
  const x5c = obj.attStmt?.x5c;
  const authData = obj.authData;
  if (!Array.isArray(x5c) || x5c.length < 2 || !x5c.every(Buffer.isBuffer) || !Buffer.isBuffer(authData)) {
    throw new AttestFailure("attestation is missing its certificates or authData");
  }

  // 1. The chain: credential certificate <- intermediate <- Apple's App Attestation root.
  let leaf: X509Certificate, intermediate: X509Certificate, root: X509Certificate;
  try {
    leaf = new X509Certificate(x5c[0] as Buffer);
    intermediate = new X509Certificate(x5c[1] as Buffer);
    root = new X509Certificate(opts.rootPem);
  } catch {
    throw new AttestFailure("certificate could not be read");
  }
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) throw new AttestFailure("certificate chain is broken");
  if (!intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) throw new AttestFailure("chain does not end at Apple's root");
  if (![leaf, intermediate, root].every((c) => validNow(c, now))) throw new AttestFailure("a certificate is expired");

  // 2-4. The nonce binds this attestation to our challenge.
  const nonce = sha256(authData, sha256(opts.clientData));
  if (!certificateNonce(x5c[0] as Buffer).equals(nonce)) throw new AttestFailure("nonce does not match the challenge");

  // 5. The key ID is the hash of the certificate's public key point.
  const spki = leaf.publicKey.export({ type: "spki", format: "der" });
  const point = spki.subarray(spki.length - 65);
  if (point[0] !== 0x04 || !sha256(point).equals(opts.keyId)) throw new AttestFailure("key ID does not match the certificate");

  // 6-9. authData: our app, a fresh key, and Apple's environment marker.
  if (authData.length < 55) throw new AttestFailure("authData is too short");
  if (!authData.subarray(0, 32).equals(sha256(Buffer.from(opts.appId)))) throw new AttestFailure("attestation is for a different app");
  if (authData.readUInt32BE(33) !== 0) throw new AttestFailure("counter is not zero");
  const aaguid = authData.subarray(37, 53);
  const environment = aaguid.equals(AAGUID_PRODUCTION) ? "production" : aaguid.equals(AAGUID_DEVELOPMENT) ? "development" : null;
  if (!environment) throw new AttestFailure("unknown App Attest environment");
  const idLength = authData.readUInt16BE(53);
  if (idLength !== 32 || !authData.subarray(55, 55 + idLength).equals(opts.keyId)) throw new AttestFailure("credential ID does not match the key ID");

  return { publicKey: Buffer.from(spki), environment };
}

/** Checks an assertion over `clientData` (the request body). Returns the new counter. */
export function verifyAssertion(opts: {
  assertion: Buffer;
  clientData: Buffer;
  publicKey: Buffer;
  previousCounter: number;
  appId: string;
}): number {
  const obj = decodeCbor(opts.assertion) as { signature?: unknown; authenticatorData?: unknown };
  const { signature, authenticatorData: authData } = obj;
  if (!Buffer.isBuffer(signature) || !Buffer.isBuffer(authData) || authData.length < 37) {
    throw new AttestFailure("malformed assertion", true);
  }
  if (!authData.subarray(0, 32).equals(sha256(Buffer.from(opts.appId)))) throw new AttestFailure("assertion is for a different app", true);
  const counter = authData.readUInt32BE(33);
  if (counter <= opts.previousCounter) throw new AttestFailure("assertion counter did not increase", true);
  const nonce = sha256(authData, sha256(opts.clientData));
  const key = createPublicKey({ key: opts.publicKey, format: "der", type: "spki" });
  if (!verify("sha256", nonce, key, signature)) throw new AttestFailure("assertion signature is wrong", true);
  return counter;
}

// --------------------------------------------------------------- the service

const CHALLENGE_TTL_MS = 5 * 60_000;

export interface AppAttestOptions {
  mode: AttestMode;
  /** "TEAMID.bundle.id" */
  appId: string;
  rootPem: string;
  store: Store;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  clock?: () => Date;
}

export class AppAttest {
  readonly mode: AttestMode;
  private readonly opts: AppAttestOptions;
  private readonly challenges = new Map<string, { user: string; expires: number }>();
  private readonly byUser = new Map<string, string>();

  constructor(opts: AppAttestOptions) {
    this.mode = opts.mode;
    this.opts = opts;
  }

  private now(): Date {
    return this.opts.clock?.() ?? new Date();
  }

  /** A one-time challenge for `user` to attest against. */
  challenge(user: string): string {
    const now = this.now().getTime();
    for (const [c, v] of this.challenges) {
      if (v.expires < now) {
        this.challenges.delete(c);
        if (this.byUser.get(v.user) === c) this.byUser.delete(v.user);
      }
    }
    // One live challenge per install, so minting tokens and asking for challenges can't push real
    // installs' challenges out.
    const old = this.byUser.get(user);
    if (old) this.challenges.delete(old);
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challenge, { user, expires: now + CHALLENGE_TTL_MS });
    this.byUser.set(user, challenge);
    return challenge;
  }

  /** Verifies and stores the key. Throws AttestFailure; in `log` mode the caller reports rather than blocks. */
  attest(user: string, keyIdB64: string, attestationB64: string, challenge: string): void {
    const issued = this.challenges.get(challenge);
    this.challenges.delete(challenge); // single use, even if it fails
    if (!issued || issued.user !== user || issued.expires < this.now().getTime()) throw new AttestFailure("challenge is unknown or expired", true);
    const keyId = Buffer.from(keyIdB64, "base64");
    if (keyId.length !== 32) throw new AttestFailure("key ID is not 32 bytes");
    const result = verifyAttestation({
      attestation: Buffer.from(attestationB64, "base64"),
      clientData: Buffer.from(challenge, "utf8"),
      keyId,
      appId: this.opts.appId,
      rootPem: this.opts.rootPem,
      now: this.now(),
    });
    this.opts.store.putAttestKey(user, keyId.toString("base64"), result.publicKey, this.now().getTime());
    this.opts.log("app attested", { environment: result.environment });
  }

  /**
   * Gate for every /v1 route but the attest ones: in `required` mode the install must
   * have attested a key. Anywhere else it never blocks.
   */
  requireAttested(user: string): void {
    if (this.mode !== "required") return;
    if (!this.opts.store.getAttestKey(user)) throw new AttestFailure("App Attest needed", true);
  }

  /** Gate for registering settings: the body must be signed by the attested key. */
  checkRegistration(user: string, body: Buffer, assertionB64: string | undefined): void {
    if (this.mode === "off") return;
    try {
      const key = this.opts.store.getAttestKey(user);
      if (!key) throw new AttestFailure("no attested key for this install", true);
      if (!assertionB64) throw new AttestFailure("request is not signed", true);
      const counter = verifyAssertion({
        assertion: Buffer.from(assertionB64, "base64"),
        clientData: body,
        publicKey: key.publicKey,
        previousCounter: key.counter,
        appId: this.opts.appId,
      });
      this.opts.store.setAttestCounter(user, counter);
      this.opts.log("assertion ok", { counter });
    } catch (error) {
      if (!(error instanceof AttestFailure)) throw error;
      this.opts.log("assertion failed", { mode: this.mode, reason: error.message });
      if (this.mode === "required") throw error;
    }
  }
}
