import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Release 2: fixes from the Release 1 live checks (1 Dec).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-r2-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.NIKKI_TEST = "1";

const { getDb } = await import("../db.js");
const { bootstrapSystem } = await import("../system/bootstrap.js");
const { briefingIntent, detectIntent, senderName, plainAsk } = await import("../google/chat.js");
const { needsUnderstanding } = await import("../understand.js");
const { ruleTriage } = await import("../google/triage.js");
const { meetingWords } = await import("../briefing.js");
const { statusAnswer } = await import("../actionStatus.js");

const db = () => getDb("personal");
await bootstrapSystem(db());
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('"brief me" in quote marks, or with punctuation, still asks for the briefing', () => {
  for (const t of ['"brief me"', "“brief me”", "'Brief me.'", "brief me!", "  catch me up?  "]) {
    assert.equal(briefingIntent(t, "2026-12-01")?.kind, "briefing", t);
    assert.equal(detectIntent(t, "2026-12-01")?.kind, "briefing", t);
  }
  assert.equal(briefingIntent('"prepare for next meeting"', "2026-12-01")?.kind, "meeting_prep");
  assert.equal(plainAsk('"did you save it to Gmail?"'), "did you save it to Gmail?");
  assert.equal(needsUnderstanding(db(), '"did you save it to Gmail?"'), true);
});

const thread = (sender: string, senderEmail: string, subject: string, snippet = "") =>
  ({ accountId: "a", threadId: "t", sender, senderEmail, subject, snippet, accountEmail: "me@gmail.com", messageCount: 1, flagged: [], category: null, standing: null }) as any;

test("an automated alert that needs doing is 'needs your action', never 'needs your reply'", () => {
  const crash = ruleTriage(thread("hello@notify.railway.app", "hello@notify.railway.app", "Deployment crashed for Nikki_Partner", "Your deployment crashed"));
  assert.equal(crash?.bucket, "action");
  assert.equal(crash?.urgent, true);
  const google = ruleTriage(thread("Google <no-reply@accounts.google.com>", "no-reply@accounts.google.com", "Security alert", "Nikki was granted access"));
  assert.equal(google?.bucket, "important", "a security notice is important information, not routine");
  const bank = ruleTriage(thread("Bank <alerts@bank.example>", "alerts@bank.example", "Your statement is ready"));
  assert.equal(bank?.bucket, "important");
  // A company's marketing with a question in it is promotional, never "needs your reply" (live case, 2 Dec).
  const uber = ruleTriage(thread("Uber <uber@uber.com>", "uber@uber.com", "Night out? Family visit? All rides protected."));
  assert.equal(uber?.bucket, "noise");
  assert.equal(ruleTriage(thread("Asha Rao <asha@venue.example>", "asha@venue.example", "Venue contract")), null, "a person still goes to the AI");
});

test("senders read as names: a person's name, or the organisation behind a bare address", () => {
  assert.equal(senderName("Asha Rao <asha@venue.example>", "asha@venue.example"), "Asha Rao");
  assert.equal(senderName("hello@notify.railway.app", "hello@notify.railway.app"), "Railway");
  assert.equal(senderName("no-reply@accounts.google.com", "no-reply@accounts.google.com"), "Google");
  assert.equal(senderName("bmcoch1292@centralbank.bank.in", "bmcoch1292@centralbank.bank.in"), "Centralbank");
});

test("meeting prep searches email only with words that say what the meeting is about", () => {
  assert.deepEqual(meetingWords("Everything worked out dinner 🎉"), []);
  assert.deepEqual(meetingWords("Revivo product review"), ["revivo", "product"]);
  assert.deepEqual(meetingWords("Weekly sync with Asha"), ["asha"]);
});

test("'did you save it to Gmail?' answers the question first, and says where the draft really is", () => {
  db().prepare("INSERT INTO connected_accounts (id, provider, label, space_id, status, created_at, updated_at, email) VALUES ('acc1', 'google_personal', 'Personal', 'personal', 'connected', datetime('now'), datetime('now'), 'me@gmail.com')").run();
  const now = new Date().toISOString();
  db().prepare("INSERT INTO email_drafts (id, account_id, to_addr, subject, body, status, created_at, updated_at) VALUES ('d1', 'acc1', 'bank@example.com', 'Re: Repayment details education loan', 'Hello', 'draft', ?, ?)").run(now, now);
  let a = statusAnswer(db(), "the loan repayment draft saved to Gmail", "Asia/Kolkata", false);
  assert.match(a.text, /^Not yet\. The draft is only in Nikki, not in Gmail/);
  assert.match(a.text, /Save to Gmail Drafts on it to put it in Gmail in me@gmail\.com/);
  assert.doesNotMatch(a.text, /Nothing has been saved by me/);
  db().prepare("UPDATE email_drafts SET gmail_saved_at = ? WHERE id = 'd1'").run(now);
  a = statusAnswer(db(), "the loan repayment draft saved to Gmail", "Asia/Kolkata", false);
  assert.match(a.text, /^Yes, it's saved in your Gmail Drafts\. It hasn't been sent/);
  assert.match(a.text, /saved in Gmail Drafts in me@gmail\.com, not sent/);
});

const { setProvider } = await import("../provider/index.js");
const { HANDLING, understandHandling, applyProposal, runHandling, listResponsibilities, changeResponsibility, addResponsibility } = await import("../handling.js");
const { listCommitments } = await import("../commitments.js");
const { getPrefs, holdNow, listNotifications } = await import("../system/notifications.js");
const { setControl } = await import("../system/controls.js");
const { recentMessages } = await import("../db.js");

const fakeAi = (answer: Record<string, unknown>) =>
  setProvider({
    name: "fake",
    model: "claude-opus-5-5",
    generate: async (req: any) => {
      if (req.workflow === "handling") return { text: JSON.stringify({ intent: "other", time: "", days: [], person: "", what: "", due: "", until: "", minutesBefore: 0, target: "", useLastEmail: false, ...answer }), model: "claude-opus-5-5", usage: { inputTokens: 300, outputTokens: 40 } };
      if (req.workflow === "briefing") return { text: JSON.stringify({ briefing: "Good morning. A quiet day: nothing urgent." }), model: "claude-opus-5-5", usage: { inputTokens: 900, outputTokens: 80 } };
      return { text: "not json", model: "claude-opus-5-5", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  } as any);

test("requests for ongoing help are recognised; one-off reminders and plain questions are not", () => {
  for (const t of ["brief me every weekday at 8", "tell me when Asha replies", "remind me if I haven't replied to this by Friday", "Ravi owes me the deck by Friday", "I promised Asha the headcount by Thursday", "no routine notifications on Sundays", "notify me immediately about important deadlines", "pause the morning briefing", "stop watching Asha", "what are you handling?", "prepare me 30 minutes before each meeting"]) {
    assert.ok(HANDLING.test(t), t);
  }
  for (const t of ["remind me tomorrow at 9 to call the bank", "brief me", "what needs my reply?", "prepare me for the board call", "plan my day"]) assert.ok(!HANDLING.test(t), t);
});

test("a scheduled briefing is set up only after you say yes, runs once on the right days, and stops with 'Stop all'", async () => {
  process.env.NIKKI_FAKE_NOW = "2026-12-01T01:00:00Z"; // Tue 1 Dec, 6:30 AM in India
  fakeAi({ intent: "briefing_schedule", time: "08:00", days: [1, 2, 3, 4, 5] });
  try {
    const r = await understandHandling(db(), "brief me every weekday at 8", "Asia/Kolkata");
    assert.equal(r.kind, "propose");
    assert.equal(listResponsibilities(db()).length, 0, "nothing starts before you say yes");
    if (r.kind !== "propose") return;
    assert.match(r.question, /A briefing every weekday at 8 AM/);
    assert.match(r.question, /\$0\.25 daily limit/);
    assert.match(applyProposal(db(), r.proposal), /^Done\. A briefing every weekday at 8 AM/);

    await runHandling(db()); // 6:30 AM: not yet
    assert.ok(!listNotifications(db()).items.some((n) => n.category === "briefing"));

    process.env.NIKKI_FAKE_NOW = "2026-12-01T02:35:00Z"; // 8:05 AM
    setControl(db(), "agents", true);
    await runHandling(db());
    assert.ok(!listNotifications(db()).items.some((n) => n.category === "briefing"), "'Stop all' stops it");
    setControl(db(), "agents", false);

    await runHandling(db());
    const sent = listNotifications(db()).items.filter((n) => n.category === "briefing");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].link, "/?view=today&pane=nikki", "tapping it opens the briefing in chat");
    const msg = recentMessages(db(), 1)[0];
    assert.match(msg.text, /^Your 8 AM briefing\./);
    await runHandling(db());
    assert.equal(listNotifications(db()).items.filter((n) => n.category === "briefing").length, 1, "once a day");

    process.env.NIKKI_FAKE_NOW = "2026-12-05T02:35:00Z"; // Saturday
    await runHandling(db());
    assert.equal(listNotifications(db()).items.filter((n) => n.category === "briefing").length, 1, "not at weekends");
    const rsp = listResponsibilities(db())[0];
    assert.equal(changeResponsibility(db(), rsp.id, "pause").status, "paused");
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("a later briefing the same day starts with what changed", async () => {
  process.env.NIKKI_FAKE_NOW = "2026-12-01T03:00:00Z";
  fakeAi({});
  try {
    const { dayBriefingAnswer } = await import("../briefing.js");
    await dayBriefingAnswer(db(), "Asia/Kolkata");
    const { createTask } = (await import("../db.js")) as any;
    createTask(db(), { title: "Send sponsorship budget", type: "action", status: "todo", deadline: "2026-12-01" });
    const later = await dayBriefingAnswer(db(), "Asia/Kolkata");
    const changes = (later.meta.google.sections as any[]).find((s) => s.id === "changes");
    assert.ok(changes, JSON.stringify(later.meta.google.sections.map((s: any) => s.id)));
    assert.ok(changes.lines.some((l: any) => /New: Due today: Send sponsorship budget/.test(l.text)));
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("commitments both ways: confirmed in chat, in briefings, and one reminder when overdue", async () => {
  process.env.NIKKI_FAKE_NOW = "2026-12-01T03:00:00Z";
  fakeAi({ intent: "commitment_theirs", person: "Ravi", what: "the sponsorship deck", due: "2026-12-04" });
  try {
    const r = await understandHandling(db(), "Ravi owes me the sponsorship deck by Friday", "Asia/Kolkata");
    assert.equal(r.kind, "propose");
    if (r.kind !== "propose") return;
    assert.match(r.question, /Ravi owes you: the sponsorship deck, due Friday 4/);
    applyProposal(db(), r.proposal);
    assert.equal(listCommitments(db()).length, 1);
    const { gatherDay } = await import("../briefing.js");
    const f = await gatherDay(db(), "Asia/Kolkata", undefined, { useAi: false });
    assert.ok(f.sections.find((s) => s.id === "commitments")?.lines.some((l) => /Ravi owes you/.test(l.text)));

    process.env.NIKKI_FAKE_NOW = "2026-12-05T03:00:00Z";
    await runHandling(db());
    await runHandling(db());
    const late = listNotifications(db()).items.filter((n) => /Ravi hasn't delivered/.test(n.title));
    assert.equal(late.length, 1, "told once");
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("notification rules: quiet Sundays hold routine items; your reminders, important items and security still come", async () => {
  fakeAi({ intent: "quiet_day", days: [0] });
  try {
    const r = await understandHandling(db(), "no routine notifications on Sundays", "Asia/Kolkata");
    if (r.kind !== "propose") throw new Error("expected a proposal");
    applyProposal(db(), r.proposal);
    const p = getPrefs(db());
    assert.deepEqual(p.quietDays, [0]);
    assert.equal(p.rules.length, 1);
    const sunday = new Date("2026-12-06T06:00:00Z"); // 11:30 AM
    assert.equal(holdNow(p, "Asia/Kolkata", "follow_up", "normal", false, sunday), true);
    assert.equal(holdNow(p, "Asia/Kolkata", "reminder", "normal", false, sunday), false);
    assert.equal(holdNow(p, "Asia/Kolkata", "follow_up", "high", false, sunday), false);
    assert.equal(holdNow(p, "Asia/Kolkata", "security", "normal", false, sunday), false);
    assert.equal(holdNow(p, "Asia/Kolkata", "follow_up", "normal", false, new Date("2026-12-07T06:00:00Z")), false, "Monday is normal");
    // Quiet hours: important items wait unless you asked for them straight away.
    const night = new Date("2026-12-07T18:00:00Z"); // 11:30 PM
    assert.equal(holdNow(p, "Asia/Kolkata", "important", "high", false, night), true);
    assert.equal(holdNow({ ...p, importantNow: true }, "Asia/Kolkata", "important", "high", false, night), false);
  } finally {
    setProvider(null);
  }
});

test("in chat: Nikki asks first, 'Yes, set it up' starts it, 'pause the briefing' pauses it", async () => {
  const { app } = await import("../index.js");
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://localhost:${(server.address() as any).port}`;
  const send = async (text: string) => {
    const r = await fetch(`${base}/api/messages`, { method: "POST", headers: { "content-type": "application/json", "x-workspace": "personal", "x-timezone": "Asia/Kolkata" }, body: JSON.stringify({ text, clientRequestId: `t-${Math.random().toString(36).slice(2)}` }) });
    const j = (await r.json()) as any;
    if (!j.state) throw new Error(JSON.stringify(j).slice(0, 300));
    return j.state.messages.at(-1);
  };
  try {
    for (const r of listResponsibilities(db())) changeResponsibility(db(), r.id, "remove");
    fakeAi({ intent: "watch_reply", person: "Asha" });
    let m = await send("tell me when Asha replies");
    assert.match(m.text, /^Tell you when Asha replies\?/);
    assert.deepEqual(m.meta.quickReplies, ["Yes, set it up", "No"]);
    assert.equal(listResponsibilities(db()).length, 0);
    m = await send("Yes, set it up");
    assert.match(m.text, /^Done\. Tell you when Asha replies/);
    assert.equal(listResponsibilities(db()).length, 1);
    fakeAi({ intent: "pause", target: "Asha" });
    m = await send("stop watching Asha");
    assert.match(m.text, /^Paused: Tell you when Asha replies/);
    m = await send("what are you handling?");
    assert.match(m.text, /Tell you when Asha replies \(paused\)/);
  } finally {
    setProvider(null);
    server.close();
  }
});

test("an interrupted scheduled briefing runs again after a restart, without a second message or notification", async () => {
  process.env.NIKKI_FAKE_NOW = "2026-12-08T02:35:00Z"; // Tue 8 Dec, 8:05 AM
  fakeAi({});
  try {
    for (const r of listResponsibilities(db())) changeResponsibility(db(), r.id, "remove");
    const { addResponsibility } = await import("../handling.js");
    const r = addResponsibility(db(), { kind: "briefing", title: "A briefing every weekday at 8 AM", config: { time: "08:00", days: [1, 2, 3, 4, 5] } });
    const { setSetting, getSetting } = await import("../db.js");
    // A run that started 15 minutes ago and never finished (the server restarted mid-way).
    setSetting(db(), `briefing:${r.id}:2026-12-08:claim`, "2026-12-08T02:20:00Z");
    const count = () => (db().prepare("SELECT COUNT(*) AS n FROM messages WHERE meta LIKE ?").get(`%"scheduled":"${r.id}"%`) as { n: number }).n;
    await runHandling(db());
    assert.equal(count(), 1, "it ran again");
    // Interrupted after the message but before the run was marked done: retried, nothing duplicated.
    db().prepare("DELETE FROM settings WHERE key = ?").run(`briefing:${r.id}:2026-12-08:done`);
    setSetting(db(), `briefing:${r.id}:2026-12-08:claim`, "2026-12-08T02:00:00Z");
    await runHandling(db());
    assert.equal(count(), 1, "no second chat message");
    assert.equal(listNotifications(db()).items.filter((n) => n.title === "Your 8 AM briefing" && n.createdAt.startsWith("2026-12-08")).length, 1, "no second notification");
    assert.ok(getSetting(db(), `briefing:${r.id}:2026-12-08:done`));
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("routing holds across informal wording, punctuation and small typing slips (a broad conversation table)", () => {
  const today = "2026-12-01";
  const kind = (t: string) => detectIntent(t, today)?.kind ?? "planner";
  const table: [string, string][] = [
    ['"brief me"', "briefing"], ["breif me", "briefing"], ["brief me pls", "briefing"], ["Brief me!!", "briefing"], ["give me a quick briefing", "briefing"],
    ["catch me up", "briefing"], ["whats my day look like", "briefing"], ["what does tomorrow look like", "briefing"], ["brief me for tomorrow", "briefing"],
    ["prep me for the board call", "meeting_prep"], ["prepare for next meeting", "meeting_prep"], ["prepare me for my 3pm", "meeting_prep"], ["get me ready for the meetng with Asha", "meeting_prep"],
    ["what needs my reply?", "email"], ["anything important in my inbx?", "email"], ["show my latest emails", "email"],
    ["draft a reply to Asha", "email_draft"], ["what's on my calendar tomorrow", "calendar"], ["am I free at 4?", "free"],
    ["remind me tomorrow at 9 to call the bank", "planner"], ["plan my day", "planner"], ["I have 5 hours today", "planner"], ["replay the last song", "planner"],
  ];
  for (const [t, want] of table) assert.equal(kind(t), want, t);
  assert.equal((briefingIntent("what does tomorrow look like", today) as any)?.date, "2026-12-02");
  // Status questions are checked against records, however they're phrased.
  for (const t of ["did u save it to gmail?", "is the reminder set?", "have you added the dinner to my calendar", "was the draft saved"]) assert.ok(needsUnderstanding(db(), t), t);
});

test("'What Nikki is handling' flags runs that didn't do their job, and says what each one uses", async () => {
  const { needsAttention, usesLine } = await import("../handling.js");
  const flag = (lastResult: string | null, status: "active" | "paused" = "active") => needsAttention({ lastResult, status });
  assert.equal(flag("Sent"), false);
  assert.equal(flag("No reply yet"), false);
  assert.equal(flag("Skipped Team sync (no other guests)"), false, "a deliberate skip is not a problem");
  assert.equal(flag("Skipped: You've reached today's $0.25 background limit."), true);
  assert.equal(flag("Couldn't check Gmail this time (Google didn't answer or needs you to reconnect). Trying again in 30 minutes"), true);
  assert.equal(flag("Didn't work this time: timeout"), true);
  assert.equal(flag("Waiting: Gmail isn't connected"), true);
  assert.equal(flag("Didn't work this time: timeout", "paused"), false, "paused items aren't flagged");
  assert.match(usesLine("follow_up"), /read-only.*No AI cost.*Never sends/);
  assert.match(usesLine("briefing"), /daily limit/);
});

test("a scheduled briefing can be changed in conversation; the old one is replaced, not doubled", async () => {
  const { HANDLING: H } = await import("../handling.js");
  for (const t of ["change my briefing to 7:30", "move the morning briefing to 9", "make the briefing weekdays only", "stop the 1:15 briefing", "pause the 8 a.m. briefing"]) assert.ok(H.test(t), t);
  for (const r of listResponsibilities(db())) changeResponsibility(db(), r.id, "remove");
  process.env.NIKKI_FAKE_NOW = "2026-12-01T01:00:00Z";
  try {
    fakeAi({ intent: "briefing_schedule", time: "08:00", days: [1, 2, 3, 4, 5] });
    const a = await understandHandling(db(), "brief me every weekday at 8", "Asia/Kolkata");
    assert.equal(a.kind, "propose");
    if (a.kind === "propose") applyProposal(db(), a.proposal);
    fakeAi({ intent: "briefing_change", time: "07:30", days: [], target: "briefing" });
    const b = await understandHandling(db(), "change my briefing to 7:30", "Asia/Kolkata");
    assert.equal(b.kind, "propose");
    if (b.kind !== "propose") return;
    assert.match(b.question, /^Change it to: a briefing every weekday at 7:30 AM/);
    assert.equal(listResponsibilities(db()).filter((r) => r.kind === "briefing").length, 1, "nothing changes before yes");
    assert.match(applyProposal(db(), b.proposal), /^Done\. Changed to: a briefing every weekday at 7:30 AM/);
    const briefs = listResponsibilities(db()).filter((r) => r.kind === "briefing");
    assert.equal(briefs.length, 1, "one briefing, not two");
    assert.equal((briefs[0].config as { time: string }).time, "07:30");
    fakeAi({ intent: "briefing_change", time: "07:30", days: [], target: "" });
    const c = await understandHandling(db(), "change my briefing to 7:30", "Asia/Kolkata");
    assert.match(c.kind === "done" ? c.text : "", /already set/);
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("the same commitment said twice is tracked once; a new date updates it", async () => {
  const { addCommitment, listCommitments } = await import("../commitments.js");
  const before = listCommitments(db()).length;
  addCommitment(db(), { direction: "theirs", what: "the budget sheet", who: "Meera", due: "2026-12-04" });
  addCommitment(db(), { direction: "theirs", what: "budget sheet", who: "meera", due: "2026-12-04" });
  assert.equal(listCommitments(db()).length, before + 1);
  process.env.NIKKI_FAKE_NOW = "2026-12-01T05:00:00Z";
  try {
    fakeAi({ intent: "commitment_theirs", person: "Meera", what: "the budget sheet", due: "2026-12-04" });
    const r = await understandHandling(db(), "Meera owes me the budget sheet by Friday", "Asia/Kolkata");
    assert.match(r.kind === "done" ? r.text : "", /already tracking/);
    fakeAi({ intent: "commitment_theirs", person: "Meera", what: "the budget sheet", due: "2026-12-07" });
    const r2 = await understandHandling(db(), "Meera owes me the budget sheet by Monday", "Asia/Kolkata");
    assert.equal(r2.kind, "propose");
    if (r2.kind === "propose") {
      assert.match(r2.question, /already tracking this/);
      applyProposal(db(), r2.proposal);
    }
    const m = listCommitments(db()).filter((c) => c.who.toLowerCase() === "meera");
    assert.equal(m.length, 1);
    assert.equal(m[0].due, "2026-12-07");
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("with two briefings, 'stop the 1:15 briefing' stops that one; an unclear request asks which", async () => {
  for (const r of listResponsibilities(db())) changeResponsibility(db(), r.id, "remove");
  const { addResponsibility } = await import("../handling.js");
  addResponsibility(db(), { kind: "briefing", title: "A briefing every day at 1:10 PM", config: { time: "13:10", days: [0, 1, 2, 3, 4, 5, 6] } });
  addResponsibility(db(), { kind: "briefing", title: "A briefing every day at 1:15 PM", config: { time: "13:15", days: [0, 1, 2, 3, 4, 5, 6] } });
  process.env.NIKKI_FAKE_NOW = "2026-12-01T07:00:00Z";
  try {
    fakeAi({ intent: "remove", target: "the briefing" });
    const unclear = await understandHandling(db(), "stop the briefing", "Asia/Kolkata");
    assert.equal(listResponsibilities(db()).length, 2, "nothing stopped when it's unclear");
    assert.match(unclear.kind === "done" ? unclear.text : "", /couldn't tell which/);
    fakeAi({ intent: "remove", target: "1:15 briefing" });
    const r = await understandHandling(db(), "stop the 1:15 briefing", "Asia/Kolkata");
    assert.match(r.kind === "done" ? r.text : "", /Stopped: A briefing every day at 1:15 PM/);
    assert.deepEqual(listResponsibilities(db()).map((x) => x.title), ["A briefing every day at 1:10 PM"]);
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("your own chat never uses up the $0.25 background limit; background work does", async () => {
  const { reserve, releaseReservation, recordUsage, runAsBackground, spend, backgroundAgent } = await import("../system/budget.js");
  process.env.NIKKI_FAKE_NOW = "2026-12-09T07:00:00Z";
  try {
    // Heavy chat today: $0.40 of planning and email (in the foreground).
    await recordUsage(db(), { workflow: "planner", model: "claude-opus-5-5", usage: { inputTokens: 50_000, outputTokens: 10_000 }, status: "ok" });
    assert.ok(spend(db()).monthUsd >= 0.39);
    assert.equal(spend(db()).dayUsd, 0, "chat isn't background spend");
    const rid = reserve(db(), "briefing", "nikki.background", 0.08);
    releaseReservation(db(), rid);
    // Background calls are recorded as background, and they do count.
    await runAsBackground(async () => {
      assert.equal(backgroundAgent(), "nikki.background");
      await recordUsage(db(), { workflow: "briefing", agentId: backgroundAgent(), model: "claude-opus-5-5", usage: { inputTokens: 40_000, outputTokens: 4_000 }, status: "ok" });
    });
    assert.equal(backgroundAgent(), null, "outside, chat is foreground");
    assert.ok(spend(db()).dayUsd >= 0.23);
    assert.throws(() => reserve(db(), "briefing", "nikki.background", 0.08), /Today's AI limit/);
  } finally {
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("over the background AI limit, a scheduled briefing still comes, as plain facts at no cost, and says why", async () => {
  const { recordUsage, spend } = await import("../system/budget.js");
  process.env.NIKKI_FAKE_NOW = "2026-12-10T07:35:00Z"; // Thu 10 Dec, 1:05 PM in India
  fakeAi({ intent: "other" });
  try {
    for (const r of listResponsibilities(db())) changeResponsibility(db(), r.id, "remove");
    await recordUsage(db(), { workflow: "briefing", agentId: "nikki.background", model: "claude-opus-5-5", usage: { inputTokens: 45_000, outputTokens: 4_000 }, status: "ok" });
    assert.ok(spend(db()).dayUsd >= 0.23, "background spend near the limit");
    const before = spend(db()).monthUsd;
    addResponsibility(db(), { kind: "briefing", title: "A briefing every day at 1 PM", config: { time: "13:00", days: [0, 1, 2, 3, 4, 5, 6] } });
    await runHandling(db());
    const msg = recentMessages(db(), 1)[0];
    assert.match(msg.text, /^Your 1 PM briefing\./);
    assert.match(msg.text, /Today's AI limit .*No AI was used\. Here are the facts without a write-up/);
    assert.equal(spend(db()).monthUsd, before, "no AI cost");
    assert.equal(listNotifications(db()).items.filter((n) => n.title === "Briefing skipped").length, 0);
    assert.equal(listNotifications(db()).items.filter((n) => n.title === "Your 1 PM briefing").length, 1);
    assert.match(listResponsibilities(db())[0].lastResult ?? "", /^Sent as plain facts/);
  } finally {
    setProvider(null);
    delete process.env.NIKKI_FAKE_NOW;
  }
});

test("plain capture: promises and waiting-for in everyday words reach the commitment understanding (curly apostrophes too)", async () => {
  const { HANDLING } = await import("../handling.js");
  for (const t of ["I’m waiting for the revised budget", "I'm waiting on the invoice", "I promised to submit the report by Friday", "The accountant promised to send me the statement"]) assert.ok(HANDLING.test(t), t);
  for (const t of ["Finish the report by Friday", "Remind me to call the bank tomorrow", "Explore new wellness packages"]) assert.ok(!HANDLING.test(t), t);
});
