import express from "express";
import { z } from "zod";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "../config.js";
import { clockIso, getDb, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { publicUrl } from "../google/config.js";
import { logActivity } from "../system/activity.js";
import { currentInstant } from "../time.js";
import { checkRate, deviceLabel, recordFail, requireAuth, requireRecentAuth, sessionOf } from "./auth.js";
import { getSecret, putSecret } from "./secrets.js";

/**
 * Face ID, Touch ID or another passkey instead of retyping the password for sensitive steps (sending an email,
 * invitations, turning on sending…). Uses the browser's own WebAuthn (built into iPhone, Mac and others; no paid
 * service). It only replaces the 15-minute password check on an already signed-in device: signing in still needs the
 * password, and the password always works as the fallback.
 *
 * - Adding a passkey needs the password first (in the last 15 minutes), so a stolen session can't add one.
 * - The device must verify you (Face ID, fingerprint or device passcode): "user verification required".
 * - Passkeys are kept sealed in the encrypted secrets store (no new database table), each challenge works once and
 *   for 5 minutes, and a wrong or replayed answer counts towards the same lockout as a wrong password.
 */

export interface StoredPasskey {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports: string[];
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const KEY = "passkeys";
const CHALLENGE_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;
const challenges = new Map<string, { challenge: string; kind: "register" | "verify"; at: number }>();

const db = () => getDb("personal");
export const listPasskeys = (d: DB): StoredPasskey[] => {
  try {
    const raw = getSecret(d, KEY);
    return raw ? (JSON.parse(raw) as StoredPasskey[]) : [];
  } catch {
    return [];
  }
};
const save = (d: DB, list: StoredPasskey[]) => putSecret(d, KEY, JSON.stringify(list), "credential");

/** Where Nikki is served: the passkey is tied to this address, so a copy of the site elsewhere can't use it. */
function relyingParty() {
  const url = new URL(process.env.NIKKI_PASSKEY_ORIGIN?.trim() || publicUrl());
  return { rpID: url.hostname, origin: url.origin };
}

function takeChallenge(sessionId: string, kind: "register" | "verify"): string {
  const c = challenges.get(sessionId);
  challenges.delete(sessionId); // single use, whatever happens next
  if (!c || c.kind !== kind || currentInstant().getTime() - c.at > CHALLENGE_MS) throw new UserFacingError("That took too long. Please try again.", 400, "passkey_expired");
  return c.challenge;
}

function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new UserFacingError("Invalid request.", 400, "invalid");
  return r.data;
}
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

export const passkeyRouter = express.Router();

passkeyRouter.get("/api/auth/passkeys", requireAuth, (_req, res) => {
  res.json({ passkeys: listPasskeys(db()).map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, lastUsedAt })) });
});

passkeyRouter.post("/api/auth/passkeys/register-options", requireAuth, async (req, res, next) => {
  try {
    if (!config.appPassword) throw new UserFacingError("Set a password for Nikki first; a passkey stands in for it.", 409, "no_password");
    requireRecentAuth(req);
    const s = sessionOf(req)!;
    const d = db();
    const list = listPasskeys(d);
    if (list.length >= MAX_PASSKEYS) throw new UserFacingError(`You already have ${MAX_PASSKEYS} passkeys. Remove one first.`, 409, "too_many");
    const { rpID } = relyingParty();
    const options = await generateRegistrationOptions({
      rpName: "Nikki",
      rpID,
      userName: "Nikki",
      userDisplayName: "Nikki approvals",
      userID: new TextEncoder().encode("nikki-owner"),
      attestationType: "none",
      excludeCredentials: list.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    challenges.set(s.id, { challenge: options.challenge, kind: "register", at: currentInstant().getTime() });
    res.json(options);
  } catch (e) {
    next(e);
  }
});

passkeyRouter.post("/api/auth/passkeys/register", requireAuth, async (req, res, next) => {
  try {
    requireRecentAuth(req);
    const s = sessionOf(req)!;
    const expectedChallenge = takeChallenge(s.id, "register");
    const { rpID, origin } = relyingParty();
    const body = parseBody(z.object({ response: z.record(z.string(), z.unknown()), label: z.string().max(60).optional() }), req.body);
    const v = await verifyRegistrationResponse({ response: body.response as unknown as RegistrationResponseJSON, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch(() => null);
    if (!v?.verified || !v.registrationInfo) throw new UserFacingError("Nikki couldn't check that passkey. Nothing was added.", 400, "passkey_invalid");
    const c = v.registrationInfo.credential;
    const d = db();
    const list = listPasskeys(d).filter((p) => p.id !== c.id);
    const label = body.label?.trim() || deviceLabel(req.header("user-agent"));
    list.push({ id: c.id, publicKey: b64u(c.publicKey), counter: c.counter, transports: (c.transports ?? []) as string[], label, createdAt: clockIso(), lastUsedAt: null });
    save(d, list);
    logActivity(d, "user", "auth.passkey_added", s.id, { device: label });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

passkeyRouter.delete("/api/auth/passkeys/:id", requireAuth, (req, res, next) => {
  try {
    requireRecentAuth(req);
    const d = db();
    const list = listPasskeys(d);
    const left = list.filter((p) => p.id !== String(req.params.id));
    if (left.length === list.length) throw new UserFacingError("That passkey isn't there.", 404, "not_found");
    save(d, left);
    logActivity(d, "user", "auth.passkey_removed", sessionOf(req)?.id ?? null, {});
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/** Step-up with a passkey: the same effect as retyping the password (this device, 15 minutes). */
passkeyRouter.post("/api/auth/passkey/verify-options", requireAuth, async (req, res, next) => {
  try {
    const s = sessionOf(req);
    const list = listPasskeys(db());
    if (!config.appPassword || !s || !list.length) throw new UserFacingError("No passkey is set up. Use your password.", 409, "no_passkey");
    checkRate(req.ip ?? "unknown");
    const options = await generateAuthenticationOptions({ rpID: relyingParty().rpID, allowCredentials: list.map((p) => ({ id: p.id, transports: p.transports })), userVerification: "required" });
    challenges.set(s.id, { challenge: options.challenge, kind: "verify", at: currentInstant().getTime() });
    res.json(options);
  } catch (e) {
    next(e);
  }
});

passkeyRouter.post("/api/auth/passkey/verify", requireAuth, async (req, res, next) => {
  try {
    const ip = req.ip ?? "unknown";
    checkRate(ip);
    const s = sessionOf(req);
    if (!config.appPassword || !s) return res.json({ ok: true });
    const expectedChallenge = takeChallenge(s.id, "verify");
    const body = parseBody(z.object({ response: z.record(z.string(), z.unknown()) }), req.body);
    const response = body.response as unknown as AuthenticationResponseJSON;
    const d = db();
    const list = listPasskeys(d);
    const pk = list.find((p) => p.id === response.id);
    const { rpID, origin } = relyingParty();
    const v = pk
      ? await verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, credential: { id: pk.id, publicKey: fromB64u(pk.publicKey), counter: pk.counter, transports: pk.transports as never }, requireUserVerification: true }).catch(() => null)
      : null;
    if (!pk || !v?.verified) {
      recordFail(ip);
      logActivity(d, "system", "auth.passkey_failed", s.id, {});
      throw new UserFacingError("That didn't work. Try again or use your password.", 401, "passkey_failed");
    }
    pk.counter = v.authenticationInfo.newCounter;
    pk.lastUsedAt = clockIso();
    save(d, list);
    d.prepare("UPDATE auth_sessions SET verified_at = ? WHERE id = ?").run(clockIso(), s.id);
    logActivity(d, "user", "auth.step_up", s.id, { session: s.id, method: "passkey" });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});
