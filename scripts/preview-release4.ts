/**
 * Local preview for Release 4 screenshots (Drive files, attachments, project updates): runs Nikki with EXAMPLE data, a stand-in Google and a stand-in AI.
 * Never touches real Google or the real AI, never runs on a hosted deployment (the test Google address is refused
 * there). Usage: npx tsx scripts/preview-release4.ts  (then open http://localhost:5199)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-preview-"));
Object.assign(process.env, {
  DATABASE_PATH: path.join(tmp, "nikki.db"),
  ANTHROPIC_API_KEY: "",
  NIKKI_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  NIKKI_TEST: "1",
  GOOGLE_TEST_BASE: "https://fake.google.test",
  GOOGLE_CLIENT_ID: "123-preview.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "preview",
  PUBLIC_URL: "http://localhost:5199",
  NIKKI_FAKE_NOW: "2026-12-01T03:30:00Z",
  PORT: "5199",
  NODE_ENV: "production",
});
// PREVIEW_PASSWORD=… shows the password screens (Face ID for approvals); the example data is still all made up.
if (process.env.PREVIEW_PASSWORD) process.env.APP_PASSWORD = process.env.PREVIEW_PASSWORD;

const { app } = await import("../server/index.js");
const { getDb, createTask, saveProfile, getProfile } = (await import("../server/db.js")) as any;
const { bootstrapSystem } = await import("../server/system/bootstrap.js");
const { makeBackup } = await import("../server/system/backup.js");
const { setGoogleFetch } = await import("../server/google/mcp.js");
const { setProvider } = await import("../server/provider/index.js");
const { keepDraft } = await import("../server/google/drafts.js");
const { addResponsibility } = await import("../server/handling.js");
const { addCommitment } = await import("../server/commitments.js");
const { getPrefs, savePrefs } = await import("../server/system/notifications.js");

const ME = "pothen.example@gmail.com";
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const scope = `openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/drive.readonly`;
const thread = (id: string, from: string, subject: string, date: string, snippet: string, labels: string[], count = 1, to = ME) => ({ id, viewUrl: `https://mail.google.com/mail/u/0/#all/${id}`, messageCount: count, messages: [{ id: `m-${id}`, sender: from, subject, date, snippet, labelIds: labels, toRecipients: [to] }] });
const threads = [
  thread("t-asha01", "Asha Rao <asha@venue.example>", "Venue contract for the 12 Dec event", "2026-12-01T02:10:00Z", "Could you confirm the headcount and sign by Thursday?", ["INBOX", "UNREAD", "IMPORTANT"]),
  thread("t-book01", "Avagama Bookings <bookings@avagama.example>", "Enquiry: group stay 18–20 Dec", "2026-11-30T15:00:00Z", "We'd like 6 rooms for a corporate retreat. Are they available?", ["INBOX", "UNREAD"]),
  thread("t-bank01", "Central Bank <no-reply@centralbank.example>", "Your November statement", "2026-11-30T09:00:00Z", "Your statement is ready.", ["INBOX"]),
  thread("t-ravi01", `Pothen <${ME}>`, "Re: Sponsorship deck", "2026-11-29T12:00:00Z", "Ravi, sharing the updated deck. Let me know your thoughts.", ["INBOX", "SENT"], 3, "Ravi Menon <ravi@sponsor.example>"),
  thread("t-med01", "Medium Daily Digest <noreply@medium.example>", "Top stories for you", "2026-12-01T01:00:00Z", "Stories picked for you", ["INBOX", "CATEGORY_PROMOTIONS"]),
];
const events: any[] = [
  { id: "ev-review", summary: "Revivo product review", start: { dateTime: "2026-12-01T11:00:00+05:30" }, end: { dateTime: "2026-12-01T12:00:00+05:30" }, location: "Google Meet" },
  { id: "ev-board", summary: "Board call", start: { dateTime: "2026-12-01T15:00:00+05:30" }, end: { dateTime: "2026-12-01T16:00:00+05:30" }, location: "Zoom" },
];
const files = [
  { id: "doc-proposal-council-01", title: "State Council analytics proposal v3", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-11-30T10:00:00Z", owner: ME, viewUrl: "https://docs.google.com/document/d/doc-proposal-council-01/edit", text: "Proposal: sports analytics pilot for the State Council. Revivo delivers the pilot dashboard by 15 Jan 2027. The Council shares athlete data by 10 Dec 2026. Fee: 4,50,000 in two parts." },
  { id: "doc-proposal-council-00", title: "State Council analytics proposal v2", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-11-18T10:00:00Z", owner: ME, viewUrl: "https://docs.google.com/document/d/doc-proposal-council-00/edit", text: "Earlier draft." },
  { id: "sheet-avagama-exp-01", title: "Avagama expenses Dec", mimeType: "application/vnd.google-apps.spreadsheet", modifiedTime: "2026-11-29T10:00:00Z", owner: ME, viewUrl: "https://docs.google.com/spreadsheets/d/sheet-avagama-exp-01/edit", text: "Item,Budget,Spent,Status,Due\nRooms,60000,72000,paid,2026-11-20\nFood,20000,9000,pending,2026-11-25\nTransport,15000,,pending,2026-12-05" },
];
const gDrafts = new Map<string, any>();
const sent: any[] = [];
setGoogleFetch((async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname !== "fake.google.test") throw new Error("preview never reaches real Google");
  const body = String(init?.body ?? "");
  if (url.pathname === "/token") {
    const p = new URLSearchParams(body);
    if (p.get("grant_type") === "authorization_code") return json({ access_token: "ya29.preview", refresh_token: "1//preview", expires_in: 3599, scope, id_token: `${b64({})}.${b64({ sub: "g-preview", email: ME, email_verified: true, name: "Pothen" })}.x` });
    return json({ access_token: "ya29.preview2", expires_in: 3599 });
  }
  if (url.pathname === "/revoke") return json({});
  const rpc = JSON.parse(body);
  const name = rpc.params?.name;
  const a = rpc.params?.arguments ?? {};
  const reply = (r: unknown) => json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: r, content: [] } });
  if (url.pathname.startsWith("/drive/")) {
    const meta = (f: any) => ({ id: f.id, title: f.title, mimeType: f.mimeType, modifiedTime: f.modifiedTime, owner: f.owner, viewUrl: f.viewUrl });
    if (name === "search_files") {
      const words = [...String(a.query).toLowerCase().matchAll(/title contains '([^']+)'/g)].map((m) => m[1]);
      const any = /\) or \(title/.test(String(a.query));
      return reply({ files: files.filter((f) => words[any ? "some" : "every"]((w) => `${f.title} ${f.text}`.toLowerCase().includes(w))).map(meta) });
    }
    const f = files.find((x) => x.id === a.fileId);
    if (name === "get_file_metadata") return reply(meta(f));
    if (name === "read_file_content") return reply({ fileContent: f?.text, title: f?.title });
    if (name === "download_file_content") return reply({ content: Buffer.from("preview").toString("base64") });
  }
  if (name === "list_labels") return reply({ labels: [] });
  if (name === "search_threads" && /in:sent/.test(String(a.query))) {
    return reply({ threads: sent.map((m) => ({ id: m.threadId, messages: [{ id: m.id, sender: `Pothen <${ME}>`, subject: m.subject, date: m.date, labelIds: ["SENT"], toRecipients: m.to }] })) });
  }
  if (name === "search_threads") {
    const q = String(a.query ?? "");
    const hits = /venue|asha/i.test(q) ? threads.filter((t) => /asha/i.test(t.messages[0].sender)) : threads;
    return reply({ threads: hits, resultCountEstimate: hits.length });
  }
  if (name === "get_thread") return reply({ id: a.threadId, messages: threads.find((t) => t.id === a.threadId)?.messages ?? [] });
  if (name === "create_draft") {
    const d = { id: `r-${gDrafts.size + 1}`, messageId: `msg-${gDrafts.size + 1}`, viewUrl: "https://mail.google.com/mail/u/0/#drafts", ...a };
    gDrafts.set(d.id, d);
    return reply(d);
  }
  if (name === "get_draft") return reply(gDrafts.get(a.draftId));
  if (name === "send_message") {
    const m = { id: `sent-${sent.length + 1}`, threadId: a.replyThreadId ?? `th-sent-${sent.length + 1}`, to: a.to, subject: a.subject, date: "2026-12-01T03:31:00Z" };
    sent.push(m);
    return reply(m);
  }
  if (name === "update_draft") return reply(Object.assign(gDrafts.get(a.draftId), a));
  if (name === "list_calendars") return reply({ calendars: [{ id: ME, summary: "Pothen" }] });
  if (name === "list_events") return reply({ events: a.calendarId === ME ? events : [] });
  // Release 3: calendar changes (only ever on this stand-in Google).
  if (name === "create_event") {
    const ev: any = { id: `ev-new${events.length}`, summary: a.summary, start: { dateTime: `${a.startTime}+05:30` }, end: { dateTime: `${a.endTime}+05:30` }, attendees: a.attendees, htmlLink: "https://calendar.google.com/calendar/event?eid=preview" };
    events.push(ev);
    return reply(ev);
  }
  if (name === "update_event") {
    const ev: any = events.find((e) => e.id === a.eventId);
    if (a.summary) ev.summary = a.summary;
    if (a.startTime) ev.start = { dateTime: `${a.startTime}+05:30` };
    if (a.endTime) ev.end = { dateTime: `${a.endTime}+05:30` };
    return reply(ev);
  }
  if (name === "delete_event") {
    const i = events.findIndex((e) => e.id === a.eventId);
    if (i >= 0) events.splice(i, 1);
    return reply({});
  }
  if (name === "get_event" && a.eventId !== "ev-board") return reply(events.find((e) => e.id === a.eventId) ?? null);
  if (name === "get_event") return reply({ ...events[1], attendees: [{ email: ME, self: true }, { email: "asha@venue.example", displayName: "Asha Rao", organizer: true, responseStatus: "accepted" }, { email: "ravi@sponsor.example", displayName: "Ravi Menon", responseStatus: "needsAction" }], description: "Agenda: venue contract, sponsorship." });
  return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown tool" } });
}) as typeof fetch);

// A stand-in AI with fixed answers (the real AI writes these from the same facts).
setProvider({
  name: "preview",
  model: "claude-opus-5-5",
  generate: async (req: any) => {
    const out = (o: unknown) => ({ text: JSON.stringify(o), model: "claude-opus-5-5", usage: { inputTokens: 0, outputTokens: 0 } });
    if (req.workflow === "understand") {
      const t = String(req.messages.at(-1).content);
      const msg = (t.match(/Message:\s*([^\n]*)/)?.[1] ?? t.split("\n").pop() ?? "").toLowerCase();
      if (/attach/.test(msg)) return out({ category: "draft_creation", action: "email_compose", recipient: "asha@venue.example", instruction: "send the State Council proposal for her review", attach: "State Council proposal" });
      if (/review the avagama/.test(msg)) return out({ category: "analysis", action: "documents", docWords: "Avagama expenses", docType: "sheet", question: "Review this spreadsheet and tell me what needs attention", docPick: 0 });
      if (/latest proposal/.test(msg)) return out({ category: "search", action: "documents", docWords: "State Council proposal", docType: "doc", question: "", docPick: 0 });
      if (/update on/.test(msg)) return out({ category: "information", action: "project_update", subject: "State Council" });
      if (/^\s*did you/i.test(t.split("\n").pop() ?? t) || /Message:\s*did you/i.test(t)) return out({ category: "action_status", action: "status", subject: "dinner" });
      if (/add|move|cancel|find an hour|lunch/i.test(t)) return out({ category: "action_request", action: "calendar_add" });
    }
    if (req.workflow === "calendar_change") {
      const t = String(req.messages.at(-1).content).split("Request:").pop()!;
      const base = { op: "unclear", event: 0, summary: "", date: "", start: "", end: "", minutes: 0, allDay: false, repeat: "", location: "", guests: [], account: "", windowStart: "", windowEnd: "", question: "" };
      if (/dinner/i.test(t)) return out({ ...base, op: "create", summary: "Dinner", date: "2026-12-02", start: "19:00", minutes: 120 });
      if (/find an hour/i.test(t)) return out({ ...base, op: "find_time", summary: "Revivo work", date: "2026-12-02", minutes: 60, windowStart: "09:00", windowEnd: "18:00" });
      if (/lunch/i.test(t)) return out({ ...base, op: "create", summary: "Lunch with Asha", date: "2026-12-04", start: "13:00", minutes: 60, guests: ["asha@venue.example"] });
      if (/move/i.test(t)) {
        const n = String(req.messages.at(-1).content).split("\n").find((l: string) => /Board call/.test(l))?.match(/^(\d+)\./)?.[1];
        return out({ ...base, op: "update", event: Number(n ?? 0), date: "2026-12-04" });
      }
    }
    if (req.workflow === "email_triage") {
      const lines = (req.messages[0].content as string).split("\n").filter((l: string) => /^\d+\. /.test(l));
      return out({ items: lines.map((l: string, i: number) => (/Asha/.test(l) ? { n: i + 1, bucket: "needs_reply", urgent: true, reason: "Asha needs headcount and signature by Thursday" } : /Avagama/.test(l) ? { n: i + 1, bucket: "needs_reply", urgent: false, reason: "asks if 6 rooms are free 18–20 Dec" } : { n: i + 1, bucket: "fyi", urgent: false, reason: "for information" })) });
    }
    if (req.workflow === "handling") {
      const t = String(req.messages[0].content);
      const base = { intent: "other", time: "", days: [], person: "", what: "", due: "", until: "", minutesBefore: 0, target: "", useLastEmail: false };
      if (/every weekday/i.test(t)) return out({ ...base, intent: "briefing_schedule", time: "08:00", days: [1, 2, 3, 4, 5] });
      if (/when Asha replies/i.test(t)) return out({ ...base, intent: "watch_reply", person: "Asha" });
      if (/owes me/i.test(t)) return out({ ...base, intent: "commitment_theirs", person: "Ravi", what: "feedback on the sponsorship deck", due: "2026-12-04" });
      return out(base);
    }
    if (req.workflow === "documents") {
      return out({ answer: "Three things need attention:\n• Rooms: spent 72,000 against a budget of 60,000 (12,000 over).\n• Food: still pending, and its due date (25 Nov) has passed.\n• Transport: no amount filled in yet; due 5 Dec.", points: [], caution: null });
    }
    if (req.workflow === "email_compose") return out({ subject: "State Council proposal for your review", body: "Hi Asha,\n\nI've attached the latest State Council analytics proposal. Could you look through it before Thursday and tell me if anything needs changing?\n\nThanks,\nPothen" });
    if (req.workflow === "briefing" && /Update|Project:/.test(req.system + req.messages[0].content) && /project or topic/.test(req.system)) {
      return out({ briefing: "State Council pilot: on track on paper, but waiting on the Council.\n\n• Recent: proposal v3 was updated on 30 Nov in Drive.\n• Open: the Council owes you athlete data by 10 Dec (in your commitments); the milestone “Athlete data received” was due 28 Nov and is overdue.\n• Yours: send the pilot plan to the Council by 3 Dec (in your tasks).\n\nNext step: ask the Council for a firm date for the data." });
    }
    if (req.workflow === "briefing" && /Preparing|With:/.test(req.messages[0].content)) {
      return out({ briefing: "Board call, 3–4 PM on Zoom, with Asha Rao (organiser) and Ravi Menon (hasn't replied yet).\n\n• What it's about: the agenda lists the venue contract and sponsorship.\n• Open thread: Asha asked you to confirm the headcount and sign the venue contract by Thursday.\n• Ravi hasn't answered your sponsorship deck from Sunday.\n\nPoints to raise:\n• Confirm the final headcount for 12 Dec.\n• Ask Ravi for his view on the deck before the call ends." });
    }
    if (req.workflow === "briefing") {
      return out({ briefing: "Good morning. Two things matter most today:\n• Asha needs the venue headcount and signature by Thursday, and it comes up at the 3 PM Board call.\n• Avagama Bookings is waiting to hear whether 6 rooms are free 18–20 Dec.\n\nSchedule: Revivo product review 11–12, Board call 3–4 PM.\nDue: the sponsorship budget is due today.\nWaiting on others: Ravi on the sponsorship deck.\n\nSuggested next step: reply to Asha before the review at 11." });
    }
    return { text: "not json", model: "claude-opus-5-5", usage: { inputTokens: 0, outputTokens: 0 } };
  },
} as any);

const db = getDb("personal");
await bootstrapSystem(db);
const server = app.listen(5199);
const base = "http://localhost:5199";
let cookie = "";
if (process.env.APP_PASSWORD) {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: process.env.APP_PASSWORD }) });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
}
const api = async (method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { "content-type": "application/json", "x-workspace": "personal", "x-timezone": "Asia/Kolkata", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
};
saveProfile(db, { ...getProfile(db), name: "Pothen" });
await makeBackup(db);
await api("POST", "/api/google/recovery/check");
await api("POST", "/api/google/recovery/key-saved", { saved: true });
const st: any = await api("GET", "/api/google/status");
await fetch(`${base}/api/system/backups/${st.recovery.latestBackup.file}`, { headers: { "x-workspace": "personal", ...(cookie ? { cookie } : {}) } }).then((r) => r.arrayBuffer());
const start: any = await api("POST", "/api/google/connect", { expectedEmail: ME, spaceId: "personal", label: "Personal" });
await api("GET", `/oauth/google/callback?code=x&state=${encodeURIComponent(new URL(start.url).searchParams.get("state")!)}`);
// The preview account shows the drafts permission as given, to show Save to Gmail.
const s2: any = await api("POST", "/api/google/connect", { accountId: start.accountId, drafts: true });
await api("GET", `/oauth/google/callback?code=x&state=${encodeURIComponent(new URL(s2.url).searchParams.get("state")!)}`);
const s3: any = await api("POST", "/api/google/connect", { accountId: start.accountId, calendarEdit: true });
await api("GET", `/oauth/google/callback?code=x&state=${encodeURIComponent(new URL(s3.url).searchParams.get("state")!)}`);
const s4: any = await api("POST", "/api/google/connect", { accountId: start.accountId, drive: true });
await api("GET", `/oauth/google/callback?code=x&state=${encodeURIComponent(new URL(s4.url).searchParams.get("state")!)}`);
await api("POST", `/api/google/accounts/${start.accountId}/sync`, {});
await api("POST", `/api/google/accounts/${start.accountId}/sending`, { on: true });
createTask(db, { title: "Send sponsorship budget", type: "action", status: "todo", deadline: "2026-12-01" } as any);
keepDraft(db, { accountId: start.accountId, threadId: "t-asha01", to: "asha@venue.example", subject: "Re: Venue contract for the 12 Dec event", body: "Hi Asha,\n\nThanks for sending this. We'll be 40 people. I'll sign and return the contract by Wednesday.\n\nBest,\nPothen", replyToSender: "Asha Rao", replyToSubject: "Venue contract for the 12 Dec event", link: "https://mail.google.com/mail/u/0/#all/t-asha01" });
// Release 2 examples: a weekday briefing, a follow-up, commitments both ways and a quiet-Sunday rule.
addResponsibility(db, { kind: "briefing", title: "A briefing every weekday at 8 AM, sent to your phone", config: { time: "08:00", days: [1, 2, 3, 4, 5] } });
addResponsibility(db, { kind: "follow_up", title: "Tell you when Ravi Menon replies about “Sponsorship deck”", config: { mode: "their_reply", person: "Ravi Menon", since: "2026-11-29T12:00:00Z" } });
// Shows what a run that didn't do its job looks like ("needs a look").
db.prepare("UPDATE responsibilities SET last_run_at = ?, last_result = ?, runs = 1 WHERE kind = 'follow_up'").run(new Date(Date.now() - 12 * 60_000).toISOString(), "Couldn't check Gmail this time (Google didn't answer or needs you to reconnect). Trying again in 30 minutes");
addCommitment(db, { direction: "mine", what: "confirm headcount and sign the venue contract", who: "Asha", due: "2026-12-03" });
addCommitment(db, { direction: "theirs", what: "feedback on the sponsorship deck", who: "Ravi", due: "2026-11-30" });
// Release 4 example: a project with a milestone and a task.
db.prepare("INSERT INTO projects (id, title, goal, target_date, status, created_at, updated_at) VALUES ('p-council', 'State Council pilot', 'Run the analytics pilot', '2027-01-15', 'active', datetime('now'), datetime('now'))").run();
db.prepare("INSERT INTO milestones (id, project_id, title, target_date, status, position) VALUES ('m-council', 'p-council', 'Athlete data received', '2026-11-28', 'open', 0)").run();
createTask(db, { title: "Send State Council pilot plan", type: "action", status: "todo", deadline: "2026-12-03" } as any);
addCommitment(db, { direction: "theirs", what: "share athlete data for the pilot", who: "State Council", due: "2026-12-10" });
const pr = getPrefs(db);
savePrefs(db, { ...pr, quietDays: [0], rules: [{ id: "quietday-0", text: "No routine notifications on Sundays", until: null }] });
console.log(`Preview ready at ${base} (example data only). Data folder: ${tmp}`);
process.on("SIGTERM", () => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
});
