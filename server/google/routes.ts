import express, { type NextFunction, type Request, type Response } from "express";
import { addPreference, listPreferences, PREF_KINDS, removePreference } from "./preferences.js";
import { z } from "zod";
import { getDb, getProfile, getSetting } from "../db.js";
import { UserFacingError } from "../errors.js";
import { rebuildPlanMeetings, resolveTimezone } from "../planOps.js";
import { addDays, localNow } from "../time.js";
import { getFeeds } from "../calendar.js";
import { requireRecentAuth, sessionOf } from "../security/auth.js";
import { listSpaces } from "../system/spaces.js";
import { logActivity } from "../system/activity.js";
import { clearAccountClient, disconnectGoogle, renameAccount, setAccountClient, finishConnect, googleAccount, listGoogleAccounts, removeGoogleAccount, setAccountSpace, setCalendarSelection, startConnect } from "./accounts.js";
import { overlappingFeeds, syncGoogleCalendar } from "./calendarSync.js";
import { googleSetup } from "./config.js";
import { checkGmail, forgetGmailCache, getConversation, searchEmail } from "./gmail.js";
import { answerApproval, callsToday, gmailCheck, GoogleError, pendingApproval, pendingApprovalsFor } from "./mcp.js";
import { accessToken } from "./accounts.js";
import { deleteDraft, getDraft, listDrafts, restoreVersion, updateDraft } from "./drafts.js";
import { attachFound } from "./chat.js";
import { saveToGmail, stopGmailDrafts } from "./gmailDrafts.js";
import { stopCalendarEdit } from "./calendarWrite.js";
import { checkDrive, driveCheck, fileDetails, markDriveWorking, searchDocuments, stopDrive } from "./drive.js";
import { attachToDraft, refreshAttachments, removeAttachment } from "./attachments.js";
import { proposeSend, sendPreview, setSending, type EmailSend } from "./emailSend.js";
import { draftReply, EMAIL_AI_DAILY_LIMIT, emailAiCallsToday, explainEmail, forgetUnderstandCache, REWRITE_STYLES, rewriteDraft } from "./understand.js";
import { confirmKeySaved, recoveryStatus, runRestoreCheck } from "./recovery.js";
import { actionForApproval, failWaiting, finishWaiting, getAction } from "../system/actions.js";

/** Stage 1A routes. Everything under /api needs sign-in; only the Google callback (/oauth/google/callback) doesn't,
 *  and it is protected by a single-use, 10-minute state tied to the signed-in device that started it. */
export const googleRouter = express.Router();
const db = () => getDb("personal");
/** The user's time zone: profile, then the last device seen, then India time (the default for this assistant). */
const tz = () => {
  const d = db();
  return resolveTimezone(getProfile(d), getSetting(d, "last_timezone") || "Asia/Kolkata");
};
const rebuild = () => {
  const t = tz();
  const today = localNow(t).date;
  return (_dates: string[]) => [today, addDays(today, 1)].forEach((d) => rebuildPlanMeetings(db(), d, today));
};

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve(fn(req, res)).catch((e) =>
    next(e instanceof GoogleError ? new UserFacingError(e.message, e.status, `google_${e.code}`, undefined, e.approval ? { approval: e.approval } : undefined) : e),
  );
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new UserFacingError("Invalid request.", 400, "invalid", r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  return r.data;
}
const personalOnly = (req: Request) => {
  if (req.header("x-workspace") === "demo") throw new UserFacingError("Email and Google Calendar aren't available in Demo mode.", 403, "demo");
};

function status() {
  const d = db();
  const setup = googleSetup();
  return {
    setup: { configured: setup.configured, redirectUri: setup.redirectUri, problems: setup.problems },
    recovery: recoveryStatus(d),
    // Google's questions waiting for this account (for example before reading its calendar), answered on its card.
    accounts: listGoogleAccounts(d).map((a) => ({ ...a, approval: a.status === "connected" ? (pendingApprovalsFor(a.id)[0] ?? null) : null, driveCheck: a.services.includes("drive") ? driveCheck(d, a.id) : null, gmailCheck: a.services.includes("gmail") ? gmailCheck(d, a.id) : null })),
    spaces: listSpaces(d).filter((s) => s.enabled && !s.confidential).map((s) => ({ id: s.id, name: s.name })),
    callsToday: callsToday(d),
    overlappingFeeds: overlappingFeeds(d, getFeeds(d)),
    permissions: {
      can: [
        "Search and read your Gmail",
        "Read your Google Calendar events and calendars",
        "Save drafts to Gmail's Drafts, only in an account where you tapped “Allow saving drafts”",
        "Send or reply to an email you approved, one email per tap, from an account where you allowed drafts",
        "Add, move, change or cancel a calendar event you approved, one change per tap, where you allowed calendar changes",
      ],
      cannot: ["Send anything without your tap on that exact email", "Forward email", "Delete, archive, label, move or mark email as read", "Change a calendar event without your tap on that exact change", "Let agents or background work send email or change your calendar"],
    },
  };
}

googleRouter.get("/api/google/status", h((_req, res) => res.json(status())));

// ---------- recovery prerequisites ----------

googleRouter.post("/api/google/recovery/key-saved", h((req, res) => {
  confirmKeySaved(db(), parse(z.object({ saved: z.boolean() }), req.body).saved);
  res.json(status());
}));
googleRouter.post("/api/google/recovery/check", h((_req, res) => {
  runRestoreCheck(db());
  res.json(status());
}));

// ---------- connect ----------

googleRouter.post("/api/google/connect", h((req, res) => {
  personalOnly(req);
  requireRecentAuth(req);
  const body = parse(z.object({ accountId: z.string().max(60).optional(), spaceId: z.string().max(40).optional(), expectedEmail: z.string().max(120).optional(), label: z.string().max(80).optional(), drafts: z.boolean().optional(), calendarEdit: z.boolean().optional(), drive: z.boolean().optional() }), req.body);
  res.json(startConnect(db(), body, sessionOf(req)?.id ?? null));
}));

const page = (title: string, body: string, to: string, delay = 1) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="${delay};url=${to}"><title>${title}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#101418;color:#e8eef3;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:28rem;padding:24px;text-align:center}a{color:#8fd3ff}</style></head>
<body><main><h1 style="font-size:1.2rem">${title}</h1><p>${body}</p><p><a href="${to}">Back to Nikki</a></p></main></body></html>`;

/** Google sends the browser back here. No tokens ever appear in the address the browser ends on. */
googleRouter.get("/oauth/google/callback", h(async (req, res) => {
  const q = { code: typeof req.query.code === "string" ? req.query.code : undefined, state: typeof req.query.state === "string" ? req.query.state : undefined, error: typeof req.query.error === "string" ? req.query.error : undefined };
  const r = await finishConnect(db(), q);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (r.ok) {
    const d = db();
    // First read in the background: calendar copy and a Gmail check. The account card shows progress.
    syncGoogleCalendar(d, r.accountId, tz()).catch(() => undefined);
    checkGmail(d, r.accountId).catch(() => undefined);
    if (r.drive === "allowed") checkDrive(d, r.accountId).catch(() => undefined);
    const flag = r.drive === "allowed" ? "drive" : r.drive === "declined" ? "drive_declined" : r.calendarEdit === "allowed" ? "calendar_edit" : r.calendarEdit === "declined" ? "calendar_edit_declined" : r.drafts === "allowed" ? "drafts" : r.drafts === "declined" ? "drafts_declined" : "connected";
    const to = `/?view=context&google=${flag}#accounts`;
    const text =
      r.drive === "allowed"
        ? "Google granted the Drive permission. Nikki is now testing a real Drive search; the account card shows whether it works. Nikki can't change, share or delete anything. Taking you back to Nikki…"
        : r.calendarEdit === "allowed"
        ? "Nikki can now add and change events in this Google Calendar. Each change waits for your tap. Taking you back to Nikki…"
        : r.drafts === "allowed"
          ? "Nikki can now save drafts in this Gmail, and send an email only when you tap Send on it. Taking you back to Nikki…"
          : "Your Google account is connected, read-only. Taking you back to Nikki…";
    return res.status(200).type("html").send(page("Connected", text, to));
  }
  const to = `/?view=context&google=error&reason=${encodeURIComponent(r.reason)}#accounts`;
  return res.status(200).type("html").send(page("Not connected", r.message.replace(/[<>&"]/g, ""), to, 8));
}));

// ---------- accounts ----------

const accountOr404 = (id: string) => {
  const a = googleAccount(db(), id);
  if (!a) throw new UserFacingError("That account doesn't exist.", 404, "not_found");
  return a;
};

googleRouter.post("/api/google/accounts/:id/sync", h(async (req, res) => {
  personalOnly(req);
  const a = accountOr404(String(req.params.id));
  forgetGmailCache(a.id);
  forgetUnderstandCache(a.id);
  const out: Record<string, unknown> = {};
  if (a.services.includes("calendar")) out.calendar = await syncGoogleCalendar(db(), a.id, tz());
  if (a.services.includes("gmail")) out.gmail = await checkGmail(db(), a.id).catch((e) => ({ error: (e as Error).message }));
  res.json({ ...status(), result: out });
}));

googleRouter.post("/api/google/accounts/:id/disconnect", h(async (req, res) => {
  const a = accountOr404(String(req.params.id));
  forgetGmailCache(a.id);
  forgetUnderstandCache(a.id);
  const out = await disconnectGoogle(db(), a.id, rebuild());
  res.json({ ...status(), result: out });
}));

googleRouter.delete("/api/google/accounts/:id", h((req, res) => {
  removeGoogleAccount(db(), accountOr404(String(req.params.id)).id, rebuild());
  res.json(status());
}));

// Each account's own Google sign-in setup (Client ID and Secret from Google's Personal-mode screen). Sealed with the
// server key; never sent back to the browser, never logged. Needs a recent sign-in, like connecting.
googleRouter.put("/api/google/accounts/:id/setup", h((req, res) => {
  personalOnly(req);
  requireRecentAuth(req);
  const a = accountOr404(String(req.params.id));
  const body = parse(z.object({ clientId: z.string().max(200), clientSecret: z.string().max(200) }), req.body);
  setAccountClient(db(), a.id, body);
  res.json(status());
}));

googleRouter.delete("/api/google/accounts/:id/setup", h((req, res) => {
  personalOnly(req);
  requireRecentAuth(req);
  clearAccountClient(db(), accountOr404(String(req.params.id)).id);
  res.json(status());
}));

googleRouter.patch("/api/google/accounts/:id", h(async (req, res) => {
  const a = accountOr404(String(req.params.id));
  const body = parse(z.object({ calendars: z.array(z.string().max(200)).max(50).optional(), spaceId: z.string().max(40).optional(), label: z.string().max(80).optional() }), req.body);
  if (body.label !== undefined) renameAccount(db(), a.id, body.label);
  if (body.spaceId && body.spaceId !== a.spaceId) {
    requireRecentAuth(req); // moving an account between spaces changes a security boundary
    setAccountSpace(db(), a.id, body.spaceId);
  }
  if (body.calendars) {
    setCalendarSelection(db(), a.id, body.calendars);
    logActivity(db(), "user", "account.calendars_changed", a.id, { count: body.calendars.length }, a.spaceId);
    if (a.status === "connected") await syncGoogleCalendar(db(), a.id, tz());
  }
  res.json(status());
}));

// ---------- Google's approval questions ----------
// Google asks before it shares email content with an AI assistant. Only the signed-in person's tap answers it, with
// one of the choices Google offered; Nikki never answers on its own. Reading stays read-only either way.
googleRouter.post("/api/google/approvals/:id", h(async (req, res) => {
  personalOnly(req);
  const body = parse(z.object({ choice: z.string().regex(/^[A-Z_]{3,40}$/) }), req.body);
  const id = String(req.params.id);
  const ap = pendingApproval(id);
  if (!ap) throw new UserFacingError("This approval has expired. Ask your question again.", 410, "approval_expired");
  const d = db();
  const acc = googleAccount(d, ap.accountId);
  if (!acc || acc.status !== "connected") throw new UserFacingError("That account isn't connected.", 409, "not_connected");
  // A change you already approved in Nikki that Google asked about too (Release 3): your answer finishes it.
  const waiting = actionForApproval(d, id);
  let r: Awaited<ReturnType<typeof answerApproval>>;
  try {
    r = await answerApproval({ db: d, id, choice: body.choice, token: (force) => accessToken(d, ap.accountId, force) });
  } catch (e) {
    if (waiting) await failWaiting(d, waiting.id, e instanceof Error ? e.message : "Google refused.");
    throw e;
  }
  logActivity(d, "user", r.allowed ? "google.approval_allowed" : "google.approval_declined", ap.accountId, { tool: ap.tool, choice: body.choice }, acc.spaceId);
  if (r.allowed && ap.product === "drive") markDriveWorking(d, ap.accountId); // Google answered the real request
  const action = waiting ? await finishWaiting(d, waiting.id, r.allowed ? { allowed: true, result: r.value ?? null } : { allowed: false }) : null;
  res.json({ ok: true, allowed: r.allowed, ...(action ? { action } : {}) });
}));

// ---------- drafts (kept in Nikki; never sent by Nikki) ----------

googleRouter.get("/api/email-drafts", h((req, res) => {
  personalOnly(req);
  res.json({ drafts: listDrafts(db()) });
}));

googleRouter.patch("/api/email-drafts/:id", h((req, res) => {
  personalOnly(req);
  const body = parse(
    z.object({
      subject: z.string().max(300).optional(),
      body: z.string().max(10_000).optional(),
      to: z.string().max(4000).optional(),
      cc: z.string().max(4000).optional(),
      bcc: z.string().max(4000).optional(),
      status: z.enum(["draft", "done"]).optional(),
    }),
    req.body,
  );
  res.json({ draft: updateDraft(db(), String(req.params.id), body) });
}));

googleRouter.post("/api/email-drafts/:id/restore", h((req, res) => {
  personalOnly(req);
  const body = parse(z.object({ index: z.number().int().min(0).max(20) }), req.body);
  res.json({ draft: restoreVersion(db(), String(req.params.id), body.index) });
}));

googleRouter.post("/api/email-drafts/:id/rewrite", h(async (req, res) => {
  personalOnly(req);
  const body = parse(z.object({ style: z.enum(REWRITE_STYLES), instruction: z.string().max(500).optional() }), req.body);
  res.json({ draft: await rewriteDraft(db(), String(req.params.id), body.style, body.instruction ?? "", localNow(tz()).date) });
}));

/** Save to Gmail Drafts (never sends). onConflict only after you were told the draft was changed in Gmail. */
googleRouter.post("/api/email-drafts/:id/gmail", h(async (req, res) => {
  personalOnly(req);
  const body = parse(z.object({ onConflict: z.enum(["replace", "keep_gmail"]).optional() }), req.body ?? {});
  res.json(await saveToGmail(db(), String(req.params.id), body));
}));

/** Stops Nikki saving drafts in this account (Nikki stops at once; Google's permission is withdrawn on the next reconnect). */
googleRouter.post("/api/google/accounts/:id/stop-drafts", h((req, res) => {
  personalOnly(req);
  stopGmailDrafts(db(), String(req.params.id));
  res.json({ ok: true });
}));

googleRouter.post("/api/google/accounts/:id/stop-drive", h((req, res) => {
  personalOnly(req);
  stopDrive(db(), String(req.params.id));
  res.json({ ok: true });
}));

/** A real test request to Google Drive for this account: "permission granted" is not the same as "working". */
googleRouter.post("/api/google/accounts/:id/check-drive", h(async (req, res) => {
  personalOnly(req);
  res.json({ check: await checkDrive(db(), String(req.params.id)) });
}));

googleRouter.post("/api/google/accounts/:id/stop-calendar-edit", h((req, res) => {
  personalOnly(req);
  stopCalendarEdit(db(), String(req.params.id));
  res.json({ ok: true });
}));

// Release 3: sending. Step 1 shows exactly what would be sent (one action, nothing sent yet). Step 2 is your tap on
// "Send now", which goes through the normal approval (/api/system/actions/:id/approve), with a password check.
googleRouter.post("/api/email-drafts/:id/send", h(async (req, res) => {
  personalOnly(req);
  const r = proposeSend(db(), String(req.params.id));
  res.json({ action: { id: r.action.id, paramsHash: r.action.paramsHash, status: r.action.status, title: r.action.title }, summary: { ...r.summary, accountLabel: r.accountLabel }, preview: await sendPreview(db(), r.summary) });
}));

/** The full email behind a "Send now" card in the chat (exactly what was approved for sending, nothing summarised). */
googleRouter.get("/api/google/send-preview/:actionId", h(async (req, res) => {
  personalOnly(req);
  const a = getAction(db(), String(req.params.actionId));
  if (!a || a.kind !== "google.email_send") throw new UserFacingError("That email is no longer waiting to be sent.", 404, "not_found");
  res.json({ preview: await sendPreview(db(), a.params as unknown as EmailSend) });
}));

googleRouter.post("/api/google/accounts/:id/sending", h((req, res) => {
  personalOnly(req);
  const b = parse(z.object({ on: z.boolean() }), req.body);
  if (b.on) requireRecentAuth(req);
  setSending(db(), String(req.params.id), b.on);
  res.json({ ok: true });
}));

// ---------- Drive files on a draft (Release 4: read-only Drive; the file is read again when saved or sent) ----------

googleRouter.get("/api/drive/search", h(async (req, res) => {
  personalOnly(req);
  const q = String(req.query.q ?? "").slice(0, 160);
  const r = await searchDocuments(db(), { words: q.split(/\s+/).filter(Boolean) });
  res.json({ hits: r.hits, missed: r.missed, failures: r.failures.map((f) => ({ account: f.account, message: f.message, approval: f.approval ?? null })), sharedAsk: r.sharedAsks[0] ?? null, searched: r.searched });
}));

googleRouter.post("/api/email-drafts/:id/attachments", h(async (req, res) => {
  personalOnly(req);
  const b = parse(z.object({ accountId: z.string().min(1).max(80), fileId: z.string().min(10).max(200) }).strict(), req.body);
  res.json({ draft: attachToDraft(db(), String(req.params.id), await fileDetails(db(), b.accountId, b.fileId)) });
}));

/** After you answered Google's Drive question on a draft: find the file you asked for and attach it. */
googleRouter.post("/api/email-drafts/:id/attach-found", h(async (req, res) => {
  personalOnly(req);
  const b = parse(z.object({ words: z.string().min(1).max(160), mode: z.enum(["file", "link", "both"]).optional() }).strict(), req.body);
  const id = String(req.params.id);
  const note = (await attachFound(db(), id, b.words, localNow(tz()).date, b.mode)).trim();
  res.json({ note, draft: getDraft(db(), id) });
}));

googleRouter.post("/api/email-drafts/:id/attachments/refresh", h(async (req, res) => {
  personalOnly(req);
  res.json({ draft: await refreshAttachments(db(), String(req.params.id)) });
}));

googleRouter.delete("/api/email-drafts/:id/attachments/:fileId", h((req, res) => {
  personalOnly(req);
  res.json({ draft: removeAttachment(db(), String(req.params.id), String(req.params.fileId)) });
}));

googleRouter.delete("/api/email-drafts/:id", h((req, res) => {
  personalOnly(req);
  deleteDraft(db(), String(req.params.id));
  res.json({ ok: true });
}));

googleRouter.get("/api/email-preferences", h((req, res) => {
  personalOnly(req);
  res.json({ preferences: listPreferences(db()) });
}));

googleRouter.post("/api/email-preferences", h((req, res) => {
  personalOnly(req);
  const body = parse(z.object({ kind: z.enum(PREF_KINDS), value: z.string().max(120), note: z.string().max(200).optional() }), req.body);
  res.json({ preference: addPreference(db(), body.kind, body.value, body.note), preferences: listPreferences(db()) });
}));

googleRouter.delete("/api/email-preferences/:id", h((req, res) => {
  personalOnly(req);
  removePreference(db(), String(req.params.id));
  res.json({ preferences: listPreferences(db()) });
}));

// ---------- email (read-only) ----------

googleRouter.get("/api/google/email/search", h(async (req, res) => {
  personalOnly(req);
  const q = parse(z.object({ q: z.string().max(400).optional(), accountId: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(50).optional(), fresh: z.string().optional(), newest: z.string().optional() }), req.query);
  res.json(await searchEmail(db(), { query: q.q ?? "in:inbox", accountId: q.accountId, limit: q.limit ?? 20, fresh: q.fresh === "1", newestFirst: q.newest === "1" }));
}));

googleRouter.get("/api/google/email/:accountId/threads/:threadId", h(async (req, res) => {
  personalOnly(req);
  res.setHeader("Cache-Control", "no-store");
  res.json(await getConversation(db(), String(req.params.accountId), String(req.params.threadId)));
}));

// Stage 1B: explain one conversation, or draft a reply to it. AI runs only on your tap; nothing is sent or changed.
googleRouter.post("/api/google/email/:accountId/threads/:threadId/explain", h(async (req, res) => {
  personalOnly(req);
  const body = parse(z.object({ question: z.string().max(300).optional() }), req.body ?? {});
  const r = await explainEmail(db(), { accountId: String(req.params.accountId), threadId: String(req.params.threadId), question: body.question, today: localNow(tz()).date });
  res.json({ ...r, today: localNow(tz()).date, callsToday: emailAiCallsToday(db()), dailyLimit: EMAIL_AI_DAILY_LIMIT });
}));
googleRouter.post("/api/google/email/:accountId/threads/:threadId/draft", h(async (req, res) => {
  personalOnly(req);
  const body = parse(z.object({ instruction: z.string().max(500).optional() }), req.body ?? {});
  const r = await draftReply(db(), { accountId: String(req.params.accountId), threadId: String(req.params.threadId), instruction: body.instruction, today: localNow(tz()).date });
  res.json({ ...r, callsToday: emailAiCallsToday(db()), dailyLimit: EMAIL_AI_DAILY_LIMIT });
}));
