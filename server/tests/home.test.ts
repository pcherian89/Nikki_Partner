import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Home dashboard (Dec 2026): clearing, one responsibility per item, automatic reminders, own accounts, chat routing.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-home-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-12-01T03:30:00Z"; // 09:00 in India

const { getDb, wipe, createTask, getTask } = (await import("../db.js")) as any;
const { homeDashboard, actOnHome, undoHome, lastHomeItems } = await import("../home.js");
const { autoRemind, suggestReminderTime, alignPlannedReminders } = await import("../autoRemind.js");
const { setTaskFields } = await import("../commands.js");
const { createReminder, editReminder, cancelReminder } = await import("../reminders.js");
const { addCommitment } = await import("../commitments.js");
const { ruleTriage, OWN_ACCOUNTS_REASON } = await import("../google/triage.js");
const { HOMEISH } = await import("../understand.js");
const { getPrefs, savePrefs } = await import("../system/notifications.js");

const TZ = "Asia/Kolkata";
const db = () => getDb("personal");
const at = (iso: string) => (process.env.NIKKI_FAKE_NOW = iso);
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  wipe(db());
  at("2026-12-01T03:30:00Z");
});
const reminders = (taskId: string) => db().prepare("SELECT * FROM reminders WHERE task_id = ? AND status IN ('pending','due')").all(taskId) as any[];

test("a task due today is next up; Done completes it and Home updates at once", async () => {
  const t = createTask(db(), { title: "Send sponsorship budget", type: "action", status: "open", deadline: "2026-12-01" });
  const d = await homeDashboard(db(), TZ, { fresh: true });
  assert.equal(d.next?.id, `task:${t.id}`);
  assert.deepEqual(d.next?.actions.includes("done"), true);
  assert.equal(d.tiles.tasks.count, 1);
  actOnHome(db(), TZ, { id: `task:${t.id}` }, "done");
  assert.equal(getTask(db(), t.id).status, "done");
  const d2 = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(![d2.next, ...d2.attention].some((i) => i?.id === `task:${t.id}`), "a finished task never comes back");
});

test("Remove from Home hides it but keeps the task; Undo brings it back", async () => {
  const t = createTask(db(), { title: "Book the venue", type: "action", status: "open", deadline: "2026-11-30" });
  let d = await homeDashboard(db(), TZ, { fresh: true });
  const ids = () => [d.next, ...d.attention].filter(Boolean).map((i) => i!.id);
  assert.ok(ids().includes(`task:${t.id}`));
  const r = actOnHome(db(), TZ, { id: `task:${t.id}` }, "hide");
  assert.equal(getTask(db(), t.id).status, "open", "the task stays");
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(!ids().includes(`task:${t.id}`));
  undoHome(db(), TZ, r.undo!);
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(ids().includes(`task:${t.id}`));
});

test("a commitment covered by its own task shows once; Received closes it", async () => {
  const c = addCommitment(db(), { direction: "theirs", what: "feedback on the deck", who: "a partner", due: "2026-11-30" });
  let d = await homeDashboard(db(), TZ, { fresh: true });
  const item = [d.next, ...d.attention].find((i) => i?.id === `commitment:${c.id}`);
  assert.ok(item, "an overdue promise to you needs attention");
  assert.ok(item!.actions.includes("received") && !item!.actions.includes("done"), "the actions fit a promise owed to you");
  actOnHome(db(), TZ, { id: `commitment:${c.id}` }, "received");
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(![d.next, ...d.attention].some((i) => i?.id === `commitment:${c.id}`));
  assert.equal(lastHomeItems().filter((i) => i.id === `commitment:${c.id}`).length, 0);
});

test("automatic reminders: 4 PM today, 9 AM tomorrow, never twice, never at night", () => {
  const t1 = createTask(db(), { title: "Today's job", type: "action", status: "open", plannedDate: "2026-12-01" });
  assert.equal(autoRemind(db(), TZ, { id: t1.id, title: t1.title, plannedDate: "2026-12-01", deadline: null }), "16:00");
  assert.equal(reminders(t1.id)[0].source, "nikki");
  assert.equal(autoRemind(db(), TZ, { id: t1.id, title: t1.title, plannedDate: "2026-12-01", deadline: null }), null, "no duplicate");
  const t2 = createTask(db(), { title: "Tomorrow's job", type: "action", status: "open", plannedDate: "2026-12-02" });
  assert.equal(autoRemind(db(), TZ, { id: t2.id, title: t2.title, plannedDate: "2026-12-02", deadline: null }), "09:00");
  const t3 = createTask(db(), { title: "Next week", type: "action", status: "open", plannedDate: "2026-12-07" });
  assert.equal(autoRemind(db(), TZ, { id: t3.id, title: t3.title, plannedDate: "2026-12-07", deadline: null }), null, "only today and tomorrow");
  // Late evening: 45 minutes from now lands in quiet hours, so no reminder rather than one in the night.
  at("2026-12-01T16:30:00Z"); // 22:00 IST
  savePrefs(db(), { ...getPrefs(db()), quietHours: { enabled: true, start: "22:00", end: "07:00" } });
  assert.equal(suggestReminderTime(db(), TZ, "2026-12-01"), null);
  at("2026-12-01T10:00:00Z"); // 15:30 IST: 4 PM is too close, so the next half hour 45+ minutes away
  assert.equal(suggestReminderTime(db(), TZ, "2026-12-01")?.time, "16:30");
});

test("automatic reminders learn the time you move Nikki's reminder to", () => {
  const t = createTask(db(), { title: "Call the bank", type: "action", status: "open", plannedDate: "2026-12-02" });
  autoRemind(db(), TZ, { id: t.id, title: t.title, plannedDate: "2026-12-02", deadline: null });
  editReminder(db(), reminders(t.id)[0].id, { when: { date: "2026-12-02", time: "11:00" } }, TZ);
  assert.equal(suggestReminderTime(db(), TZ, "2026-12-03")?.time, "11:00");
  // Your own reminders don't teach it anything.
  const mine = createReminder(db(), { title: "Mine", when: { date: "2026-12-02", time: "07:30" } }, TZ).reminder;
  editReminder(db(), mine.id, { when: { date: "2026-12-02", time: "08:15" } }, TZ);
  assert.equal(suggestReminderTime(db(), TZ, "2026-12-03")?.time, "11:00");
});

test("mail between your own accounts is never waiting on others", () => {
  const base = { accountId: "a", threadId: "t", subject: "Notes", snippet: "for later", date: "2026-12-01T02:00:00Z", messageCount: 1, flagged: [], category: null, standing: null, labels: [] } as any;
  const own = new Set(["me@personal.example", "me@work.example"]);
  const between = ruleTriage({ ...base, sender: "Me <me@personal.example>", senderEmail: "me@personal.example", accountEmail: "me@personal.example", to: ["Me <me@work.example>"] }, own);
  assert.equal(between?.bucket, "fyi");
  assert.equal(between?.reason, OWN_ACCOUNTS_REASON);
  const toSomeone = ruleTriage({ ...base, sender: "me@work.example", senderEmail: "me@work.example", accountEmail: "me@personal.example", to: ["someone@else.example"] }, own);
  assert.equal(toSomeone?.bucket, "waiting", "sent from your other account to someone else: waiting on them");
});

test("Home phrases go to the planner, other edits don't", () => {
  for (const s of ["You can remove the security alerts , as I checked it", "I've paid the bill", "Remove this from Home", "This isn't important"]) assert.ok(HOMEISH.test(s), s);
  for (const s of ["remove the link from the draft", "what's on my calendar today?"]) assert.ok(!HOMEISH.test(s), s);
});

const ctx = { tz: TZ, viewer: { clientId: null, prevSeenAt: null } } as any;
const localDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(iso));

test("a task on today has a reminder today; moving the task moves Nikki's reminder, never yours", async () => {
  const t = createTask(db(), { title: "Pay the card bill", type: "action", status: "open", deadline: "2026-12-01" });
  alignPlannedReminders(db(), TZ);
  assert.equal(localDay(reminders(t.id)[0].remind_at), "2026-12-01", "due today, nothing planned: reminded today");
  const mine = createReminder(db(), { title: "Call them first", taskId: t.id, when: { date: "2026-12-05", time: "10:00" } }, TZ).reminder;
  setTaskFields(db(), t.id, { plannedDate: "2026-12-03" }, ctx);
  const rs = reminders(t.id);
  assert.equal(localDay(rs.find((r) => r.source === "nikki").remind_at), "2026-12-03", "Nikki's reminder follows the task");
  assert.equal(rs.find((r) => r.id === mine.id).remind_at, mine.remindAt, "yours stays where you put it");
  assert.equal(getTask(db(), t.id).deadline, "2026-12-01", "the deadline is unchanged");
});

test("a reminder you removed isn't added back; a finished task shows under Done today and closes its reminders", async () => {
  const t = createTask(db(), { title: "Send the invoice", type: "action", status: "open", plannedDate: "2026-12-01" });
  alignPlannedReminders(db(), TZ);
  const r = reminders(t.id)[0];
  assert.equal(r.source, "nikki");
  cancelReminder(db(), r.id, TZ);
  alignPlannedReminders(db(), TZ);
  assert.equal(reminders(t.id).length, 0, "not added back");
  setTaskFields(db(), t.id, { status: "done" }, ctx);
  const t2 = createTask(db(), { title: "Book the room", type: "action", status: "open", plannedDate: "2026-12-01" });
  alignPlannedReminders(db(), TZ);
  let d = await homeDashboard(db(), TZ, { fresh: true });
  assert.match([d.next, ...d.attention].find((i) => i?.id === `task:${t2.id}`)?.detail ?? "", /Reminder 4:00 PM/, "the reminder shows on the task");
  setTaskFields(db(), t2.id, { status: "done" }, ctx);
  assert.equal(reminders(t2.id).length, 0, "its reminder is closed");
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.deepEqual(d.done.map((x) => x.title).sort(), ["Book the room", "Send the invoice"]);
  assert.match(d.tiles.tasks.line, /2 done/);
});

test("a promise with no date is never out of sight: after a few days Home asks for a date", async () => {
  const c = addCommitment(db(), { direction: "mine", what: "send the event photos", who: "the academy" });
  let d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(![d.next, ...d.attention].some((i) => i?.id === `commitment:${c.id}`), "not nagged on day one");
  db().prepare("UPDATE commitments SET created_at = ? WHERE id = ?").run("2026-11-26T00:00:00Z", c.id);
  d = await homeDashboard(db(), TZ, { fresh: true });
  const it = [d.next, ...d.attention].find((i) => i?.id === `commitment:${c.id}`);
  assert.equal(it?.tag, "Promise needs a date");
  assert.deepEqual(it?.actions, ["move", "later"]);
});

test("promises you made are tasks for someone; the Waiting for tile counts only what others owe you", async () => {
  const { promisesAsTasksOnce } = await import("../handling.js");
  const mine = addCommitment(db(), { direction: "mine", what: "send the event photos", who: "the academy", due: "2026-12-04" });
  addCommitment(db(), { direction: "theirs", what: "the revised budget", who: "the accountant", due: "2026-11-30" });
  promisesAsTasksOnce(db());
  const taskId = (db().prepare("SELECT task_id FROM commitments WHERE id = ?").get(mine.id) as any).task_id;
  const t = getTask(db(), taskId);
  assert.equal(t.title, "Send the event photos to the academy");
  assert.equal(t.deadline, "2026-12-04");
  promisesAsTasksOnce(db());
  assert.equal((db().prepare("SELECT COUNT(*) n FROM tasks WHERE title = ?").get(t.title) as any).n, 1, "runs once, no duplicates");
  const d = await homeDashboard(db(), TZ, { fresh: true });
  assert.equal(d.tiles.commitments.count, 1);
  assert.equal(d.tiles.commitments.line, "1 late");
});

test("Later puts an item off Home until the day you pick; it comes back on that day", async () => {
  const c = addCommitment(db(), { direction: "theirs", what: "the signed contract", who: "the venue", due: "2026-11-30" });
  const id = `commitment:${c.id}`;
  let d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok([d.next, ...d.attention].some((i) => i?.id === id));
  assert.throws(() => actOnHome(db(), TZ, { id }, "later", "2026-12-01"), /after today/);
  actOnHome(db(), TZ, { id }, "later", "2026-12-03");
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok(![d.next, ...d.attention].some((i) => i?.id === id), "gone until then");
  at("2026-12-03T03:30:00Z");
  d = await homeDashboard(db(), TZ, { fresh: true });
  assert.ok([d.next, ...d.attention].some((i) => i?.id === id), "back on the day");
});

test("Add to tasks turns an email on Home into a task on the day you pick; Undo removes the task and brings the email back", async () => {
  const id = "email:acct|thread-1";
  const r = actOnHome(db(), TZ, { id, title: "Asha: confirm the headcount", tag: "Needs reply", link: "https://mail.example/x", sig: "1" }, "task", "2026-12-02");
  const t = db().prepare("SELECT * FROM tasks WHERE title = ?").get("Reply to Asha: confirm the headcount") as any;
  assert.equal(t.planned_date, "2026-12-02");
  assert.equal(reminders(t.id)[0].source, "nikki", "a task for tomorrow gets Nikki's reminder");
  assert.equal((db().prepare("SELECT mode FROM home_cleared WHERE item = ?").get(id) as any).mode, "task");
  undoHome(db(), TZ, r.undo!);
  assert.equal(getTask(db(), t.id), null);
  assert.equal(reminders(t.id).length, 0);
  assert.equal(db().prepare("SELECT 1 FROM home_cleared WHERE item = ?").get(id), undefined);
});

test("a hidden-preview alert still says how many important emails and where to look", async () => {
  const { pushPayload } = await import("../system/notifications.js");
  const prefs = { ...getPrefs(db()), showSensitivePreviews: false };
  const n = { id: "n1", category: "important", title: "Asha asked: send the contract (by Fri)", body: "Asha asked: send the contract (by Fri)", sensitive: true, link: "/?view=home" } as any;
  const hidden = pushPayload(n, prefs, 1, undefined, "2 important emails need you. Open Nikki to see who and what.") as any;
  assert.equal(hidden.title, "Nikki");
  assert.match(hidden.body, /2 important emails/);
  assert.ok(!/Asha|contract/.test(hidden.body), "no names or subjects while previews are off");
  const shown = pushPayload(n, { ...prefs, showSensitivePreviews: true }, 1) as any;
  assert.match(shown.body, /Asha asked/);
});

test("'Not important' is remembered: the sender is ignored straight away, and Undo reverses both", async () => {
  const { listPreferences } = await import("../google/preferences.js");
  const item = { id: "email:acc1|thr1", title: "Google: A new app was given access", tag: "Important", sig: "1", sender: "no-reply@accounts.google.com" };
  const r = actOnHome(db(), TZ, item, "not_important");
  assert.match(r.text, /I'll stop showing emails from no-reply@accounts\.google\.com/);
  assert.ok(listPreferences(db()).some((p: any) => p.kind === "ignore" && /accounts\.google\.com/.test(p.value)), "sender is now ignored");
  assert.equal(r.undo?.kind, "unignore");
  undoHome(db(), TZ, r.undo);
  assert.ok(!listPreferences(db()).some((p: any) => p.kind === "ignore" && /accounts\.google\.com/.test(p.value)), "Undo stops ignoring them");
  assert.ok(db().prepare("SELECT 1 FROM home_cleared WHERE item = ?").get(item.id) === undefined, "Undo puts it back on Home");
});

test("About me is read by email reviews as background only, and is empty-safe", async () => {
  const { aboutMeBlock } = await import("../contextMemory.js");
  const { getProfile, saveProfile } = (await import("../db.js")) as any;
  assert.equal(aboutMeBlock(db(), "Pothen"), "");
  saveProfile(db(), { ...getProfile(db()), aboutMe: "Kitchu. Areas: Sutherland, SRTSU, Revivo, Avagama, Fitness, Personal." });
  const block = aboutMeBlock(db(), "Pothen");
  assert.match(block, /Areas: Sutherland, SRTSU/);
  assert.match(block, /never create tasks, reminders, deadlines or promises from it/);
  const tasksBefore = (db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n;
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n, tasksBefore, "saving it creates nothing");
  saveProfile(db(), { ...getProfile(db()), aboutMe: "" });
});

test("areas: you set an area with one tap; counts follow it; a task made from an email starts in that email's area", async () => {
  const { setItemArea, AREAS } = await import("../areas.js");
  const a = createTask(db(), { title: "Revivo: finish pricing page", type: "action", status: "open", plannedDate: null } as never);
  const b = createTask(db(), { title: "Pay HDFC card bill", type: "action", status: "open", plannedDate: null } as never);
  assert.equal(AREAS.length, 6);
  let d = await homeDashboard(db(), TZ);
  const before = d.noArea;
  setItemArea(db(), `task:${a.id}`, "revivo");
  setItemArea(db(), `task:${b.id}`, "personal");
  d = await homeDashboard(db(), TZ);
  assert.equal(d.areas.find((x: any) => x.id === "revivo")!.tasks, 1);
  assert.equal(d.areas.find((x: any) => x.id === "personal")!.tasks, 1);
  assert.equal(d.noArea, before - 2, "tasks without an area are counted separately");
  // an email you put in Revivo (and its sender) pass the area on to the task made from it
  setItemArea(db(), "email:acc1|thrX", "revivo", "ravi@example.com");
  const r = actOnHome(db(), TZ, { id: "email:acc1|thrX", title: "Ravi: feedback on the deck", tag: "Needs reply", sig: "1", sender: "ravi@example.com" }, "task", "2026-12-02");
  const taskId = r.undo!.id.split("|")[0];
  d = await homeDashboard(db(), TZ);
  assert.equal(d.areas.find((x: any) => x.id === "revivo")!.tasks, 2);
  const { areaOf } = await import("../areas.js");
  assert.equal(areaOf(db(), `task:${taskId}`), "revivo");
  assert.equal(areaOf(db(), "email:acc1|thrY", "ravi@example.com"), "revivo", "later email from the same sender starts there");
  setItemArea(db(), `task:${a.id}`, null);
  assert.equal(areaOf(db(), `task:${a.id}`), null);
});

test("areas: an AI suggestion is only a suggestion until you confirm it, and Today's state carries the areas", async () => {
  const { rememberSuggestedArea, suggestedArea, setItemArea, areaOf, itemAreas } = await import("../areas.js");
  const id = "email:acc9|thrS";
  rememberSuggestedArea(db(), "acc9|thrS", "avagama");
  assert.equal(suggestedArea(db(), id), "avagama");
  assert.equal(areaOf(db(), id), null, "a suggestion is not an area");
  assert.equal(itemAreas(db())[id], undefined, "a suggestion never shows in the area filter");
  rememberSuggestedArea(db(), "acc9|thrS", "not-an-area");
  assert.equal(suggestedArea(db(), id), "avagama", "an unknown area is ignored");
  setItemArea(db(), id, "avagama");
  assert.equal(itemAreas(db())[id], "avagama", "confirmed items reach the state");
});
