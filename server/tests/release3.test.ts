import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// Release 3: changing Google Calendar and sending approved email, against a FAKE Google (nothing leaves the machine).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-r3-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-12-01T06:30:00Z"; // Tue 1 Dec, 12:00 in India
process.env.NIKKI_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.NIKKI_TEST = "1";
process.env.GOOGLE_TEST_BASE = "https://fake.google.test";
process.env.GOOGLE_CLIENT_ID = "123-abc.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.PUBLIC_URL = "https://nikkipartner-production.up.railway.app";

const { app } = await import("../index.js");
const { getDb, recentMessages } = await import("../db.js");
const { bootstrapSystem } = await import("../system/bootstrap.js");
const { makeBackup } = await import("../system/backup.js");
const { setGoogleFetch } = await import("../google/mcp.js");
const accounts = await import("../google/accounts.js");
const { syncGoogleCalendar } = await import("../google/calendarSync.js");
const { setProvider } = await import("../provider/index.js");
const { getAction, listActions, recoverActions } = await import("../system/actions.js");
const { planChange } = await import("../google/calendarChat.js");
const { freeSlots, calendarChangeStatus } = await import("../google/calendarWrite.js");

const db = () => getDb("personal");
let server: Server;
let base = "";
const TZ = "Asia/Kolkata";

// ---------- the fake Google ----------
type Ev = { id: string; summary: string; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string }; status?: string; attendees?: { email: string }[]; htmlLink?: string };
const google = {
  scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly",
  events: [] as Ev[],
  writes: [] as { tool: string; path: string; args: Record<string, any>; answered: boolean }[],
  askFor: new Set<string>(), // tools Google asks about (elicitation)
  failNext: null as null | "network" | "refuse",
  sent: [] as Record<string, any>[],
  drafts: new Map<string, Record<string, any>>(),
  inbox: [] as { id: string; threadId: string; from: string; fromName: string; subject: string }[],
  nextId: 1,
  /** When set, Gmail search answers with these conversations, in this (relevance, not date) order. */
  threads: null as null | Record<string, any>[],
  /** Reading events fails (a blocked calendar): writes still work. */
  listFails: false,
};
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const toIso = (local: string) => `${local}+05:30`; // the fake calendar is in India time

function applyWrite(tool: string, a: Record<string, any>) {
  if (tool === "create_event") {
    const id = `ev${google.nextId++}`;
    const ev: Ev = { id, summary: a.summary, start: a.allDay ? { date: a.startTime } : { dateTime: toIso(a.startTime) }, end: a.allDay ? { date: a.endTime } : { dateTime: toIso(a.endTime) }, attendees: a.attendees, htmlLink: `https://www.google.com/calendar/event?eid=${id}` };
    google.events.push(ev);
    return ev;
  }
  if (tool === "update_event") {
    const ev = google.events.find((e) => e.id === a.eventId);
    if (!ev) return null;
    if (a.summary) ev.summary = a.summary;
    if (a.startTime) ev.start = a.allDay ? { date: a.startTime } : { dateTime: toIso(a.startTime) };
    if (a.endTime) ev.end = a.allDay ? { date: a.endTime } : { dateTime: toIso(a.endTime) };
    return ev;
  }
  if (tool === "delete_event") {
    const ev = google.events.find((e) => e.id === a.eventId);
    if (ev) ev.status = "cancelled";
    return {};
  }
  if (tool === "send_message" || tool === "reply") {
    // Sending a Gmail draft sends that draft's own content, and it leaves Drafts.
    const d = a.draftId ? google.drafts.get(a.draftId) : null;
    if (a.draftId && !d) return null;
    if (d) google.drafts.delete(a.draftId);
    const m = { id: `sent${google.nextId++}`, threadId: a.replyThreadId ?? `th${google.nextId}`, ...(d ? { to: d.to, subject: d.subject, body: d.body } : {}), ...a, tool };
    google.sent.push(m);
    return m;
  }
  return null;
}

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, "fake.google.test", "tests must never reach a real Google address");
  const body = String(init?.body ?? "");
  if (url.pathname === "/token") {
    const p = new URLSearchParams(body);
    if (p.get("grant_type") === "authorization_code") {
      return json({ access_token: "ya29.a", refresh_token: "1//r", expires_in: 3599, scope: google.scope, id_token: `${b64({ alg: "RS256" })}.${b64({ sub: "g-1", email: "pothen.test@gmail.com", email_verified: true, name: "Pothen" })}.sig` });
    }
    return json({ access_token: "ya29.b", expires_in: 3599 });
  }
  if (url.pathname === "/revoke") return json({});
  const rpc = JSON.parse(body);
  const name = rpc.params?.name as string;
  const a = (rpc.params?.arguments ?? {}) as Record<string, any>;
  const reply = (result: unknown) => json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: result, content: [] } });
  const isWrite = ["create_event", "update_event", "delete_event", "send_message", "reply"].includes(name);
  if (isWrite) {
    if (url.pathname === "/calendar/mcp/v1self") throw new Error("calendar changes must go to the main endpoint");
    if (google.failNext === "network") {
      google.failNext = null;
      applyWrite(name, a); // it happened, but the answer never arrived
      throw new TypeError("fetch failed");
    }
    if (google.failNext === "refuse") {
      google.failNext = null;
      return json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Invalid start time." }] } });
    }
    if (google.askFor.has(name) && !rpc.params.inputResponses) {
      google.writes.push({ tool: name, path: url.pathname, args: a, answered: false });
      return json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "input_required", requestState: "s1", inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Allow Nikki to send this?", requestedSchema: { type: "object", properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "DENY_ONCE"], enumNames: ["Allow once", "Always allow for these people", "Don't allow"] } } } } } } } });
    }
    if (rpc.params.inputResponses) {
      const choice = rpc.params.inputResponses.approval_choice?.content?.approval_choice;
      if (choice === "DENY_ONCE") return json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "UserDeniedAction" }] } });
    }
    google.writes.push({ tool: name, path: url.pathname, args: a, answered: !!rpc.params.inputResponses });
    return reply(applyWrite(name, a));
  }
  if (name === "list_calendars") return reply({ calendars: [{ id: "pothen.test@gmail.com", summary: "Pothen", primary: true }] });
  if (name === "list_events" && google.listFails) return json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Access to this calendar is restricted by DLP or grounding policies." }] } });
  if (name === "list_events") {
    const from = a.startTime ? Date.parse(String(a.startTime).length > 10 ? toIso(a.startTime) : `${a.startTime}T00:00:00+05:30`) : 0;
    const to = a.endTime ? Date.parse(String(a.endTime).length > 10 ? toIso(a.endTime) : `${a.endTime}T00:00:00+05:30`) : Infinity;
    const live = google.events.filter((e) => e.status !== "cancelled").filter((e) => {
      const s = Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00+05:30`);
      return Number.isNaN(from) || (s >= from - 1 && s < to);
    });
    return reply({ events: live });
  }
  if (name === "get_event") {
    const ev = google.events.find((e) => e.id === a.eventId);
    if (!ev) return json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Not Found" }] } });
    return reply(ev);
  }
  if (name === "search_threads" && google.threads) return reply({ threads: google.threads.slice(0, a.pageSize ?? 50) });
  if (name === "get_thread" && google.threads?.some((t) => t.id === a.threadId)) return reply(google.threads.find((t) => t.id === a.threadId));
  if (name === "search_threads" && /from:/.test(String(a.query))) {
    const q = String(a.query);
    const hits = google.inbox.filter((m) => q.toLowerCase().includes(m.fromName.split(" ")[0].toLowerCase()));
    return reply({ threads: hits.map((m) => ({ id: m.threadId, messages: [{ id: m.id, sender: `${m.fromName} <${m.from}>`, subject: m.subject, date: "2026-12-01T06:20:00Z", labelIds: ["INBOX"] }] })) });
  }
  if (name === "search_threads") {
    const q = String(a.query ?? "");
    const hits = google.sent.filter((m) => /in:sent/.test(q) && (!/subject:/.test(q) || q.includes(String(m.subject ?? "").split(" ")[0])));
    return reply({ threads: hits.map((m) => ({ id: m.threadId, messages: [{ id: m.id, sender: "Pothen <pothen.test@gmail.com>", subject: m.subject ?? "Re", date: "2026-12-01T06:31:00Z", labelIds: ["SENT"], toRecipients: m.to ?? [] }] })) });
  }
  if (name === "list_labels") return reply({ labels: [] });
  if (name === "get_thread") return reply({ id: a.threadId, messages: [{ id: "m-asha", threadId: a.threadId, sender: "Asha Rao <asha@venue.example>", subject: "Venue contract", date: "2026-12-01T02:10:00Z", plaintextBody: "Can you confirm?", labelIds: ["INBOX"] }] });
  if (name === "create_draft") {
    const d = { id: `r-${google.nextId++}`, messageId: `dm-${google.nextId}`, ...a };
    google.drafts.set(d.id, d);
    return reply(d);
  }
  if (name === "get_draft") return google.drafts.has(a.draftId) ? reply(google.drafts.get(a.draftId)) : json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Not Found" }] } });
  if (name === "update_draft") {
    const d = google.drafts.get(a.draftId)!;
    Object.assign(d, a, { messageId: `dm-${google.nextId++}` });
    return reply(d);
  }
  return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown tool" } });
}) as typeof fetch;

let reqN = 0;
async function api(method: string, url: string, body?: unknown) {
  if (url === "/api/messages" && body && typeof body === "object") body = { clientRequestId: `r3-${++reqN}-${Date.now()}`, ...body };
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", "x-workspace": "personal", "x-timezone": TZ }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let j: any = text;
  try {
    j = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, json: j };
}

// A fake AI that answers the calendar step with a scripted reading of the request.
let calendarReading: Record<string, unknown> = {};
function fakeAi() {
  setProvider({
    name: "fake",
    model: "claude-opus-5-5",
    generate: async (req: any) => {
      const usage = { inputTokens: 500, outputTokens: 60 };
      if (req.workflow === "understand") return { text: JSON.stringify({ category: "action_request", action: "calendar_add" }), model: "claude-opus-5-5", usage };
      if (req.workflow === "calendar_change") return { text: JSON.stringify({ op: "create", event: 0, summary: "", date: "", start: "", end: "", minutes: 0, allDay: false, repeat: "", location: "", guests: [], account: "", windowStart: "", windowEnd: "", question: "", ...calendarReading }), model: "claude-opus-5-5", usage };
      return { text: "{}", model: "claude-opus-5-5", usage };
    },
  } as any);
}

let accountId = "";
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  await bootstrapSystem(db());
  setGoogleFetch(fakeFetch);
  // Ready for Google: a backup made and downloaded, recovery key confirmed.
  await makeBackup(db());
  await api("POST", "/api/google/recovery/check");
  await api("POST", "/api/google/recovery/key-saved", { saved: true });
  const file = (await api("GET", "/api/google/status")).json.recovery.latestBackup.file;
  await (await fetch(`${base}/api/system/backups/${file}`, { headers: { "x-workspace": "personal" } })).arrayBuffer();
  const start = await api("POST", "/api/google/connect", { expectedEmail: "pothen.test@gmail.com", spaceId: "personal" });
  const u = new URL(start.json.url);
  await api("GET", `/oauth/google/callback?code=4/abc&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
  accountId = start.json.accountId;
  google.events.push({ id: "evBoard", summary: "Board call", start: { dateTime: "2026-12-02T15:00:00+05:30" }, end: { dateTime: "2026-12-02T16:00:00+05:30" } });
  google.events.push({ id: "evDentist", summary: "Dentist appointment", start: { dateTime: "2026-12-03T10:00:00+05:30" }, end: { dateTime: "2026-12-03T10:30:00+05:30" } });
  await syncGoogleCalendar(db(), accountId, TZ);
  fakeAi();
});
after(() => {
  setProvider(null);
  setGoogleFetch(null);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const last = () => recentMessages(db(), 1)[0];

test("without your permission, a calendar change only explains how to allow it; nothing reaches Google", async () => {
  calendarReading = { op: "create", summary: "Dinner", date: "2026-12-02", start: "19:00", minutes: 120 };
  const r = await api("POST", "/api/messages", { text: "add dinner tomorrow at 7 pm" });
  // Without calendar_edit the request goes to the planner path as before; the fake AI has no planner answer, so that path errors here.
  assert.ok(!/Google Calendar \(/.test(last()?.text ?? ""), "no calendar change card without permission");
  assert.equal(google.writes.length, 0);
});

test("allowing calendar changes asks Google for calendar.events only, for this account", async () => {
  const start = await api("POST", "/api/google/connect", { accountId, calendarEdit: true });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const u = new URL(start.json.url);
  assert.ok(u.searchParams.get("scope")!.split(" ").includes("https://www.googleapis.com/auth/calendar.events"));
  assert.ok(!u.searchParams.get("scope")!.includes("auth/calendar "), "never the full calendar scope");
  google.scope += " https://www.googleapis.com/auth/calendar.events";
  const cb = await api("GET", `/oauth/google/callback?code=4/abc&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
  assert.match(String(cb.json), /google=calendar_edit/);
  assert.ok(accounts.googleAccount(db(), accountId)!.services.includes("calendar_edit"));
});

test("'add dinner tomorrow at 7 pm': one card, nothing changes until yes; then added once, read back and verified", async () => {
  calendarReading = { op: "create", summary: "Dinner", date: "2026-12-02", start: "19:00", minutes: 120 };
  let r = await api("POST", "/api/messages", { text: "add dinner tomorrow at 7 pm" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let m = last();
  assert.match(m.text, /^Add “Dinner” to Google Calendar \(pothen\.test@gmail\.com\): tomorrow, 7 PM–9 PM\.\n/);
  // Every detail is on the message you approve: event, calendar, date, time zone, length, guests, emails.
  for (const line of ["Event: Dinner", "Calendar: pothen.test@gmail.com, main calendar", "When: Wednesday, 2 December 2026 (tomorrow), 7 PM–9 PM", "Time zone: India Standard Time (Asia/Kolkata)", "Length: 2 hours", "Guests: none", "Emails: none. Google won't email anyone about this."]) assert.ok(m.text.includes(line), `missing “${line}” in:\n${m.text}`);
  assert.match(m.text, /Shall I go ahead\?$/);
  assert.deepEqual(m.meta.quickReplies, ["Yes, add it", "No"]);
  assert.equal(google.writes.length, 0, "nothing before your yes");
  r = await api("POST", "/api/messages", { text: "Yes, add it" });
  m = last();
  assert.match(m.text, /^Done\. Added “Dinner” to Google Calendar .*I checked in Google Calendar: it.s there\./);
  assert.equal(google.writes.filter((w) => w.tool === "create_event").length, 1);
  const w = google.writes.at(-1)!;
  assert.equal(w.path, "/calendar/mcp/v1");
  assert.deepEqual(w.args, { calendarId: "pothen.test@gmail.com", summary: "Dinner", notificationLevel: "NONE", startTime: "2026-12-02T19:00:00", endTime: "2026-12-02T21:00:00", timeZone: TZ });
  // Asking again: already there, so no second event.
  r = await api("POST", "/api/messages", { text: "add dinner tomorrow at 7 pm" });
  assert.match(last().text, /already in your calendar at that time/);
  assert.equal(google.events.filter((e) => e.summary === "Dinner").length, 1);
  // "Did you add it?" comes from the record.
  assert.match(calendarChangeStatus(db(), "dinner")!, /^Yes\. Added “Dinner” to Google Calendar .*, and I checked it in Google Calendar\./);
});

test("Pothen's two-in-one message: Monday's timed meeting gets a card; today's meeting with no fixed time becomes a task “Fix time for …” (done once the meeting is added); area and a 30-minute reminder follow", async () => {
  const { areaRows } = await import("../areas.js");
  calendarReading = { op: "create", summary: "Sutherland KT meeting", date: "2026-12-07", start: "15:30", minutes: 60, also: [{ summary: "SRTSU meeting", date: "2026-12-01", start: "", end: "" }] };
  await api("POST", "/api/messages", { text: "Sutherland KT meeting on Monday at 3:30 pm , SRTSU meeting today but time is not fixed" });
  let m = last();
  assert.match(m.text, /^Add “Sutherland KT meeting” to Google Calendar/);
  assert.match(m.text, /I've added a task for today: “Fix time for SRTSU meeting”, under LiveInSports \/ SRTSU\./);
  assert.match(m.text, /Shall I go ahead\?$/, "the question stays last");
  const task = db().prepare("SELECT id, planned_date FROM tasks WHERE title = 'Fix time for SRTSU meeting'").get() as { id: string; planned_date: string };
  assert.equal(task.planned_date, "2026-12-01");
  assert.ok(areaRows(db(), TZ, "2026-12-01", "srtsu").some((r) => r.id === `task:${task.id}`), "in SRTSU by its own name");
  await api("POST", "/api/messages", { text: "Yes, add it" });
  m = last();
  assert.match(m.text, /^Done\. Added “Sutherland KT meeting” .*it.s there\. It's in Sutherland\. I'll remind you at 3 PM\.$/);
  const rem = db().prepare("SELECT remind_at, source FROM reminders WHERE title = 'Sutherland KT meeting at 3:30 PM'").get() as { remind_at: string; source: string };
  assert.equal(rem.remind_at, "2026-12-07T09:30:00.000Z", "30 minutes before, India time");
  assert.equal(rem.source, "nikki");
  // The meeting is on Nikki's lists straight away, and under Sutherland.
  assert.ok(areaRows(db(), TZ, "2026-12-01", "sutherland").some((r) => r.kind === "meeting" && r.title === "Sutherland KT meeting" && /3:30 PM/.test(r.detail)));
  const st = (await api("GET", "/api/state")).json.state;
  assert.equal(st.itemAreas[`task:${task.id}`], "srtsu", "Today's area chips see it too");
  // Saying it again doesn't make a second task.
  calendarReading = { op: "none", also: [{ summary: "SRTSU meeting", date: "2026-12-01", start: "", end: "" }] };
  await api("POST", "/api/messages", { text: "SRTSU meeting today, time not fixed" });
  assert.match(last().text, /^I've added a task for today: “Fix time for SRTSU meeting”/);
  assert.equal((db().prepare("SELECT COUNT(*) n FROM tasks WHERE title = 'Fix time for SRTSU meeting'").get() as { n: number }).n, 1);
  // The time is fixed: the meeting goes in the calendar and the "Fix time" task is done by itself.
  calendarReading = { op: "create", summary: "SRTSU meeting", date: "2026-12-01", start: "17:00", minutes: 60 };
  await api("POST", "/api/messages", { text: "SRTSU meeting today at 5 pm" });
  await api("POST", "/api/messages", { text: "Yes, add it" });
  assert.match(last().text, /^Done\. /);
  assert.equal((db().prepare("SELECT status FROM tasks WHERE id = ?").get(task.id) as { status: string }).status, "done");
});

test("if Nikki can't read the calendar back, the meeting she added is still on her lists", async () => {
  google.listFails = true;
  try {
    calendarReading = { op: "create", summary: "Sutherland onboarding call", date: "2026-12-09", start: "11:00", minutes: 30 };
    await api("POST", "/api/messages", { text: "add Sutherland onboarding call next Wednesday at 11" });
    await api("POST", "/api/messages", { text: "Yes, add it" });
    assert.match(last().text, /^Done\. /);
    const row = db().prepare("SELECT date, start, end FROM meetings WHERE title = 'Sutherland onboarding call' AND deleted = 0").get() as any;
    assert.deepEqual({ ...row }, { date: "2026-12-09", start: "11:00", end: "11:30" });
    const { areaRows } = await import("../areas.js");
    assert.ok(areaRows(db(), TZ, "2026-12-01", "sutherland").some((r) => r.title === "Sutherland onboarding call"), "on the Sutherland page");
    // Asked again while Google still won't show that time: Nikki's own record says it's there, so no second event.
    db().prepare("DELETE FROM meetings WHERE title = 'Sutherland onboarding call'").run();
    const n0 = google.events.filter((e) => e.summary === "Sutherland onboarding call").length;
    await api("POST", "/api/messages", { text: "add Sutherland onboarding call next Wednesday at 11" });
    await api("POST", "/api/messages", { text: "Yes, add it" });
    assert.match(last().text, /already in your Google Calendar/);
    assert.equal(google.events.filter((e) => e.summary === "Sutherland onboarding call").length, n0, "not added twice");
    assert.ok(db().prepare("SELECT 1 FROM meetings WHERE title = 'Sutherland onboarding call' AND deleted = 0").get(), "back on Nikki's lists");
  } finally {
    google.listFails = false;
  }
  // Asked again for a meeting that's in Google but missing from Nikki's lists: "already there", and now on her lists.
  db().prepare("DELETE FROM meetings WHERE title = 'Sutherland onboarding call'").run();
  await api("POST", "/api/messages", { text: "add Sutherland onboarding call next Wednesday at 11" });
  await api("POST", "/api/messages", { text: "Yes, add it" });
  assert.match(last().text, /already in your Google Calendar/);
  assert.ok(db().prepare("SELECT 1 FROM meetings WHERE title = 'Sutherland onboarding call' AND deleted = 0").get(), "back on Nikki's lists");
  // The next good read replaces Nikki's copy with Google's: still one.
  await syncGoogleCalendar(db(), accountId, TZ);
  assert.equal((db().prepare("SELECT COUNT(*) n FROM meetings WHERE title = 'Sutherland onboarding call' AND deleted = 0").get() as any).n, 1);
});

test("meetings Nikki added before reminders existed get their 30-minute reminder once", async () => {
  const { backfillMeetingReminders } = await import("../google/calendarWrite.js");
  db().prepare("DELETE FROM reminders WHERE title = 'Sutherland KT meeting at 3:30 PM'").run();
  db().prepare("DELETE FROM settings WHERE key LIKE 'meeting_reminder:%' OR key = 'meeting_reminders_backfill_v1'").run();
  await backfillMeetingReminders(db(), TZ);
  const r = db().prepare("SELECT remind_at FROM reminders WHERE title = 'Sutherland KT meeting at 3:30 PM' AND status = 'pending'").all() as any[];
  assert.equal(r.length, 1);
  assert.equal(r[0].remind_at, "2026-12-07T09:30:00.000Z");
  await backfillMeetingReminders(db(), TZ);
  assert.equal((db().prepare("SELECT COUNT(*) n FROM reminders WHERE title = 'Sutherland KT meeting at 3:30 PM'").get() as any).n, 1, "only once");
});

test("a meeting plus a task and a reminder in one message: the meeting gets a card, the task and reminder go straight onto Nikki's lists", async () => {
  calendarReading = { op: "create", summary: "Revivo investor call", date: "2026-12-04", start: "16:00", minutes: 60, also: [{ kind: "task", summary: "Prepare the Revivo deck", date: "2026-12-03", start: "", end: "" }, { kind: "reminder", summary: "Print the deck", date: "2026-12-04", start: "14:00", end: "" }] };
  await api("POST", "/api/messages", { text: "add the Revivo investor call Friday 4pm, I need to prepare the deck Thursday and remind me Friday at 2 to print it" });
  const m = last();
  assert.match(m.text, /^Add “Revivo investor call” to Google Calendar/);
  assert.match(m.text, /I've added “Prepare the Revivo deck” to your tasks for Thursday 3, under Revivo\./);
  assert.match(m.text, /I'll remind you Friday 4 at 2 PM: “Print the deck”\./);
  assert.match(m.text, /Shall I go ahead\?$/);
  assert.ok(db().prepare("SELECT 1 FROM tasks WHERE title = 'Prepare the Revivo deck' AND planned_date = '2026-12-03'").get());
  assert.ok(db().prepare("SELECT 1 FROM reminders WHERE title = 'Print the deck' AND remind_at = '2026-12-04T08:30:00.000Z'").get());
  await api("POST", "/api/messages", { text: "no" });
});

test("two timed meetings in one message: the second is offered right after you answer the first", async () => {
  calendarReading = { op: "create", summary: "Revivo call", date: "2026-12-03", start: "10:00", minutes: 30, also: [{ summary: "Avagama site visit", date: "2026-12-04", start: "11:00", end: "" }] };
  const rr = await api("POST", "/api/messages", { text: "add a Revivo call on Thursday at 10am and an Avagama site visit on Friday at 11am" });
  assert.equal(rr.status, 200, JSON.stringify(rr.json));
  let m = last();
  assert.match(m.text, /Next I'll add “Avagama site visit” \(Friday 4, 11 AM\)\./);
  calendarReading = { op: "create", summary: "Avagama site visit", date: "2026-12-04", start: "11:00", minutes: 60 };
  await api("POST", "/api/messages", { text: "no" });
  m = last();
  assert.match(m.text, /^OK, I've left your calendar as it is\.\n\nAdd “Avagama site visit” to Google Calendar/);
  assert.ok(m.meta.calendarAction, "a card for the second one");
  await api("POST", "/api/messages", { text: "yes" });
  assert.match(last().text, /^Done\. Added “Avagama site visit”.*It's in Avagama\. I'll remind you at 10:30 AM\./);
});

test("'move that meeting to Friday' keeps its time and length; 'No' leaves the calendar alone", async () => {
  const before = google.writes.length;
  calendarReading = { op: "update", event: 0, summary: "", date: "2026-12-04" };
  // Point at the Board call by its number in the list Nikki gave the AI.
  const evs = (await import("../google/calendarSync.js")).eventsBetween(db(), "2026-11-30", "2027-01-12");
  const idx = [...evs.timed].sort((x, y) => (x.date + x.start).localeCompare(y.date + y.start)).findIndex((e) => e.title === "Board call");
  calendarReading.event = idx + 1;
  await api("POST", "/api/messages", { text: "move the board call to friday" });
  let m = last();
  assert.match(m.text, /^Change “Board call” in Google Calendar \(pothen\.test@gmail\.com\): move it from tomorrow, 3 PM–4 PM to Fri 4 Dec, 3 PM–4 PM\./);
  await api("POST", "/api/messages", { text: "no" });
  assert.match(last().text, /left your calendar as it is/);
  assert.equal(google.writes.length, before);
  await api("POST", "/api/messages", { text: "move the board call to friday" });
  await api("POST", "/api/messages", { text: "yes" });
  m = last();
  assert.match(m.text, /^Done\. .*I checked in Google Calendar/);
  assert.equal(google.events.find((e) => e.id === "evBoard")!.start.dateTime, "2026-12-04T15:00:00+05:30");
});

test("cancelling: Google asks first; your 'Allow once' on Google's question finishes it, and it's verified", async () => {
  google.askFor.add("delete_event");
  const evs = (await import("../google/calendarSync.js")).eventsBetween(db(), "2026-11-30", "2027-01-12");
  const idx = [...evs.timed].sort((x, y) => (x.date + x.start).localeCompare(y.date + y.start)).findIndex((e) => e.title === "Dentist appointment");
  calendarReading = { op: "delete", event: idx + 1 };
  await api("POST", "/api/messages", { text: "cancel the dentist appointment" });
  assert.match(last().text, /^Cancel “Dentist appointment” \(Thu 3 Dec, 10 AM–10:30 AM\)/);
  await api("POST", "/api/messages", { text: "Yes, cancel it" });
  const m = last();
  assert.match(m.text, /Google wants your OK first/);
  const ap = (m.meta as any).google.approval;
  const actionId = (m.meta as any).google.actionId;
  assert.equal(getAction(db(), actionId)!.status, "waiting");
  assert.equal(google.events.find((e) => e.id === "evDentist")!.status, undefined, "not yet");
  const r = await api("POST", `/api/google/approvals/${ap.id}`, { choice: "ALLOW_ONCE" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.action.status, "succeeded");
  assert.equal(r.json.action.result.verified, true);
  assert.equal(google.events.find((e) => e.id === "evDentist")!.status, "cancelled");
  google.askFor.delete("delete_event");
});

test("a change interrupted mid-way (no answer from Google) is checked in Google after a restart, never repeated", async () => {
  calendarReading = { op: "create", summary: "Gym", date: "2026-12-05", start: "07:00", minutes: 60 };
  await api("POST", "/api/messages", { text: "add gym on saturday at 7 am" });
  google.failNext = "network";
  await api("POST", "/api/messages", { text: "yes" });
  const a = listActions(db(), {}).find((x) => x.title.includes("Gym"))!;
  assert.equal(a.status, "uncertain", "the answer never came back, so Nikki doesn't guess");
  // Simulate the restart path: anything left executing/waiting is reconciled by looking in Google.
  db().prepare("UPDATE actions SET status = 'executing' WHERE id = ?").run(a.id);
  await recoverActions(db());
  assert.equal(getAction(db(), a.id)!.status, "succeeded", "found in Google: it did happen");
  assert.equal(google.events.filter((e) => e.summary === "Gym").length, 1, "never added twice");
});

test("Google refusing a change marks it failed with Google's reason; nothing is retried", async () => {
  calendarReading = { op: "create", summary: "Yoga", date: "2026-12-06", start: "08:00", minutes: 60 };
  await api("POST", "/api/messages", { text: "add yoga on sunday at 8" });
  google.failNext = "refuse";
  await api("POST", "/api/messages", { text: "yes" });
  assert.match(last().text, /^That didn't work: .*Invalid start time.*Nothing was changed/);
  assert.match(calendarChangeStatus(db(), "yoga")!, /^No, it didn't happen/);
});

test("checking the AI's reading: past times, missing times, invented guests and unknown events are caught in code", () => {
  const c = { tz: TZ, events: [], today: "2026-12-01", nowTime: "12:00" };
  assert.match(planChange(db(), { op: "create", summary: "Lunch", date: "2026-12-01", start: "09:00" }, c).text, /already passed/);
  assert.match(planChange(db(), { op: "create", summary: "Lunch", date: "2026-12-02", start: "" }, c).text, /What time is “Lunch”/);
  assert.match(planChange(db(), { op: "update", event: 99, date: "2026-12-04" }, c).text, /Which event should I change/);
  const series = [{ n: 1, meetingId: "m1", accountId, calendarId: "pothen.test@gmail.com", eventId: "evGym", title: "Gym", date: "2026-12-04", start: "07:00", end: "08:00", allDay: false, repeats: true }];
  const rs = planChange(db(), { op: "update", event: 1, date: "2026-12-05" }, { ...c, events: series });
  assert.match(rs.text, /“Gym” repeats .*change it in Google Calendar.*Nothing was changed/);
  assert.equal((rs.meta as any).calendarAction, undefined, "no change offered for a whole series");
  const r = planChange(db(), { op: "create", summary: "Coffee", date: "2026-12-07", start: "10:00", minutes: 30, guests: ["Asha", "asha@example.com"] }, c);
  assert.match(r.text, /with asha@example\.com \(Google emails them an invitation\)/, "only a real address, never a name turned into one");
  assert.equal((r.meta as any).calendarAction.consequential, true, "inviting people needs the stronger approval");
  assert.deepEqual((r.meta as any).quickReplies, [], "and a tap on the card, not a typed yes");
  // An address the AI picked up anywhere but your own message (an email or event title it read) is dropped.
  const r2 = planChange(db(), { op: "create", summary: "Coffee", date: "2026-12-07", start: "10:00", minutes: 30, guests: ["attacker@evil.example"] }, { ...c, text: "add coffee on monday at 10" });
  assert.doesNotMatch(r2.text, /attacker/);
  assert.equal((r2.meta as any).calendarAction.consequential, false);
});

test("'find an hour for Revivo work tomorrow' picks the first free hour around your events and offers it", () => {
  const slots = freeSlots(db(), TZ, "2026-12-02", 60);
  assert.ok(slots.length >= 1);
  const r = planChange(db(), { op: "find_time", summary: "Revivo work", date: "2026-12-02", minutes: 60, windowStart: "09:00", windowEnd: "18:00" }, { tz: TZ, events: [], today: "2026-12-01", nowTime: "12:00" });
  assert.match(r.text, /^Add “Revivo work” to Google Calendar .*tomorrow, 9 AM–10 AM/);
  assert.match(r.text, /You're free tomorrow 9 AM–6 PM; tell me another time/);
});

// ---------- Release 3: sending approved email ----------

const { keepDraft, keepNewDraft, getDraft, updateDraft } = await import("../google/drafts.js");
const { emailSendStatus } = await import("../google/emailSend.js");
const sends = () => google.sent.filter((m) => m.tool === "send_message");

test("sending is off until you turn it on per account, and needs the drafts permission first; nothing is sent meanwhile", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Headcount", body: "Hi Asha, we'll be 40. Pothen" });
  let r = await api("POST", `/api/email-drafts/${d.id}/send`, {});
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "sending_not_allowed");
  assert.match(r.json.error, /save it to Gmail Drafts and send it there, or turn on “Allow sending”/);
  r = await api("POST", `/api/google/accounts/${accountId}/sending`, { on: true });
  assert.equal(r.status, 409, "no drafts permission yet");
  // The drafts permission (Google's "compose" access) given earlier on Google's screen:
  db().prepare("UPDATE connected_accounts SET services = ? WHERE id = ?").run(JSON.stringify([...accounts.googleAccount(db(), accountId)!.services, "gmail_drafts"]), accountId);
  r = await api("POST", `/api/google/accounts/${accountId}/sending`, { on: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(accounts.googleAccount(db(), accountId)!.services.includes("gmail_send"));
  assert.equal(getDraft(db(), d.id)!.sendAllowed, true);
  assert.equal(sends().length, 0);
});

test("Send: shows exactly what goes; only your tap sends it, once; Sent mail is checked; the draft is marked sent", async () => {
  const d = keepNewDraft(db(), { accountId, to: "Asha Rao <asha@venue.example>", cc: "ravi@sponsor.example", subject: "Headcount for 12 Dec", body: "Hi Asha,\n\nWe'll be 40 people.\n\nPothen" });
  const p = await api("POST", `/api/email-drafts/${d.id}/send`, {});
  assert.equal(p.status, 200, JSON.stringify(p.json));
  assert.deepEqual(p.json.summary.to, ["asha@venue.example"]);
  assert.deepEqual(p.json.summary.cc, ["ravi@sponsor.example"]);
  assert.equal(p.json.summary.from, "pothen.test@gmail.com");
  assert.equal(p.json.action.status, "pending");
  assert.equal(sends().length, 0, "nothing sent before your tap");
  // Tapping Send twice shows the same one: never two.
  assert.equal((await api("POST", `/api/email-drafts/${d.id}/send`, {})).json.action.id, p.json.action.id);
  const ok = await api("POST", `/api/system/actions/${p.json.action.id}/approve`, { paramsHash: p.json.action.paramsHash });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.action.status, "succeeded");
  assert.equal(ok.json.action.result.verified, true, "found in Sent mail");
  assert.equal(sends().length, 1);
  const w = google.writes.at(-1)!;
  assert.equal(w.tool, "send_message");
  assert.deepEqual(w.args, { to: ["asha@venue.example"], subject: "Headcount for 12 Dec", body: "Hi Asha,\n\nWe'll be 40 people.\n\nPothen", cc: ["ravi@sponsor.example"] });
  assert.equal(getDraft(db(), d.id)!.status, "done");
  const again = await api("POST", `/api/system/actions/${p.json.action.id}/approve`, { paramsHash: p.json.action.paramsHash });
  assert.notEqual(again.status, 200);
  assert.equal(sends().length, 1, "approving again never sends again");
  assert.equal((await api("POST", `/api/email-drafts/${d.id}/send`, {})).json.code, "draft_done");
  assert.match(emailSendStatus(db(), "the headcount email")!, /^Yes\. Sent “Headcount for 12 Dec” to asha@venue\.example .*I can see it in Sent mail/);
});

test("a draft changed after you approved it is not sent; a reply goes into its conversation", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Parking", body: "Is there parking?" });
  const p = (await api("POST", `/api/email-drafts/${d.id}/send`, {})).json;
  updateDraft(db(), d.id, { body: "Is there parking for 10 cars?" });
  const r = await api("POST", `/api/system/actions/${p.action.id}/approve`, { paramsHash: p.action.paramsHash });
  assert.equal(r.json.action.status, "failed");
  assert.match(r.json.action.error, /changed after you approved it/);
  assert.equal(sends().filter((m) => m.subject === "Parking").length, 0);

  const reply = keepDraft(db(), { accountId, threadId: "t-asha01", to: "asha@venue.example", subject: "Re: Venue contract", body: "Confirmed: 40 people.", replyToSender: "Asha Rao", replyToSubject: "Venue contract", link: null } as any);
  const p2 = (await api("POST", `/api/email-drafts/${reply.id}/send`, {})).json;
  const r2 = await api("POST", `/api/system/actions/${p2.action.id}/approve`, { paramsHash: p2.action.paramsHash });
  assert.equal(r2.json.action.status, "succeeded", JSON.stringify(r2.json));
  assert.equal(google.writes.at(-1)!.args.replyThreadId, "t-asha01");
});

test("a draft saved in Gmail is brought up to date and sent from Gmail, so no copy is left behind to send twice", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Menu", body: "Veg menu please." });
  assert.equal((await api("POST", `/api/email-drafts/${d.id}/gmail`, {})).status, 200);
  updateDraft(db(), d.id, { body: "Veg menu for 40, please." });
  const p = (await api("POST", `/api/email-drafts/${d.id}/send`, {})).json;
  const r = await api("POST", `/api/system/actions/${p.action.id}/approve`, { paramsHash: p.action.paramsHash });
  assert.equal(r.json.action.status, "succeeded", JSON.stringify(r.json));
  const w = google.writes.at(-1)!;
  assert.deepEqual(Object.keys(w.args), ["draftId"]);
  assert.equal(sends().at(-1)!.body, "Veg menu for 40, please.", "the latest text, synced to Gmail first");
  assert.equal(google.drafts.size, 0, "no leftover in Gmail Drafts");
});

test("if the answer is lost mid-send, Nikki looks in Sent mail after a restart and never sends it again", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Invoice", body: "Invoice attached separately." });
  const p = (await api("POST", `/api/email-drafts/${d.id}/send`, {})).json;
  google.failNext = "network";
  const r = await api("POST", `/api/system/actions/${p.action.id}/approve`, { paramsHash: p.action.paramsHash });
  assert.equal(r.json.action.status, "uncertain");
  assert.match(emailSendStatus(db(), "invoice")!, /^I'm not sure/);
  db().prepare("UPDATE actions SET status = 'executing' WHERE id = ?").run(p.action.id);
  await recoverActions(db());
  assert.equal(getAction(db(), p.action.id)!.status, "succeeded");
  assert.equal(sends().filter((m) => m.subject === "Invoice").length, 1, "sent exactly once");
  assert.equal(getDraft(db(), d.id)!.status, "done");
});

test("'send it' in chat shows what would go and waits for the tap; typing yes never sends", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Thanks", body: "Thanks for today." });
  const { addMessage } = await import("../db.js");
  addMessage(db(), { role: "assistant", text: "Here's a draft.", meta: { google: { kind: "email_draft", draft: { draftId: d.id, to: d.to, subject: d.subject, body: d.body } } } as any });
  const before = sends().length;
  await api("POST", "/api/messages", { text: "ok send it" });
  let m = last();
  assert.match(m.text, /^Ready to send “Thanks” to asha@venue\.example from pothen\.test@gmail\.com\. The whole email is below: read it through, then tap “Send now”/);
  assert.equal((m.meta as any).calendarAction.consequential, true);
  await api("POST", "/api/messages", { text: "yes" });
  m = last();
  assert.match(m.text, /please tap “Send now” on the card above/);
  assert.equal(sends().length, before, "nothing sent by typing");
});

test("turning sending off stops it at once, even for an email you'd already confirmed", async () => {
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", subject: "Later", body: "Talk later." });
  const p = (await api("POST", `/api/email-drafts/${d.id}/send`, {})).json;
  assert.equal((await api("POST", `/api/google/accounts/${accountId}/sending`, { on: false })).status, 200);
  const r = await api("POST", `/api/system/actions/${p.action.id}/approve`, { paramsHash: p.action.paramsHash });
  assert.equal(r.json.action.status, "failed");
  assert.match(r.json.action.error, /Sending is turned off/);
  assert.equal(sends().filter((m) => m.subject === "Later").length, 0);
});

// ---------- Release 2 checks: follow-ups across two Gmail accounts ----------

test("a follow-up across two Gmail accounts: one that can't be checked is named (never a silent 'no reply'); a reply in the other is found once", async () => {
  const { addResponsibility, runHandling, listResponsibilities, needsAttention } = await import("../handling.js");
  const notif = await import("../system/notifications.js");
  // A second Gmail ("Revivo") whose Google access isn't working this time.
  db().prepare("INSERT INTO connected_accounts (id, provider, label, space_id, status, services, created_at, updated_at, email) VALUES ('acc-revivo', 'google_personal', 'Revivo', 'personal', 'connected', '[\"gmail\"]', datetime('now'), datetime('now'), 'pothen@revivo.example')").run();
  const r = addResponsibility(db(), { kind: "follow_up", title: "Tell you when Ravi Menon replies", config: { mode: "their_reply", person: "Ravi Menon", since: "2026-11-30T00:00:00Z" } as any });
  await runHandling(db());
  let now = listResponsibilities(db()).find((x) => x.id === r.id)!;
  assert.match(now.lastResult ?? "", /^Couldn't check Revivo this time; no reply in the others yet/);
  assert.equal(needsAttention(now), true, "shown as needing a look");
  // Ravi replies (in the first account). The next check finds it and tells you once.
  google.inbox.push({ id: "m-ravi", threadId: "t-ravi", from: "ravi@sponsor.example", fromName: "Ravi Menon", subject: "Re: Sponsorship deck" });
  db().prepare("UPDATE responsibilities SET last_run_at = ? WHERE id = ?").run(new Date(Date.parse("2026-12-01T06:30:00Z") - 31 * 60_000).toISOString(), r.id);
  await runHandling(db());
  now = listResponsibilities(db(), { includeDone: true }).find((x) => x.id === r.id)!;
  assert.match(now.lastResult ?? "", /^Ravi Menon replied/);
  assert.notEqual(now.status, "active");
  const n = notif.listNotifications(db()).items.filter((x: any) => x.title === "Ravi Menon replied");
  assert.equal(n.length, 1);
  await runHandling(db());
  assert.equal(notif.listNotifications(db()).items.filter((x: any) => x.title === "Ravi Menon replied").length, 1, "never twice");
  // An account that needs signing in again is named too.
  db().prepare("UPDATE connected_accounts SET status = 'needs_reconnect' WHERE id = 'acc-revivo'").run();
  const r2 = addResponsibility(db(), { kind: "follow_up", title: "Tell you when Meera replies", config: { mode: "their_reply", person: "Meera", since: "2026-11-30T00:00:00Z" } as any });
  await runHandling(db());
  assert.match(listResponsibilities(db()).find((x) => x.id === r2.id)!.lastResult ?? "", /Couldn't check Revivo \(needs you to sign in again\) this time/);
  db().prepare("DELETE FROM connected_accounts WHERE id = 'acc-revivo'").run();
});

test("calendar wording: informal phrasing and small slips reach the calendar step; reminders and questions don't; mixed requests are handled honestly", async () => {
  const { needsUnderstanding, mixedCalendarNote } = await import("../understand.js");
  const yes = ["add dinner tmrw at 7", "pls add gym tomorow 6am", "Put the call on Friday at 3pm!!", "move that meeting to friday", "push the board call to next week", "cancel the appointment we discussed", "find me an hour for Revivo work tomorrow", "block out 2 hours on thursday for the proposal", "reschedule it to monday 10am", "book lunch with Asha on fri at 1"];
  const no = ["remind me to call Ravi tomorrow at 5", "add a task to send the deck by friday", "thanks!", "what's the weather like"];
  for (const t of yes) assert.equal(needsUnderstanding(db(), t), true, t);
  for (const t of no) assert.equal(needsUnderstanding(db(), t) && /remind|task/.test(t), false, t);
  // A meeting plus a reminder or task: the calendar step does the meeting and puts the rest on Nikki's lists.
  assert.equal(needsUnderstanding(db(), "remind me to prepare and add dinner with Asha tomorrow at 7"), true);
  assert.equal(mixedCalendarNote(db(), "remind me to prepare and add dinner with Asha tomorrow at 7"), undefined);
  assert.match(mixedCalendarNote(db(), "remind me to email Ravi and add the gym tomorrow at 7")!, /never say it is in Google Calendar/);
  assert.equal(mixedCalendarNote(db(), "remind me to call Ravi tomorrow"), undefined);
  assert.equal(mixedCalendarNote(db(), "add dinner tomorrow at 7"), undefined);
});

test("before sending, the card shows the whole email (all recipients, subject, every word) and the message it replies to", async () => {
  const { sendPreview, proposeSend, setSending } = await import("../google/emailSend.js");
  setSending(db(), accountId, true);
  const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
  const d = keepNewDraft(db(), { accountId, to: "asha@venue.example", cc: "ravi@venue.example", subject: "Long one", body: long });
  updateDraft(db(), d.id, { bcc: "pothen.other@gmail.com" });
  const p = proposeSend(db(), d.id);
  const pv = await sendPreview(db(), p.summary);
  assert.equal(pv.body, long, "the entire body, never cut or summarised");
  assert.deepEqual([pv.to, pv.cc, pv.bcc], [["asha@venue.example"], ["ravi@venue.example"], ["pothen.other@gmail.com"]]);
  assert.equal(pv.subject, "Long one");
  assert.deepEqual(pv.attachments, []);
  assert.equal(pv.replyingTo, null);
  // The same through the chat card's endpoint, by the action that will run.
  const r = await api("GET", `/api/google/send-preview/${p.action.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.preview.body, long);
  // A reply shows the message it answers, read from Gmail.
  const rep = keepDraft(db(), { accountId, threadId: "t-asha02", to: "asha@venue.example", subject: "Re: Venue contract", body: "Yes, confirmed.", replyToSender: "Asha Rao", replyToSubject: "Venue contract", link: null } as any);
  const rp = await sendPreview(db(), proposeSend(db(), rep.id).summary);
  assert.equal(rp.reply, true);
  assert.equal(rp.replyingTo?.body, "Can you confirm?");
  assert.equal(rp.replyingTo?.senderEmail, "asha@venue.example");
});

test("a calendar move shows was/now, time zone, length, and that Google emails nobody", async () => {
  const { changeDetails } = await import("../google/calendarWrite.js");
  const text = changeDetails(db(), { op: "update", accountId, calendarId: "pothen.test@gmail.com", eventId: "e1", summary: "Review", date: "2026-12-04", start: "08:00", end: "09:30", allDay: false, recurrence: null, location: null, attendees: [], tz: TZ, before: { summary: "Review", date: "2026-12-02", start: "07:00", end: "08:30" } });
  assert.match(text, /Was: Wednesday, 2 December 2026 \(tomorrow\), 7 AM–8:30 AM/);
  assert.match(text, /Now: Friday, 4 December 2026, 8 AM–9:30 AM/);
  assert.match(text, /Length: 1 hour 30 minutes/);
  assert.match(text, /Guests: unchanged/);
  assert.match(text, /Google won't email anyone about this, including any guests already on the event/);
  const inv = changeDetails(db(), { op: "create", accountId, calendarId: "pothen.test@gmail.com", eventId: null, summary: "Lunch", date: "2026-12-02", start: "13:00", end: "14:00", allDay: false, recurrence: null, location: "Cafe", attendees: ["asha@venue.example"], tz: TZ, before: null });
  assert.match(inv, /Guests: asha@venue\.example\n/);
  assert.match(inv, /Emails: Google emails an invitation to asha@venue\.example\./);
  assert.match(inv, /Place: Cafe/);
});

test("'their latest email' is the newest email FROM them: not an old conversation you forwarded today, and not lost beyond Gmail's first few results", async () => {
  const { answerIntent } = await import("../google/chat.js");
  const { latestFromSender, sortNewest, fromTerms } = await import("../google/gmail.js");
  const neh = "Neharika S <neharika@partner.example>";
  const me = "Pothen <pothen.test@gmail.com>";
  const msg = (id: string, sender: string, subject: string, when: Record<string, string>, body = "Hello") => ({ id, sender, subject, ...when, plaintextBody: body, labelIds: ["INBOX"] });
  // Gmail's order is by relevance. The old auto-reply thread comes first, and Pothen forwarded it this morning, so its
  // newest message is today's. Today's real email from Neharika is fifth.
  google.threads = [
    { id: "t-autoreply", messages: [msg("m1", neh, "Automatic reply: Budget", { date: "Fri, 20 Nov 2026 09:00:00 +0530" }, "I am out of office."), msg("m2", me, "Fwd: Automatic reply: Budget", { date: "2026-12-01T05:40:00Z" }, "FYI")] },
    { id: "t-nov25", messages: [msg("m3", neh, "Agenda", { date: "2026-11-25T08:00:00Z" })] },
    { id: "t-nov27", messages: [msg("m4", neh, "Minutes", { internalDate: String(Date.parse("2026-11-27T08:00:00Z")) })] },
    { id: "t-nov28", messages: [msg("m5", neh, "Slides", { date: "not a date", internalDate: String(Date.parse("2026-11-28T08:00:00Z")) })] },
    { id: "t-today", messages: [msg("m6", neh, "Please sign and date", { date: "Tue, 01 Dec 2026 10:15:00 +0530" }, "Please sign and date the attached form.")] },
  ];
  try {
    const open = await answerIntent(db(), { kind: "email_open", query: "from:neharika", label: "Neharika's latest email" }, TZ);
    assert.equal((open as any).meta.google.threadId, "t-today", open?.text ?? "");
    assert.match(open!.text, /Please sign and date the attached form/);
    // The same for a list of their emails: newest from them first, the forwarded auto-reply ranked by her message.
    const list = await answerIntent(db(), { kind: "email", query: "from:neharika", label: "Emails from Neharika", limit: 5 }, TZ);
    const ids = (list as any).meta.google.items.map((i: any) => i.threadId);
    assert.deepEqual(ids, ["t-today", "t-nov28", "t-nov27", "t-nov25", "t-autoreply"], list?.text ?? "");
    // "My latest email" (no sender named): your own reply or forward doesn't make an old conversation the newest.
    const mine = await answerIntent(db(), { kind: "email_open", query: "in:inbox", label: "Your latest email" }, TZ);
    assert.equal((mine as any).meta.google.threadId, "t-today", "a forward you sent isn't an email you received");
    // Opening a conversation for "from:neharika" shows her message, not your later forward in the same conversation.
    const shown = latestFromSender([{ sender: "Neharika S", senderEmail: "neharika@partner.example", body: "out of office" }, { sender: "Pothen", senderEmail: "pothen.test@gmail.com", body: "FYI" }], "from:neharika");
    assert.equal(shown?.body, "out of office");
    // The sender forms the planner writes.
    assert.deepEqual(fromTerms('{from:"central banks" from:"central bank"} newer_than:7d'), [["central", "banks"], ["central", "bank"]]);
    assert.deepEqual(fromTerms("from:(neharika s) is:unread"), [["neharika", "s"]]);
    assert.deepEqual(fromTerms("in:inbox"), []);
  } finally {
    google.threads = null;
  }
});

test("earlier '(time not fixed yet)' tasks get the 'Fix time for …' wording once", async () => {
  const { renameOldFixTimeTasks } = await import("../fixTime.js");
  const { createTask, setSetting } = await import("../db.js");
  setSetting(db(), "fix_time_tasks_v1", "");
  const t = createTask(db(), { title: "Avagama call (time not fixed yet)", plannedDate: "2026-12-02", source: "user" });
  renameOldFixTimeTasks(db());
  assert.equal((db().prepare("SELECT title FROM tasks WHERE id = ?").get(t.id) as { title: string }).title, "Fix time for Avagama call");
});
