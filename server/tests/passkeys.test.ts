import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { encodeCBOR } from "@levischuck/tiny-cbor";

// Face ID / passkey step-up, tested with a software authenticator that builds real WebAuthn answers (ES256), so the
// server's checks (challenge, origin, address, user verification, signature, counter) all run for real.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-passkey-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.APP_PASSWORD = "correct horse battery";
process.env.NIKKI_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.NIKKI_PASSKEY_ORIGIN = "https://nikki.example";
delete process.env.NIKKI_FAKE_NOW;

const { app } = await import("../index.js");
const { getDb } = await import("../db.js");
const { resetAuthLimits } = await import("../security/auth.js");

const ORIGIN = "https://nikki.example";
const RP = "nikki.example";
let server: Server;
let base = "";
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown, cookie?: string) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", "x-workspace": "personal", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1) AppleWebKit Safari/605.1", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* none */
  }
  return { status: res.status, json, setCookie: res.headers.get("set-cookie") };
}
async function login() {
  const r = await call("POST", "/api/auth/login", { password: "correct horse battery" });
  return (r.setCookie ?? "").split(";")[0];
}
const sessionIdOf = () => (getDb("personal").prepare("SELECT id FROM auth_sessions ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
const forgetStepUp = () => getDb("personal").prepare("UPDATE auth_sessions SET verified_at = NULL").run();
const verifiedAt = (id: string) => (getDb("personal").prepare("SELECT verified_at FROM auth_sessions WHERE id = ?").get(id) as { verified_at: string | null }).verified_at;

// ---------- a tiny software authenticator ----------
const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest();
class Authenticator {
  key: KeyObject;
  id = randomBytes(16);
  count = 0;
  constructor() {
    this.key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  }
  cose() {
    const jwk = this.key.export({ format: "jwk" }) as { x: string; y: string };
    return encodeCBOR(new Map<number, any>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))]]));
  }
  register(challenge: string, origin = ORIGIN, rp = RP) {
    const flags = 0x45; // user present + verified + attested credential
    const authData = Buffer.concat([sha(rp), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, this.id.length]), this.id, Buffer.from(this.cose())]);
    const att = encodeCBOR(new Map<string, any>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]));
    const cd = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
    return { id: b64u(this.id), rawId: b64u(this.id), type: "public-key", response: { clientDataJSON: b64u(cd), attestationObject: b64u(att), transports: ["internal"] }, clientExtensionResults: {} };
  }
  assert(challenge: string, opts: { origin?: string; uv?: boolean; signer?: KeyObject } = {}) {
    this.count += 1;
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(this.count);
    const authData = Buffer.concat([sha(RP), Buffer.from([opts.uv === false ? 0x01 : 0x05]), ctr]);
    const cd = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: opts.origin ?? ORIGIN, crossOrigin: false }));
    const sig = sign("sha256", Buffer.concat([authData, sha(cd)]), opts.signer ?? this.key);
    return { id: b64u(this.id), rawId: b64u(this.id), type: "public-key", response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(sig) }, clientExtensionResults: {} };
  }
}

const phone = new Authenticator();

test("adding a passkey needs the password in the last 15 minutes, then works and is stored sealed", async () => {
  resetAuthLimits();
  const c = await login();
  forgetStepUp();
  let r = await call("POST", "/api/auth/passkeys/register-options", {}, c);
  assert.equal(r.status, 401);
  assert.equal(r.json.code, "reauth_required");
  assert.equal((await call("POST", "/api/auth/verify", { password: "correct horse battery" }, c)).status, 200);
  r = await call("POST", "/api/auth/passkeys/register-options", {}, c);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.rp.id, RP);
  assert.equal(r.json.authenticatorSelection.userVerification, "required");
  r = await call("POST", "/api/auth/passkeys/register", { response: phone.register(r.json.challenge), label: "iPhone" }, c);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const list = (await call("GET", "/api/auth/passkeys", undefined, c)).json.passkeys;
  assert.equal(list.length, 1);
  assert.equal(list[0].label, "iPhone");
  // Kept in the encrypted store, not readable in the database file.
  const raw = (getDb("personal").prepare("SELECT value FROM secrets WHERE key = 'passkeys'").get() as { value: string }).value;
  assert.ok(!raw.includes(list[0].id), "sealed");
});

test("a passkey made for another address is refused", async () => {
  resetAuthLimits();
  const c = await login();
  const r = await call("POST", "/api/auth/passkeys/register-options", {}, c);
  const bad = await call("POST", "/api/auth/passkeys/register", { response: new Authenticator().register(r.json.challenge, "https://evil.example", "evil.example") }, c);
  assert.equal(bad.status, 400);
  assert.equal((await call("GET", "/api/auth/passkeys", undefined, c)).json.passkeys.length, 1);
});

test("Face ID stands in for the password: it confirms this device for 15 minutes", async () => {
  resetAuthLimits();
  const c = await login();
  const id = sessionIdOf();
  forgetStepUp();
  const o = await call("POST", "/api/auth/passkey/verify-options", {}, c);
  assert.equal(o.status, 200, JSON.stringify(o.json));
  assert.equal(o.json.userVerification, "required");
  const answer = phone.assert(o.json.challenge);
  const r = await call("POST", "/api/auth/passkey/verify", { response: answer }, c);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(verifiedAt(id), "step-up recorded");
  // The same answer can't be used again.
  forgetStepUp();
  const again = await call("POST", "/api/auth/passkey/verify", { response: answer }, c);
  assert.equal(again.status, 400);
  assert.equal(verifiedAt(id), null);
});

test("wrong origin, no Face ID (user verification), or a different key are all refused", async () => {
  const c = await login();
  const id = sessionIdOf();
  for (const opts of [{ origin: "https://evil.example" }, { uv: false }, { signer: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }]) {
    resetAuthLimits();
    forgetStepUp();
    const o = await call("POST", "/api/auth/passkey/verify-options", {}, c);
    const r = await call("POST", "/api/auth/passkey/verify", { response: phone.assert(o.json.challenge, opts) }, c);
    assert.equal(r.status, 401, JSON.stringify(opts));
    assert.equal(verifiedAt(id), null);
  }
});

test("the password still works, and removing a passkey needs a recent check", async () => {
  resetAuthLimits();
  const c = await login();
  forgetStepUp();
  const pk = (await call("GET", "/api/auth/passkeys", undefined, c)).json.passkeys[0];
  assert.equal((await call("DELETE", `/api/auth/passkeys/${encodeURIComponent(pk.id)}`, undefined, c)).status, 401);
  assert.equal((await call("POST", "/api/auth/verify", { password: "correct horse battery" }, c)).status, 200);
  assert.equal((await call("DELETE", `/api/auth/passkeys/${encodeURIComponent(pk.id)}`, undefined, c)).status, 200);
  assert.equal((await call("POST", "/api/auth/passkey/verify-options", {}, c)).status, 409);
});
