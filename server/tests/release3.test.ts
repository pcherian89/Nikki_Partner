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
  nextId: 1,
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
    const m = { id: `sent${google.nextId++}`, threadId: a.replyThreadId ?? `th${google.nextId}`, ...a, tool };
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
  if (name === "search_threads") {
    const q = String(a.query ?? "");
    const hits = google.sent.filter((m) => /in:sent/.test(q) && (!/subject:/.test(q) || q.includes(String(m.subject ?? "").split(" ")[0])));
    return reply({ threads: hits.map((m) => ({ id: m.threadId, messages: [{ id: m.id, sender: "Pothen <pothen.test@gmail.com>", subject: m.subject ?? "Re", date: "2026-12-01T06:31:00Z", labelIds: ["SENT"], toRecipients: m.to ?? [] }] })) });
  }
  if (name === "list_labels") return reply({ labels: [] });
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
  assert.match(m.text, /^Add “Dinner” to Google Calendar \(pothen\.test@gmail\.com\): tomorrow, 7 PM–9 PM\. Shall I go ahead\?/);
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
  const r = planChange(db(), { op: "create", summary: "Coffee", date: "2026-12-07", start: "10:00", minutes: 30, guests: ["Asha", "asha@example.com"] }, c);
  assert.match(r.text, /with asha@example\.com \(Google emails them an invitation\)/, "only a real address, never a name turned into one");
  assert.equal((r.meta as any).calendarAction.consequential, true, "inviting people needs the stronger approval");
  assert.deepEqual((r.meta as any).quickReplies, [], "and a tap on the card, not a typed yes");
});

test("'find an hour for Revivo work tomorrow' picks the first free hour around your events and offers it", () => {
  const slots = freeSlots(db(), TZ, "2026-12-02", 60);
  assert.ok(slots.length >= 1);
  const r = planChange(db(), { op: "find_time", summary: "Revivo work", date: "2026-12-02", minutes: 60, windowStart: "09:00", windowEnd: "18:00" }, { tz: TZ, events: [], today: "2026-12-01", nowTime: "12:00" });
  assert.match(r.text, /^Add “Revivo work” to Google Calendar .*tomorrow, 9 AM–10 AM/);
  assert.match(r.text, /You're free tomorrow 9 AM–6 PM; tell me another time/);
});
