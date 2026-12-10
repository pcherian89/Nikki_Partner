import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Home information flow (10 Dec 2026): one priority from what you decided to do, one attention list, and an email
// lifecycle where your own reply or a "thanks" never brings a handled email back. Email judgement is SCRIPTED here
// (the AI's sort is given), so these check Nikki's own handling of it, not the AI's judgement.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-homeflow-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-12-01T03:30:00Z"; // 09:00 in India

const { getDb, wipe, createTask, getTask, newId } = (await import("../db.js")) as any;
const { homeDashboard, actOnHome, undoHome, setMailForTests, emailCleared } = await import("../home.js");
const { setTaskFields } = await import("../commands.js");
const { createReminder } = await import("../reminders.js");

const TZ = "Asia/Kolkata";
const ME = "pothen@example.com";
const db = () => getDb("personal");
after(() => {
  setMailForTests(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Mail = { id: string; from: string; subject: string; date: string; count: number; bucket: "needs" | "todo" | "important" | "fyi"; byAi: boolean; reason?: string };
let inbox: Mail[] = [];
const summary = (m: Mail) => ({ accountId: "acc1", accountEmail: ME, threadId: m.id, messageCount: m.count, subject: m.subject, sender: m.from.split("@")[0], senderEmail: m.from, to: [ME], date: m.date, snippet: "", unread: true, important: false, starred: false, inInbox: true, category: null, link: `https://mail.example/${m.id}`, flagged: [] });
const pick = (b: Mail["bucket"]) => inbox.filter((m) => m.bucket === b).map((m) => ({ t: summary(m) as any, tr: { urgent: false, reason: m.reason ?? m.subject, byAi: m.byAi, ...(m.byAi ? {} : { unsorted: true }) } }));
beforeEach(() => {
  wipe(db());
  process.env.NIKKI_FAKE_NOW = "2026-12-01T03:30:00Z";
  inbox = [];
  setMailForTests(async () => ({ connected: true, needs: pick("needs"), todo: pick("todo"), important: pick("important"), waiting: [], counts: { fyi: 0, noise: 0, unsorted: 0 }, notes: [], multi: false }) as any);
});
const home = () => homeDashboard(db(), TZ, { fresh: true });
const everywhere = (d: any) => [d.next, ...d.attention].filter(Boolean).map((i: any) => i.id);
/** What the inbox review records when it turns an email into a task (the link Home uses). */
const linkTask = (threadId: string, taskId: string) =>
  db().prepare("INSERT INTO inbox_findings (id, account_id, thread_id, kind, what, who, confidence, why, subject, sender, fingerprint, status, task_id, created_at, updated_at) VALUES (?, 'acc1', ?, 'request', 'send the report', 'Asha', 'high', '', 'Report', 'Asha', ?, 'new', ?, ?, ?)").run(newId("f"), threadId, `fp-${threadId}`, taskId, "2026-12-01T03:00:00Z", "2026-12-01T03:00:00Z");

test("A: an email the review turned into a task shows once, as the task, which becomes your next priority", async () => {
  inbox = [{ id: "th-rep", from: "asha@venue.example", subject: "Report", date: "2026-12-01T02:00:00Z", count: 1, bucket: "needs", byAi: true, reason: "Asha asks for the report by today" }];
  const t = createTask(db(), { title: "Send Asha the report", type: "action", status: "open", deadline: "2026-12-01" });
  linkTask("th-rep", t.id);
  const d = await home();
  assert.equal(d.next?.id, `task:${t.id}`, "the task is the priority");
  assert.ok(!everywhere(d).includes("email:acc1|th-rep"), "the email isn't a second item");
  assert.match(d.next!.detail, /From email/);
});

test("B: completing the priority updates Home at once and it doesn't come back", async () => {
  const t = createTask(db(), { title: "Pay the venue deposit", type: "action", status: "open", deadline: "2026-11-30" });
  assert.equal((await home()).next?.id, `task:${t.id}`);
  actOnHome(db(), TZ, { id: `task:${t.id}` }, "done");
  const d = await home();
  assert.ok(!everywhere(d).includes(`task:${t.id}`));
  assert.ok(d.done.some((x: any) => x.title === "Pay the venue deposit"));
  const again = await home();
  assert.ok(!everywhere(again).includes(`task:${t.id}`), "unchanged information never brings it back");
});

test("C: you reply and mark it handled; your own reply never brings it back", async () => {
  inbox = [{ id: "th-q", from: "ravi@sponsor.example", subject: "Quick question on the deck", date: "2026-12-01T02:00:00Z", count: 1, bucket: "needs", byAi: true }];
  let d = await home();
  const item = d.attention.find((i: any) => i.id === "email:acc1|th-q")!;
  assert.ok(item, "it needs a reply");
  actOnHome(db(), TZ, item, "handled");
  // Your reply arrives in the conversation (newest message is yours). Even if it were judged as needing a reply…
  inbox = [{ id: "th-q", from: ME, subject: "Quick question on the deck", date: "2026-12-01T03:10:00Z", count: 2, bucket: "needs", byAi: true }];
  d = await home();
  assert.ok(!everywhere(d).includes("email:acc1|th-q"));
});

test("D: they answer 'thanks': judged routine, so nothing returns and no work is created", async () => {
  inbox = [{ id: "th-t", from: "ravi@sponsor.example", subject: "Deck", date: "2026-12-01T02:00:00Z", count: 1, bucket: "needs", byAi: true }];
  const item = (await home()).attention.find((i: any) => i.id === "email:acc1|th-t")!;
  actOnHome(db(), TZ, item, "handled");
  const tasks = (db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n;
  inbox = [{ id: "th-t", from: "ravi@sponsor.example", subject: "Deck", date: "2026-12-01T03:20:00Z", count: 3, bucket: "fyi", byAi: true, reason: "Ravi says thanks" }];
  let d = await home();
  assert.ok(!everywhere(d).includes("email:acc1|th-t"));
  // A new message nobody has judged yet doesn't bring it back either (the next review decides).
  inbox = [{ id: "th-t", from: "ravi@sponsor.example", subject: "Deck", date: "2026-12-01T03:25:00Z", count: 4, bucket: "important", byAi: false }];
  d = await home();
  assert.ok(!everywhere(d).includes("email:acc1|th-t"));
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n, tasks, "no work created");
});

test("E: they send a new request: it comes back once, marked as a new message", async () => {
  inbox = [{ id: "th-n", from: "neha@council.example", subject: "Pilot", date: "2026-12-01T02:00:00Z", count: 1, bucket: "needs", byAi: true }];
  actOnHome(db(), TZ, (await home()).attention.find((i: any) => i.id === "email:acc1|th-n")!, "handled");
  inbox = [{ id: "th-n", from: "neha@council.example", subject: "Pilot", date: "2026-12-01T03:20:00Z", count: 2, bucket: "needs", byAi: true, reason: "Neha moved the deadline to Friday and asks for the plan" }];
  const d = await home();
  const back = d.attention.find((i: any) => i.id === "email:acc1|th-n");
  assert.ok(back, "a meaningful new message brings it back");
  assert.equal(back!.tag, "New message");
  actOnHome(db(), TZ, back!, "handled");
  assert.ok(!everywhere(await home()).includes("email:acc1|th-n"), "handled again, it stays off");
});

test("F: 'remove from Home' hides; it never completes or deletes the task", async () => {
  const t = createTask(db(), { title: "Draft the board note", type: "action", status: "open", deadline: "2026-12-01" });
  actOnHome(db(), TZ, { id: `task:${t.id}` }, "hide");
  assert.equal(getTask(db(), t.id).status, "open");
  assert.ok(getTask(db(), t.id), "still exists");
  assert.ok(!everywhere(await home()).includes(`task:${t.id}`));
});

test("G: moving a task to tomorrow changes the planned day, never the confirmed deadline", async () => {
  const t = createTask(db(), { title: "Prepare the council slides", type: "action", status: "open", plannedDate: "2026-12-01", deadline: "2026-12-04" });
  assert.equal((await home()).next?.id, `task:${t.id}`);
  setTaskFields(db(), t.id, { plannedDate: "2026-12-02" }, { tz: TZ, viewer: { clientId: null, prevSeenAt: null } });
  const after = getTask(db(), t.id);
  assert.equal(after.plannedDate, "2026-12-02");
  assert.equal(after.deadline, "2026-12-04");
  assert.ok(!everywhere(await home()).includes(`task:${t.id}`), "tomorrow's work isn't today's priority");
});

test("H: nothing pressing: no invented priority, a calm summary, and a low-priority task never fills the card", async () => {
  createTask(db(), { title: "Tidy the photo folder", type: "action", status: "open", plannedDate: "2026-12-01", priority: "low" });
  createTask(db(), { title: "Someday: learn the guitar", type: "action", status: "open" });
  const d = await home();
  assert.equal(d.next, null);
  assert.equal(d.attention.length, 0);
  assert.match(d.summary, /Nothing pressing/);
});

test("I: one responsibility: a task's reminder rings on the task, never as a second item", async () => {
  const t = createTask(db(), { title: "Call the caterer", type: "action", status: "open" });
  createReminder(db(), { title: "Call the caterer", taskId: t.id, when: { date: "2026-12-01", time: "09:30" } }, TZ);
  db().prepare("UPDATE reminders SET status = 'due' WHERE task_id = ?").run(t.id);
  const d = await home();
  assert.equal(d.next?.id, `task:${t.id}`);
  assert.equal(d.next?.tag, "Reminder now");
  assert.ok(!everywhere(d).some((id: string) => id.startsWith("reminder:")), "no separate reminder item");
});

test("Add to tasks links the email: a later message from them doesn't bring the email back; the task stands for it", async () => {
  inbox = [{ id: "th-a", from: "asha@venue.example", subject: "Sign the contract", date: "2026-12-01T02:00:00Z", count: 1, bucket: "todo", byAi: true }];
  const item = (await home()).attention.find((i: any) => i.id === "email:acc1|th-a")!;
  const r = actOnHome(db(), TZ, item, "task", "2026-12-01");
  const taskId = r.undo!.id.split("|")[0];
  const link = db().prepare("SELECT status FROM inbox_findings WHERE task_id = ?").get(taskId) as any;
  assert.equal(link?.status, "kept", "linked like the review's own tasks");
  inbox = [{ id: "th-a", from: "asha@venue.example", subject: "Sign the contract", date: "2026-12-01T03:20:00Z", count: 2, bucket: "todo", byAi: true }];
  const d = await home();
  assert.ok(!everywhere(d).includes("email:acc1|th-a"));
  assert.equal(d.next?.id, `task:${taskId}`);
  undoHome(db(), TZ, r.undo!);
  assert.ok(everywhere(await home()).includes("email:acc1|th-a"), "Undo removes the task and brings the email back");
});

test("emails nobody has judged yet are counted, never guessed onto Home", async () => {
  inbox = [{ id: "th-u", from: "alerts@bank.example", subject: "Statement", date: "2026-12-01T02:00:00Z", count: 1, bucket: "important", byAi: false }];
  const d = await home();
  assert.ok(!everywhere(d).includes("email:acc1|th-u"));
  assert.equal(d.unsorted, 1);
});

test("emails cleared before this change (by message count) follow the same rules", () => {
  const t = { ...summary({ id: "x", from: ME, subject: "", date: "2026-12-01T03:00:00Z", count: 3, bucket: "needs", byAi: true }) } as any;
  assert.equal(emailCleared({ item: "email:acc1|x", mode: "handled", sig: "2" }, t, true, new Set([ME])).hidden, true, "your own reply");
  const other = { ...t, senderEmail: "ravi@sponsor.example" };
  assert.equal(emailCleared({ item: "email:acc1|x", mode: "handled", sig: "2" }, other, true, new Set([ME])).hidden, false, "their judged new message");
  assert.equal(emailCleared({ item: "email:acc1|x", mode: "handled", sig: "3" }, other, true, new Set([ME])).hidden, true, "unchanged");
});

test("the automatic email reviews are paused once (not removed); asking resumes them; it never runs twice", async () => {
  const { addResponsibility, listResponsibilities, pauseInboxReviewsOnce, changeResponsibility } = await import("../handling.js");
  db().prepare("DELETE FROM settings WHERE key = 'inbox_reviews_paused_v1'").run();
  const r = addResponsibility(db(), { kind: "inbox_review", title: "Review new email at 7 AM, 1 PM and 6 PM", config: { times: ["07:00", "13:00", "18:00"], days: [0, 1, 2, 3, 4, 5, 6], notify: "important" } as any });
  pauseInboxReviewsOnce(db());
  assert.equal(listResponsibilities(db()).find((x: any) => x.id === r.id)?.status, "paused");
  changeResponsibility(db(), r.id, "resume");
  pauseInboxReviewsOnce(db());
  assert.equal(listResponsibilities(db()).find((x: any) => x.id === r.id)?.status, "active", "once only: your later choice stands");
});
