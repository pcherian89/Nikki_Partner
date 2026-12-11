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
const cap = (title: string, area = "") => ({ ref: "n1", kind: "action", title, notes: "", estimate_minutes: 0, deadline: "", deadline_time: "", planned_date: "", priority: "normal", optional: false, project: "", area, duplicate_of: "" });

test("a task added in chat 'for Sutherland' is really saved under Sutherland, and the receipt says so", async () => {
  fakeReply({ message: "Saved.", captured_items: [cap("Message Venkatesh about moving to Chennai", "sutherland")] });
  const r = await chat("Need to send message to Venkatesh regarding moving to Chennai, this is for Sutherland. You can save it as a task");
  const t = db().prepare("SELECT id FROM tasks WHERE title = 'Message Venkatesh about moving to Chennai'").get() as { id: string };
  const st = r.json.state ?? (await state());
  assert.equal(st.itemAreas[`task:${t.id}`], "sutherland");
  const last = st.messages[st.messages.length - 1];
  assert.ok(JSON.stringify(last.meta).includes("Added “Message Venkatesh about moving to Chennai” under Sutherland."), "the receipt names the area");
});

test("if the AI leaves the area out, a single task takes the one area the message names; never a guess", async () => {
  fakeReply({ message: "Saved.", captured_items: [cap("Call Venkatesh")] });
  await chat("Call Venkatesh, this is for Sutherland");
  const t = db().prepare("SELECT id FROM tasks WHERE title = 'Call Venkatesh'").get() as { id: string };
  assert.equal((await state()).itemAreas[`task:${t.id}`], "sutherland");
  fakeReply({ message: "Saved.", captured_items: [cap("Buy milk")] });
  await chat("Buy milk");
  const m = db().prepare("SELECT id FROM tasks WHERE title = 'Buy milk'").get() as { id: string };
  assert.equal((await state()).itemAreas[`task:${m.id}`], undefined);
});

test("an earlier chat task gets the area its message named, once", async () => {
  const { backfillChatTaskAreas } = await import("../areas.js");
  const { setSetting } = await import("../db.js");
  fakeReply({ message: "Saved.", captured_items: [cap("Review the onboarding pack")] });
  await chat("Review the onboarding pack");
  const t = db().prepare("SELECT id FROM tasks WHERE title = 'Review the onboarding pack'").get() as { id: string };
  db().prepare("UPDATE messages SET text = 'Review the onboarding pack, this is for Revivo' WHERE role = 'user'").run();
  db().prepare("UPDATE tasks SET created_at = (SELECT created_at FROM messages WHERE role = 'user')").run(); // the test clock only fakes message times
  setSetting(db(), "chat_task_areas_v1", "");
  backfillChatTaskAreas(db());
  assert.equal((await state()).itemAreas[`task:${t.id}`], "revivo");
});

test("a meeting Nikki added to Google is reported as in Google Calendar, even when only her own copy is on the list", async () => {
  const { findStatus } = await import("../actionStatus.js");
  db().prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source, feed_id) VALUES ('m1', '2026-10-26', 'Sutherland KT meeting', '15:30', '16:30', '2026-10-21T08:00:00Z', 0, 'user', NULL)").run();
  db().prepare("INSERT INTO actions (id, kind, title, space_id, level, status, params, params_hash, result, created_at, updated_at, expires_at, idempotency_key) VALUES ('a1', 'google.calendar_change', 'Add', 'personal', 'approve', 'succeeded', ?, 'h', '{}', '2026-10-21T08:00:00Z', '2026-10-21T08:00:00Z', '2026-10-22T08:00:00Z', 'k1')").run(JSON.stringify({ op: "create", date: "2026-10-26", start: "15:30", summary: "Sutherland KT meeting", accountId: "g1" }));
  const items = findStatus(db(), "Sutherland KT meeting", TZ);
  assert.equal(items.find((i) => i.title === "Sutherland KT meeting")?.state, "in your Google Calendar");
});
