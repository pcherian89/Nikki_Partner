import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-sched-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-10-21T08:00:00Z"; // 09:00 in London (BST)

const { app } = await import("../index.js");
const { setProvider } = await import("../provider/index.js");
const { getDb, wipe, closeAll } = await import("../db.js");
const { tickReminders } = await import("../reminders.js");
const { setPushSender, deliverByPush } = await import("../push.js");

const TZ = "Europe/London";
let server: Server;
let base = "";
let rid = 0;
const at = (iso: string) => (process.env.NIKKI_FAKE_NOW = iso);
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  wipe(getDb("personal"));
  setProvider(null);
  at("2026-10-21T08:00:00Z");
});

async function api(method: string, url: string, body?: unknown, client = "dev-a") {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", "x-workspace": "personal", "x-timezone": TZ, "x-client-id": client },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}
const state = async () => (await api("GET", "/api/state")).json.state;
const db = () => getDb("personal");
const blank = { questions: [], quick_replies: [], captured_items: [], task_updates: [], actions: [], meetings: [], context_updates: [], plan: null };
const fakeReply = (over: Record<string, unknown>) => setProvider({ name: "fake", model: "fake", generate: async () => ({ model: "fake", text: JSON.stringify({ ...blank, message: "ok", ...over }) }) });
const chat = (text: string) => api("POST", "/api/messages", { text, kind: "chat", clientRequestId: `req-${++rid}-xxxxxxxx` });
const cap = (title: string, area = "") => ({ ref: "n1", kind: "action", title, notes: "", estimate_minutes: 0, deadline: "", deadline_time: "", planned_date: "", priority: "normal", optional: false, project: "", area, duplicate_of: "" });

const act = (type: string, over: Record<string, unknown> = {}) => ({ type, task_id: "", minutes: 0, from: "", to: "", date: "", time: "", priority: "", flag: false, ...over });

const recall = async () => (await state()).messages.at(-1);
const receiptText = (msg: any) => JSON.stringify(msg.meta);

test("'every Mon, Wed and Fri, fitness class at 5': all sessions saved under Fitness, each with a reminder, and the receipt lists them from the records", async () => {
  // Wednesday 21 Oct 2026, 09:00 London. Sessions today (Wed), Fri 23, Mon 26, Wed 28.
  const s = (date: string) => ({ date, title: "Fitness class – Jahnvi Ma'am", start: "17:00", end: "18:00", area: "fitness" });
  fakeReply({ message: "Added.", meetings: [s("2026-10-21"), s("2026-10-23"), s("2026-10-26"), s("2026-10-28")] });
  await chat("Every Monday Wednesday and Friday take fitness class for Jahnvi Ma'am at 5 pm");
  const ms = db().prepare("SELECT id, date FROM meetings WHERE title LIKE 'Fitness class%' ORDER BY date").all() as { id: string; date: string }[];
  // "Every Monday, Wednesday and Friday" repeats: Nikki keeps four weeks of sessions, not just the four the AI listed.
  assert.equal(ms.length, 12);
  assert.deepEqual(ms.slice(0, 5).map((m) => m.date), ["2026-10-21", "2026-10-23", "2026-10-26", "2026-10-28", "2026-10-30"]);
  const st = await state();
  for (const m of ms) assert.equal(st.itemAreas[`meeting:${m.id}`], "fitness", `session ${m.date} under Coaching`);
  // A reminder 30 minutes before each session within the next two days: today and Friday.
  const rems = db().prepare("SELECT title, remind_at FROM reminders WHERE source = 'nikki' AND status = 'pending' ORDER BY remind_at").all() as { title: string; remind_at: string }[];
  assert.deepEqual(rems.map((r) => r.remind_at), ["2026-10-21T15:30:00.000Z", "2026-10-23T15:30:00.000Z"]);
  assert.match(rems[0].title, /Fitness class – Jahnvi Ma'am at 5 PM/);
  const msg = await recall();
  assert.match(receiptText(msg), /Added “Fitness class – Jahnvi Ma'am” on October 21, 23, 26 and 28, 5 PM–6 PM under Coaching/);
  // The Home button for Fitness counts this week's sessions.
  const { areaSummaries } = await import("../areas.js");
  assert.equal(areaSummaries(db(), TZ, "2026-10-21", []).areas.find((a) => a.id === "fitness")!.meetingsWeek, 3);
  assert.equal(areaSummaries(db(), TZ, "2026-10-21", []).areas.find((a) => a.id === "fitness")!.remindersWeek, 0, "a meeting's heads-up isn't counted twice");
  fakeReply({ message: "On it.", actions: [act("create_reminder", { title: "Buy resistance bands", date: "2026-10-22", time: "10:00", area: "fitness" })] });
  await chat("remind me tomorrow at 10 to buy resistance bands for coaching");
  assert.equal(areaSummaries(db(), TZ, "2026-10-21", []).areas.find((a) => a.id === "fitness")!.remindersWeek, 1, "a reminder of its own counts");

  // "Class ends at 5:45": every session changes, and today's reminder stays at 4:30.
  fakeReply({ message: "On it.", actions: ms.map((m) => act("update_meeting", { meeting_id: m.id, to: "17:45" })) });
  await chat("Class ends at 5:45");
  const ends = db().prepare("SELECT DISTINCT end FROM meetings WHERE title LIKE 'Fitness class%'").all() as { end: string }[];
  assert.deepEqual(ends.map((e) => e.end), ["17:45"]);
  assert.match(receiptText(await recall()), /is now 5:00 PM–5:45 PM/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM reminders WHERE source = 'nikki' AND status = 'pending' AND title LIKE 'Fitness class%'").get() as { n: number }).n, 2);

  // Moving Friday's session to 6 PM moves its reminder; cancelling Monday's leaves nothing behind.
  fakeReply({ message: "On it.", actions: [act("update_meeting", { meeting_id: ms[1].id, from: "18:00", to: "18:45" })] });
  await chat("Friday's class is at 6 instead");
  const fri = db().prepare("SELECT remind_at FROM reminders WHERE source = 'nikki' AND status = 'pending' AND remind_at LIKE '2026-10-23%'").all() as { remind_at: string }[];
  assert.deepEqual(fri.map((r) => r.remind_at), ["2026-10-23T16:30:00.000Z"]);
  fakeReply({ message: "On it.", actions: [act("cancel_meeting", { meeting_id: ms[2].id })] });
  await chat("cancel Monday's class");
  assert.equal((db().prepare("SELECT deleted FROM meetings WHERE id = ?").get(ms[2].id) as { deleted: number }).deleted, 1);
});

test("calendar meetings get a reminder too; a reminder you removed is not put back; linked-calendar meetings can't be edited from chat", async () => {
  const { syncScheduleReminders } = await import("../scheduleReminders.js");
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source, feed_id) VALUES ('g1', '2026-10-21', 'Board call', '14:00', '15:00', '2026-10-21T08:00:00Z', 0, 'calendar', 'google:a:primary')").run();
  syncScheduleReminders(db(), TZ);
  const r = db().prepare("SELECT id, title FROM reminders WHERE source = 'nikki' AND status = 'pending'").all() as { id: string; title: string }[];
  assert.deepEqual(r.map((x) => x.title), ["Board call at 2 PM"]);
  db().prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ?").run(r[0].id);
  // Google gives the same meeting a new id on the next read: still not put back.
  db().prepare("UPDATE meetings SET id = 'g2' WHERE id = 'g1'").run();
  syncScheduleReminders(db(), TZ);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM reminders WHERE status = 'pending'").get() as { n: number }).n, 0);
  fakeReply({ message: "On it.", actions: [act("update_meeting", { meeting_id: "g2", to: "15:30" })] });
  await chat("board call ends 3:30");
  assert.equal((db().prepare("SELECT end FROM meetings WHERE id = 'g2'").get() as { end: string }).end, "15:00");
  assert.match(receiptText(await recall()), /linked calendar, so change it there/);
  // "I have a fitness class" is one you attend: no word match files it under Coaching.
  fakeReply({ message: "Added.", meetings: [{ date: "2026-10-22", title: "Fitness class", start: "07:00", end: "08:00", area: "" }] });
  await chat("I have a fitness class tomorrow at 7");
  const fc = db().prepare("SELECT id FROM meetings WHERE title = 'Fitness class'").get() as { id: string };
  assert.equal((await state()).itemAreas[`meeting:${fc.id}`], undefined);
  // A meeting already under way, or starting within 30 minutes, gets no late reminder.
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES ('n1', '2026-10-21', 'Quick sync', '09:15', '09:45', '2026-10-21T08:00:00Z', 0, 'manual')").run();
  assert.equal(syncScheduleReminders(db(), TZ), 0);
});

test("'put the Jahnvi classes under Coaching' files saved meetings, one action each", async () => {
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES ('c1', '2026-10-23', 'Class with Jahnvi', '17:00', '17:45', '2026-10-21T08:00:00Z', 0, 'manual')").run();
  fakeReply({ message: "On it.", actions: [act("set_area", { meeting_id: "c1", area: "fitness" })] });
  await chat("put the Jahnvi classes under Coaching");
  assert.equal((await state()).itemAreas["meeting:c1"], "fitness");
  assert.match(receiptText(await recall()), /under Coaching/);
});

test("a meeting heads-up closes by itself once the meeting starts; old ones from past days are closed once; your own reminders stay", async () => {
  const { syncScheduleReminders } = await import("../scheduleReminders.js");
  at("2026-10-21T08:00:00Z");
  // Left over from before this rule: a heads-up for Monday's class (fired, never ticked off) and your own reminder.
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES ('old', '2026-10-19', 'Class', '17:00', '17:45', '2026-10-18T08:00:00Z', 0, 'manual')").run();
  db().prepare("INSERT INTO reminders (id, title, remind_at, status, source, created_at) VALUES ('r_old', 'Class at 5 PM', '2026-10-19T15:30:00.000Z', 'due', 'nikki', '2026-10-18T08:00:00Z')").run();
  db().prepare("INSERT INTO reminders (id, title, remind_at, status, source, created_at) VALUES ('r_mine', 'Call mum', '2026-10-19T15:30:00.000Z', 'due', 'user', '2026-10-18T08:00:00Z')").run();
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES ('today', '2026-10-21', 'Class', '17:00', '17:45', '2026-10-21T08:00:00Z', 0, 'manual')").run();
  syncScheduleReminders(db(), TZ);
  const status = (id: string) => (db().prepare("SELECT status FROM reminders WHERE id = ?").get(id) as { status: string }).status;
  assert.equal(status("r_old"), "cancelled");
  assert.equal(status("r_mine"), "due");
  const heads = db().prepare("SELECT id FROM reminders WHERE title = 'Class at 5 PM' AND status = 'pending'").get() as { id: string };
  assert.ok(heads, "today's class gets its heads-up");
  at("2026-10-21T15:31:00Z"); // 16:31 in London: it fires
  await tickReminders(db(), TZ, async () => []);
  assert.equal(status(heads.id), "due");
  at("2026-10-21T16:01:00Z"); // the class has started
  syncScheduleReminders(db(), TZ);
  assert.equal(status(heads.id), "cancelled");
  assert.equal(status("r_mine"), "due");
});

test("classes saved before repeats existed keep going four weeks ahead; a cancelled one isn't put back; 'stop repeating' ends it", async () => {
  const { syncMeetingSeries } = await import("../meetingSeries.js");
  at("2026-10-21T08:00:00Z"); // Wednesday
  for (const [id, d] of [["y1", "2026-10-12"], ["y2", "2026-10-14"], ["y3", "2026-10-16"]])
    db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES (?, ?, 'Yoga class', '17:00', '17:45', '2026-10-10T08:00:00Z', 0, 'manual')").run(id, d);
  // A one-off meeting with the same time on two days is not a series.
  for (const [id, d] of [["o1", "2026-10-13"], ["o2", "2026-10-15"]])
    db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES (?, ?, 'Budget review', '10:00', '11:00', '2026-10-10T08:00:00Z', 0, 'manual')").run(id, d);
  const added = syncMeetingSeries(db(), "2026-10-21");
  const yoga = () => (db().prepare("SELECT date FROM meetings WHERE title = 'Yoga class' AND deleted = 0 AND date >= '2026-10-21' ORDER BY date").all() as { date: string }[]).map((r) => r.date);
  assert.equal(added, 12);
  assert.deepEqual(yoga().slice(0, 4), ["2026-10-21", "2026-10-23", "2026-10-26", "2026-10-28"]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM meetings WHERE title = 'Budget review'").get() as { n: number }).n, 2);
  db().prepare("UPDATE meetings SET deleted = 1 WHERE title = 'Yoga class' AND date = '2026-10-23'").run();
  assert.equal(syncMeetingSeries(db(), "2026-10-21"), 0, "the Friday you cancelled stays cancelled");
  await chat("stop repeating yoga");
  assert.match((await recall()).text, /“Yoga class” no longer repeats after today/);
  assert.deepEqual(yoga(), ["2026-10-21"]);
  assert.equal(syncMeetingSeries(db(), "2026-10-22"), 0);
});
