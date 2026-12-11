import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-rem-"));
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
const cap = (title: string, o: Record<string, unknown> = {}) => ({ ref: "n1", kind: "action", title, notes: "", estimate_minutes: 0, deadline: "", deadline_time: "", planned_date: "", priority: "normal", optional: false, project: "", area: "", duplicate_of: "", ...o });
const act = (type: string, over: Record<string, unknown> = {}) => ({ type, task_id: "", minutes: 0, from: "", to: "", date: "", time: "", priority: "", flag: false, ...over });
const task = (title: string) => db().prepare("SELECT * FROM tasks WHERE title = ? AND deleted = 0").get(title) as any;
const lastMeta = (st: any) => JSON.stringify(st.messages.at(-1).meta ?? {});

/**
 * Everyday messages, end to end (11 Dec review): each thing Nikki says she did must be on the page where Pothen looks
 * for it: Today (the day's list), Everything, the area page, and the receipt under her reply. The AI's answers are
 * scripted here (no AI key in tests); this checks everything after the AI.
 */
test("a day of ordinary messages lands where Nikki says", async () => {
  const { areaRows } = await import("../areas.js");
  const today = "2026-10-21";
  // 1. A task for an area, said in passing.
  fakeReply({ message: "Saved under Sutherland.", captured_items: [cap("Message Venkatesh about moving to Chennai", { area: "sutherland" })] });
  let st = (await chat("Need to send message to Venkatesh regarding moving to Chennai, this is for Sutherland. Save it as a task")).json.state;
  let t = task("Message Venkatesh about moving to Chennai");
  assert.ok(st.days[0].openIds.includes(t.id), "on Today");
  assert.ok(areaRows(db(), TZ, today, "sutherland").some((r) => r.id === `task:${t.id}`), "on the Sutherland page");
  assert.match(lastMeta(st), /under Sutherland/);
  // 2. Several tasks, some for a named day.
  fakeReply({ message: "Added.", captured_items: [cap("Review SRTSU tracker", { ref: "n1" }), cap("Book flights to Chennai", { ref: "n2", planned_date: "2026-10-23" })] });
  st = (await chat("Review SRTSU tracker today and book flights to Chennai on Friday")).json.state;
  assert.ok(st.days[0].openIds.includes(task("Review SRTSU tracker").id));
  assert.equal(task("Book flights to Chennai").planned_date, "2026-10-23");
  assert.equal(st.itemAreas[`task:${task("Review SRTSU tracker").id}`], "srtsu", "its own name says SRTSU");
  assert.equal(st.itemAreas[`task:${task("Book flights to Chennai").id}`], undefined, "two tasks, so the message's area isn't spread to the other one");
  // 3. Saying the same thing again doesn't make a second task.
  fakeReply({ message: "Already there.", captured_items: [cap("Review SRTSU tracker")] });
  await chat("Review the SRTSU tracker");
  assert.equal((db().prepare("SELECT COUNT(*) n FROM tasks WHERE title = 'Review SRTSU tracker' AND deleted = 0").get() as any).n, 1);
  // 4. Moving it, finishing it, re-filing it.
  t = task("Book flights to Chennai");
  fakeReply({ message: "On it.", actions: [act("move_day", { task_id: t.id, date: "2026-10-22" }), act("set_area", { task_id: t.id, area: "personal" })] });
  st = (await chat("do the flights tomorrow, and that's personal")).json.state;
  assert.equal(task("Book flights to Chennai").planned_date, "2026-10-22");
  assert.equal(st.itemAreas[`task:${t.id}`], "personal");
  fakeReply({ message: "On it.", actions: [act("finish", { task_id: task("Review SRTSU tracker").id })] });
  st = (await chat("I've reviewed the SRTSU tracker")).json.state;
  assert.equal(task("Review SRTSU tracker").status, "done");
  assert.ok(!areaRows(db(), TZ, today, "srtsu").some((r) => r.title === "Review SRTSU tracker"), "done things leave the area page");
  // 5. A reminder for an area, and one for a task (it follows the task).
  const v = task("Message Venkatesh about moving to Chennai");
  fakeReply({ message: "On it.", actions: [act("create_reminder", { title: "Message Venkatesh", task_id: v.id, date: today, time: "16:00" })] });
  st = (await chat("remind me at 4 to message Venkatesh")).json.state;
  assert.ok(areaRows(db(), TZ, today, "sutherland").some((r) => r.kind === "reminder" && r.title === "Message Venkatesh"), "the task's reminder is under Sutherland too");
  // 6. A meeting in Nikki for an area.
  fakeReply({ message: "Saved.", meetings: [{ date: "2026-10-22", title: "Avagama owners call", start: "11:00", end: "11:30", area: "" }] });
  st = (await chat("Avagama owners call tomorrow at 11 for 30 minutes")).json.state;
  const m = db().prepare("SELECT id FROM meetings WHERE title = 'Avagama owners call'").get() as any;
  assert.ok(areaRows(db(), TZ, today, "avagama").some((r) => r.id === `meeting:${m.id}`), "its name says Avagama");
  assert.ok(st.tomorrow.meetings.some((x: any) => x.title === "Avagama owners call"), "on Tomorrow");
  // 7. Nothing Nikki says is filed under an area unless the receipt says so.
  fakeReply({ message: "Saved.", captured_items: [cap("Buy a birthday gift")] });
  st = (await chat("buy a birthday gift")).json.state;
  assert.doesNotMatch(lastMeta(st), /under /);
});
