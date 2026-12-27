import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Money, part two: goal checks, suggested next steps, month close, weekly review, the next 30 days and the morning
// check. INVENTED test data only: no real balances, bills or plan numbers belong in this public repository.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-money2-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2027-01-05T04:30:00Z";

const dbMod = (await import("../db.js")) as any;
const { getDb, wipe, listTasks, updateTask, setSetting, getSetting } = dbMod;
const getDbHelpers = () => dbMod;
const ledger = (await import("../money/ledger.js")) as any;
const { loadPlan, parseSeed, syncPlanWindow, getPlanMeta } = (await import("../money/plan.js")) as any;
const { moneyState, moneyDetail } = (await import("../money/summary.js")) as any;
const health = (await import("../money/health.js")) as any;
const rules = (await import("../money/rules.js")) as any;
const { moneyDaily } = (await import("../money/daily.js")) as any;
const { effectiveItemAreas } = (await import("../areas.js")) as any;

const db = () => getDb("personal");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const KEYS = ["recovery_plan", "plan_window_day", "fin_moratorium", "fin_living_monthly", "fin_living_override", "fin_bank_answered", "fin_week_reviewed", "fin_next_plan", "fin_daily_day", "fin_tidy_v2"];
beforeEach(() => {
  wipe(db());
  for (const t of ["fin_milestones", "fin_goal_status", "fin_suggestions", "fin_events", "fin_month_close"]) db().prepare(`DELETE FROM ${t}`).run();
  db().prepare("DELETE FROM notifications").run();
  for (const k of KEYS) setSetting(db(), k, "");
});
const P = (r: number) => r * 100;

function seed() {
  const tasks: any[] = [];
  for (let d = 1; d <= 28; d++) {
    const date = `2027-01-${String(d).padStart(2, "0")}`;
    tasks.push({ task_id: `TST-D${String(d).padStart(2, "0")}-MAIN`, day: d, week: Math.ceil(d / 7), planned_date: date, deadline: date, workstream: d % 5 === 0 ? "Coaching" : "Career", task: d === 2 ? "Collect card statements. Note minimums and due dates." : `Plan step ${d}.`, expected_outcome: "Done.", estimated_minutes: 30, priority: d === 2 ? "critical" : "high", status: "planned", approval_gate: "direct user", task_class: "seeded", goal_ids: [d === 2 ? "TST-DEBT" : "TST-JOB"], parent_event_id: null });
  }
  // Sessions on Mondays and Wednesdays.
  for (const d of ["04", "06", "11", "13", "18", "20", "25", "27"]) tasks.push({ task_id: `TST-${d}-LIVE`, day: Number(d), week: 1, planned_date: `2027-01-${d}`, deadline: null, workstream: "Existing coaching", task: "Existing session", expected_outcome: "Session done.", estimated_minutes: 60, priority: "high", status: "planned", approval_gate: "existing engagement", task_class: "recurring_provisional", goal_ids: ["TST-COACH"], parent_event_id: null });
  return {
    schema_version: "4.0-test",
    project_name: "Test Recovery Plan",
    plan_start: "2027-01-01",
    plan_end: "2027-01-31",
    timezone: "Asia/Kolkata",
    schedule_constraints: {},
    tasks,
    goals: [
      { goal_id: "TST-DEBT", name: "Debt sorted", metric_contracts: [
        { milestone_id: "D-1", metric: "Written bank terms", unit: "verified", target: true, target_date: null, checkpoints: [] },
        { milestone_id: "D-2", metric: "Card register", unit: "verified", target: true, target_date: "2027-01-03", evidence_required: "card statements", checkpoints: [] },
      ] },
      { goal_id: "TST-CASH", name: "Stable cash", metric_contracts: [
        { milestone_id: "C-1", metric: "Usable monthly income", unit: "INR", target: 50000, target_date: "2027-03-31", checkpoints: [{ date: "2027-01", target: 40000 }, { date: "2027-02", target: 45000 }] },
        { milestone_id: "C-2", metric: "Closing usable cash", unit: "INR", target: 30000, target_date: "2027-03-31", checkpoints: [{ date: "2027-01", target: 10000 }, { date: "2027-02", target: 20000 }] },
      ] },
      { goal_id: "TST-JOB", name: "Better job", metric_contracts: [{ milestone_id: "J-1", metric: "Cumulative applications", unit: "count", target: 20, target_date: "2027-02-28", checkpoints: [{ date: "2027-01-04", target: 3 }, { date: "2027-01-11", target: 6 }] }] },
      { goal_id: "TST-COACH", name: "Coaching", metric_contracts: [{ milestone_id: "K-1", metric: "Paying clients", unit: "count", target: 3, target_date: "2027-03-31", checkpoints: [] }] },
    ],
    finance: {
      actuals_at_import: { account_snapshots: [], entries: [], verified_liquid_cash_inr: null },
      planning_inputs: { salary_net_inr: 40000, existing_coaching_receipts_inr: 5000, education_emi_inr: 70000, moratorium_status: "requested_unconfirmed", credit_cards_minimum_total_inr: 7000, solo_living_budget_inr: 15000, initial_emergency_reserve_inr: 0 },
      baseline: { conditional_on: "test only", months: [{ month: "2027-01", target_usable_income_inr: 45000, living_inr: 15000, card_minimums_inr: 7000, conditional_loan_payment_inr: 0, one_time_move_inr: 0, target_closing_cash_inr: 23000 }] },
    },
    adaptive_rule_templates: [
      { rule_id: "BANK-DENIED", event: "moratorium denied", goal_id: "TST-DEBT", propose: ["Urgent talk with the bank", "Reforecast shortfall", "Pause optional spending"] },
      { rule_id: "JOB-INTERVIEW", event: "interview received", goal_id: "TST-JOB", propose: ["Prepare for the interview"] },
      { rule_id: "PROPERTY-REVIEW", event: "2027-01-20 strategy review", goal_id: "TST-DEBT", propose: ["Review the sale plan"] },
    ],
    adaptive_policy: {},
    goal_health_policy: {},
  };
}
const load = (today: string) => loadPlan(db(), parseSeed(seed()), today);
const goal = (s: any, id: string) => s.goals.find((g: any) => g.id === id);

test("goals: counts follow checkpoints; a missed dated item is off track; unknown cash is never green", () => {
  load("2026-12-28");
  let s = moneyState(db(), "2027-01-05");
  assert.equal(goal(s, "TST-CASH").status, "unknown", "no balance yet");
  const job = goal(s, "TST-JOB").milestones[0];
  assert.equal(job.status, "unknown", "first checkpoint passed and no number given");
  assert.equal(job.input, "count");
  health.setMilestone(db(), "TST-JOB", "J-1", { n: 3 }, "2027-01-05");
  assert.equal(goal(moneyState(db(), "2027-01-05"), "TST-JOB").milestones[0].status, "on_track");
  health.setMilestone(db(), "TST-JOB", "J-1", { n: 6 }, "2027-01-05");
  assert.equal(goal(moneyState(db(), "2027-01-05"), "TST-JOB").milestones[0].status, "ahead", "already at the next checkpoint");
  health.setMilestone(db(), "TST-JOB", "J-1", { n: 3 }, "2027-01-12");
  assert.equal(goal(moneyState(db(), "2027-01-12"), "TST-JOB").milestones[0].status, "off_track", "3 of 6 is under 70%");
  const card = goal(s, "TST-DEBT").milestones[1];
  assert.equal(card.status, "off_track", "card register was due January 3");
  assert.equal(goal(s, "TST-DEBT").status, "off_track", "worst milestone wins, never averaged");
  health.setMilestone(db(), "TST-DEBT", "D-2", { verified: true }, "2027-01-05");
  updateTask(db(), listTasks(db()).find((x: any) => /Collect card statements/.test(x.title)).id, { status: "done" });
  s = moneyState(db(), "2027-01-05");
  assert.equal(goal(s, "TST-DEBT").milestones[1].status, "achieved");
  assert.equal(goal(s, "TST-DEBT").status, "at_risk", "written relief still pending");
});

test("goals: month-end cash forecast against the checkpoint, with the EMI downside", () => {
  load("2026-12-28");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-05" });
  const c2 = goal(moneyState(db(), "2027-01-05"), "TST-CASH").milestones[1];
  // 50,000 + salary 40,000 + coaching 5,000 − cards 7,000 − living for 27 of 31 days (₹13,065) ≈ ₹74,935; if the ₹70,000 EMI is due: ≈ ₹4,935.
  assert.match(c2.line, /about ₹74,935 expected vs ₹10,000 target \(₹4,935 if the EMI is due\)/);
  assert.equal(c2.status, "at_risk", "if the ₹70,000 EMI is due, month end falls below target: never on track while relief is pending");
  ledger.setMoratorium(db(), { status: "approved", from: "2027-01-01", until: "2027-06-30", written: true }, "2027-01-05");
  assert.equal(goal(moneyState(db(), "2027-01-05"), "TST-CASH").milestones[1].status, "ahead");
});

test("goals: a late critical plan step makes its goal off track", () => {
  load("2026-12-28");
  syncPlanWindow(db(), "2027-01-01", true);
  health.setMilestone(db(), "TST-DEBT", "D-2", { verified: true }, "2027-01-01");
  ledger.setMoratorium(db(), { status: "approved", from: "2027-01-01", until: null, written: true }, "2027-01-01");
  const s = moneyState(db(), "2027-01-05");
  assert.equal(goal(s, "TST-DEBT").status, "off_track");
  assert.match(goal(s, "TST-DEBT").line, /past its day: Collect card statements/);
  const t = listTasks(db()).find((x: any) => /Collect card statements/.test(x.title));
  updateTask(db(), t.id, { status: "done" });
  assert.equal(goal(moneyState(db(), "2027-01-05"), "TST-DEBT").status, "achieved");
});

test("next steps: the bank's refusal adds plain-worded tasks in their area, once; removing one deletes its task", () => {
  load("2026-12-28");
  ledger.setMoratorium(db(), { status: "denied", from: null, until: null, written: false }, "2027-01-05");
  let s = moneyState(db(), "2027-01-05");
  assert.deepEqual(s.suggestions.map((x: any) => x.title).sort(), ["Pause any spending that can wait, and rethink the timing of the move", "Talk to the bank (and an adviser) urgently about paying the EMI"]);
  const tasks = () => listTasks(db()).filter((t: any) => /bank \(and an adviser\)|Pause any spending/.test(t.title));
  assert.equal(tasks().length, 2, "added straight to the task list");
  assert.equal(tasks()[0].plannedDate, "2027-01-05");
  assert.equal(effectiveItemAreas(db())[`task:${tasks()[0].id}`], "personal");
  assert.match(tasks()[0].notes, /^Why: The bank refused/);
  moneyState(db(), "2027-01-06");
  rules.raiseEvent(db(), "BANK-DENIED", "again", "2027-01-06", "The bank refused the relief.");
  assert.equal(tasks().length, 2, "a step still open on the list is never added twice");
  assert.ok(rules.removeAdded(db(), s.suggestions[0].id));
  assert.equal(tasks().length, 1);
  s = moneyState(db(), "2027-01-06");
  assert.equal(s.suggestions.length, 1);
});

test("old suggestions waiting for a tap become tasks once, and the plan's reserve stops counting until set aside", () => {
  load("2026-12-28");
  db().prepare("INSERT INTO fin_events (id, rule_id, event_key, note, date, created_at) VALUES ('e1', 'BANK-PENDING', 'BANK-PENDING:2027-01-04', '', '2027-01-05', '2027-01-05')").run();
  db().prepare("INSERT INTO fin_suggestions (id, rule_id, dedupe_key, title, why, status, created_at) VALUES ('s1', 'BANK-PENDING', 'BANK-PENDING:2027-01-04:0', 'Track missing papers', 'x', 'proposed', '2027-01-05')").run();
  ledger.setEarmark(db(), { id: "plan:TST:reserve", name: "Emergency reserve", amount: P(30000) });
  db().prepare("UPDATE fin_earmarks SET updated_at = created_at WHERE id = 'plan:TST:reserve'").run();
  rules.moneyTidyV2(db(), "2027-01-05");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_suggestions WHERE status = 'proposed'").get().n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_events WHERE event_key = 'BANK-PENDING:2027-01-04'").get().n, 0, "the event can add its steps again, in plain words");
  assert.equal(ledger.listEarmarks(db()).length, 0, "a reserve you haven't built isn't subtracted from your cash");
  ledger.setReserveAside(db(), "TST", P(5000));
  assert.equal(ledger.listEarmarks(db())[0].amount, P(5000));
});

test("a bill past its day is asked about; 'paid' after your last balance lowers cash; 'not yet' waits 3 days", () => {
  load("2026-12-28");
  const card = ledger.listTemplates(db()).find((t: any) => t.category === "card_minimum");
  ledger.updateTemplate(db(), card.id, { dayOfMonth: 3, confirmed: true }, "2027-01");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-02" });
  let s = moneyState(db(), "2027-01-05");
  const ask = s.asks.find((a: any) => a.kind === "bill_paid");
  assert.match(ask.text, /Did you pay .*₹7,000, due January 3/);
  ledger.markBillPaid(db(), ask.id, "2027-01-05");
  s = moneyState(db(), "2027-01-05");
  assert.equal(s.cash.amount, P(43000), "paid on the 3rd, after the balance of the 2nd");
  assert.ok(!s.asks.some((a: any) => a.kind === "bill_paid"));
});

test("suggestions: chat mentions and review dates; ordinary task messages raise nothing", () => {
  assert.equal(rules.chatEvent("I got an interview with Acme on Monday")?.rule, "JOB-INTERVIEW");
  assert.equal(rules.chatEvent("We have a buyer offer for the flat")?.rule, "PROPERTY-OFFER");
  assert.equal(rules.chatEvent("A new client signed up for coaching")?.rule, "COACH-CHANGE");
  assert.equal(rules.chatEvent("Remind me to prepare the interview slides"), null);
  assert.equal(rules.chatEvent("Lunch with Ravi tomorrow"), null);
  load("2026-12-28");
  assert.equal(rules.raiseEvent(db(), "JOB-INTERVIEW", "2027-01-05:acme", "2027-01-05", "You mentioned an interview."), 2);
  moneyState(db(), "2027-01-14");
  const review = listTasks(db()).find((t: any) => /property sale plan/.test(t.title));
  assert.equal(review.plannedDate, "2027-01-20", "added a week ahead, on the plan's review date");
  const prep = listTasks(db()).find((t: any) => t.title === "Prepare for the interview");
  assert.equal(effectiveItemAreas(db())[`task:${prep.id}`], "personal");
});

test("month close: asked on the 1st, closed from your balance, then judged against the plan", () => {
  load("2026-12-28");
  ledger.addEntry(db(), { date: "2027-01-03", kind: "receipt", category: "salary", amount: P(38000), accountId: null, toAccountId: null, inSnapshot: false, note: "" });
  ledger.addEntry(db(), { date: "2027-01-09", kind: "expense", category: "groceries", amount: P(4000), accountId: null, toAccountId: null, inSnapshot: false, note: "" });
  let s = moneyState(db(), "2027-02-01");
  const ask = s.asks.find((a: any) => a.kind === "month_close");
  assert.equal(ask.id, "2027-01");
  assert.equal(rules.closeMonth(db(), "2027-01"), null, "no balance at all: Nikki asks rather than guess");
  const r = rules.closeMonth(db(), "2027-01", P(12000));
  assert.deepEqual([r.income, r.spend, r.closing], [P(38000), P(4000), P(12000)]);
  s = moneyState(db(), "2027-02-01");
  assert.ok(!s.asks.some((a: any) => a.kind === "month_close"));
  const c1 = goal(s, "TST-CASH").milestones[0];
  assert.equal(c1.status, "at_risk", "38,000 of 40,000 is within 10%");
  assert.match(c1.line, /January: ₹38,000 in vs ₹40,000 target/);
  assert.equal(moneyDetail(db(), "2027-02-01").closedMonths[0].closing, P(12000));
});

test("weekly review: Sunday to Tuesday until marked done; priorities are the worst goals", () => {
  load("2026-12-28");
  assert.equal(moneyState(db(), "2027-01-08").review, null, "Friday");
  const r = moneyState(db(), "2027-01-10").review;
  assert.equal(r.sunday, "2027-01-10");
  assert.ok(r.priorities[0].startsWith("Debt sorted"), "off-track goal first");
  assert.equal(moneyState(db(), "2027-01-12").review.sunday, "2027-01-10");
  rules.markWeekReviewed(db(), "2027-01-10");
  assert.equal(moneyState(db(), "2027-01-11").review, null);
  assert.equal(moneyState(db(), "2027-01-13").review, null, "Wednesday");
});

test("next 30 days: drafted two weeks before the end, sessions keep their weekdays, nothing added until approved", () => {
  load("2026-12-28");
  assert.equal(moneyState(db(), "2027-01-16").nextPlan, null);
  const d = moneyState(db(), "2027-01-17").nextPlan;
  assert.equal(d.from, "2027-02-01");
  assert.equal(d.to, "2027-03-02");
  const sessions = d.items.filter((i: any) => i.session);
  assert.ok(sessions.length >= 8 && sessions.every((i: any) => [1, 3].includes(new Date(`${i.date}T00:00:00Z`).getUTCDay())), "Mondays and Wednesdays");
  assert.ok(d.items.some((i: any) => i.title === "Weekly money review"));
  assert.ok(d.items.some((i: any) => /^Close February/.test(i.title)));
  assert.ok(d.items.some((i: any) => i.title.startsWith("Finish: ")), "unfinished steps carry over");
  const before = db().prepare("SELECT COUNT(*) AS n FROM plan_items").get().n;
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM plan_items").get().n, before, "a draft adds nothing");
  const n = rules.approveNextPlan(db(), "2027-01-17");
  assert.equal(n, d.items.length);
  assert.equal(getPlanMeta(db()).end, "2027-03-02");
  assert.equal(rules.approveNextPlan(db(), "2027-01-17"), 0, "approving twice adds nothing");
  assert.equal(moneyState(db(), "2027-01-18").nextPlan, null);
  syncPlanWindow(db(), "2027-01-20", true);
  assert.ok(listTasks(db()).some((t: any) => t.plannedDate === "2027-02-01" && t.title === "Coaching session (provisional)"));
});

test("morning check: once a day; a goal getting worse notifies once; money stays off the lock screen", async () => {
  load("2026-12-28");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(60000), asOfDate: "2027-01-02" });
  ledger.setMoratorium(db(), { status: "approved", from: "2027-01-01", until: null, written: true }, "2027-01-02");
  health.setMilestone(db(), "TST-DEBT", "D-2", { verified: true }, "2027-01-02");
  await moneyDaily(db(), "2027-01-02");
  assert.equal(await moneyDaily(db(), "2027-01-02"), 0, "once a day");
  ledger.setMoratorium(db(), { status: "denied", from: null, until: null, written: false }, "2027-01-03");
  const sent = await moneyDaily(db(), "2027-01-03");
  assert.ok(sent >= 1);
  const rows = db().prepare("SELECT title, sensitive, category FROM notifications ORDER BY created_at").all();
  const worse = rows.find((r: any) => /Debt sorted is now off track/.test(r.title));
  assert.ok(worse, "goal got worse");
  assert.equal(worse.sensitive, 1);
  assert.equal(worse.category, "important");
  assert.equal(await moneyDaily(db(), "2027-01-03", true), 0, "nothing sent twice");
  assert.equal(getSetting(db(), "fin_daily_day"), "2027-01-03");
});

test("income received settles that month's expected income once, even at a different amount; undo brings it back", () => {
  load("2026-12-28");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-05" });
  const before = goal(moneyState(db(), "2027-01-05"), "TST-CASH").milestones[1].line;
  const id = ledger.addEntry(db(), { date: "2027-01-05", kind: "receipt", category: "salary", amount: P(38000), accountId: null, toAccountId: null, inSnapshot: true, note: "" });
  const sal = db().prepare("SELECT status FROM fin_due WHERE category = 'salary' AND month = '2027-01'").get();
  assert.equal(sal.status, "paid");
  assert.notEqual(goal(moneyState(db(), "2027-01-05"), "TST-CASH").milestones[1].line, before, "the salary is no longer expected on top of the balance that already holds it");
  ledger.undoEntry(db(), id);
  assert.equal(db().prepare("SELECT status FROM fin_due WHERE category = 'salary' AND month = '2027-01'").get().status, "open");
  assert.equal(goal(moneyState(db(), "2027-01-05"), "TST-CASH").milestones[1].line, before);
});

test("old months' repeating bills don't count as due now", () => {
  load("2026-12-18");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-02-03" });
  const s = moneyDetail(db(), "2027-02-03");
  assert.ok(s.upcoming.every((u: any) => !u.month || u.month >= "2027-02"), "December and January estimates are not listed as coming up");
});

test("still waiting on the bank adds no follow-up while a bank step is already open on the list", () => {
  load("2026-12-18");
  ledger.setMoratorium(db(), { status: "pending", from: null, until: null, written: false }, "2026-12-19");
  syncPlanWindow(db(), "2026-12-21", true);
  const { createTask } = getDbHelpers();
  createTask(db(), { title: "Call the lender about the relief" });
  moneyState(db(), "2026-12-21");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_suggestions WHERE rule_id = 'BANK-PENDING'").get().n, 0);
});

// ---------- finance manager (21 Dec) ----------

function salaryOn(day: number) {
  const sal = ledger.listTemplates(db()).find((t: any) => t.category === "salary");
  ledger.updateTemplate(db(), sal.id, { dayOfMonth: day, confirmed: true }, "2027-01");
}

test("a spend you tell Nikki comes out of the living budget once: safe to spend only drops when you go over", () => {
  load("2026-12-28");
  salaryOn(25);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-05" });
  const before = moneyState(db(), "2027-01-05");
  assert.deepEqual(before.safe.living, { since: "2027-01-05", budget: P(10000), spent: 0, left: P(10000), perDay: P(500), over: 0 }, "₹15,000 a month for the 20 days to salary");
  ledger.addEntry(db(), { date: "2027-01-05", kind: "expense", category: "food", amount: P(600), accountId: null, toAccountId: null, inSnapshot: false, note: "lunch" });
  const after = moneyState(db(), "2027-01-05");
  assert.equal(after.cash.amount, P(49400));
  assert.equal(after.safe.spendable, before.safe.spendable, "an everyday spend inside the budget isn't counted twice");
  assert.equal(after.safe.living.left, P(9400));
  ledger.addEntry(db(), { date: "2027-01-05", kind: "expense", category: "shopping", amount: P(10000), accountId: null, toAccountId: null, inSnapshot: false, note: "phone" });
  const over = moneyState(db(), "2027-01-05");
  assert.equal(over.safe.living.over, P(600));
  assert.equal(over.safe.spendable, before.safe.spendable - P(600), "only the part over budget lowers what's free");
  assert.deepEqual(over.spendByCategory, [{ category: "shopping", amount: P(10000) }, { category: "food", amount: P(600) }]);
});

test("after a spend Nikki says where you are against the budget", async () => {
  const { moneyAnswer } = (await import("../money/chat.js")) as any;
  load("2026-12-28");
  salaryOn(25);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-04" });
  const r = await moneyAnswer(db(), "spent 600 on lunch", "2027-01-05");
  // 21 days from the balance to salary: ₹10,500 budget.
  assert.match(r.text, /Everyday spending since yesterday: ₹600 of the ₹10,500 your plan allows until January 25\. Spending limit: ₹495 a day until January 25 \(₹9,900 in all\)\./);
});

test("plan tasks you haven't done move to today instead of folding into 'from earlier'; a later day you chose stays", () => {
  load("2027-01-01");
  syncPlanWindow(db(), "2027-01-01", true);
  const t2 = db().prepare("SELECT t.id FROM plan_items p JOIN tasks t ON t.id = p.task_id WHERE p.day = 2 AND p.item_class = 'seeded'").get() as { id: string };
  const t3 = db().prepare("SELECT t.id FROM plan_items p JOIN tasks t ON t.id = p.task_id WHERE p.day = 3 AND p.item_class = 'seeded'").get() as { id: string };
  const t4 = db().prepare("SELECT t.id FROM plan_items p JOIN tasks t ON t.id = p.task_id WHERE p.day = 4 AND p.item_class = 'seeded'").get() as { id: string };
  db().prepare("UPDATE tasks SET planned_date = '2027-01-09' WHERE id = ?").run(t3.id); // you moved it
  db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(t4.id);
  syncPlanWindow(db(), "2027-01-05", true);
  const day = (id: string) => (db().prepare("SELECT planned_date FROM tasks WHERE id = ?").get(id) as { planned_date: string }).planned_date;
  assert.equal(day(t2.id), "2027-01-05");
  assert.equal(day(t3.id), "2027-01-09");
  assert.equal(day(t4.id), "2027-01-04", "done ones stay where they were");
});

test("the morning money note lands in chat once a day: cash, budget, today's plan tasks, the answer Nikki needs", async () => {
  load("2027-01-01");
  salaryOn(25);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-04" });
  await moneyDaily(db(), "2027-01-05", true);
  await moneyDaily(db(), "2027-01-05", true);
  const notes = db().prepare("SELECT text FROM messages WHERE role = 'assistant' AND text LIKE 'Your money today%'").all() as { text: string }[];
  assert.equal(notes.length, 1);
  const t = notes[0].text;
  assert.match(t, /• You have ₹50,000 \(from your balance yesterday\)\. Until January 25 you need about /);
  assert.match(t, /• Spending limit: ₹525 a day until January 25 /);
  assert.match(t, /• From your plan today: Collect card statements; /, "the critical one first; unfinished ones from earlier days moved to today");
  assert.match(t, /• I need from you: Has the bank replied/);
  assert.match(t, /Tell me what you spend as you go/);
});

test("before the plan starts the note says when, and what comes first", async () => {
  load("2026-12-21");
  const { morningNote } = (await import("../money/daily.js")) as any;
  const t = morningNote(db(), "2026-12-21", moneyState(db(), "2026-12-21"));
  assert.match(t, /• (From your plan today: |Your plan starts January 1\. First up: )/);
});

test("a shortfall adds no vague tasks; ones added before are removed once, finished ones kept", () => {
  load("2026-12-28");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(1000), asOfDate: "2027-01-05" });
  const s = moneyState(db(), "2027-01-05");
  assert.ok(s.safe.shortfall > 0);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_suggestions WHERE rule_id = 'CASH-SHORTFALL'").get().n, 0);
  // Two left over from before.
  rules.raiseEvent(db(), "CASH-SHORTFALL", "2027-01", "2027-01-05", "old");
  const ids = db().prepare("SELECT task_id FROM fin_suggestions WHERE rule_id = 'CASH-SHORTFALL'").all().map((r: any) => r.task_id);
  assert.equal(ids.length, 2);
  db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(ids[0]);
  rules.moneyTidyV3(db(), "2027-01-05");
  const live = (id: string) => db().prepare("SELECT deleted, status FROM tasks WHERE id = ?").get(id);
  assert.equal(live(ids[0]).status, "done");
  assert.equal(live(ids[1]).deleted, 1);
});

test("spending limit: the plan's allowance per day, or less when cash is short; in the morning note and after a spend", async () => {
  const { moneyAnswer, limitLine } = (await import("../money/chat.js")) as any;
  load("2026-12-28");
  salaryOn(25);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-01-05" });
  let s = moneyState(db(), "2027-01-05");
  // Card minimum ₹7,000 is due before salary; living ₹10,000 for the 20 days fits, so the plan's allowance holds.
  assert.deepEqual(s.safe.limit, { total: P(10000), perDay: P(500), days: 20, planPerDay: P(500), tight: false });
  assert.equal(limitLine(s, "2027-01-05"), "Spending limit: ₹500 a day until January 25 (₹10,000 in all).");
  // Only ₹12,000 left: after the ₹7,000 bill, ₹5,000 for 20 days.
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(12000), asOfDate: "2027-01-05" });
  s = moneyState(db(), "2027-01-05");
  assert.equal(s.safe.limit.perDay, P(250));
  assert.equal(s.safe.limit.tight, true);
  assert.match(limitLine(s, "2027-01-05"), /^Spending limit: ₹250 a day until January 25 \(₹5,000 in all\)\. That's less than the ₹500 a day your plan allows, because your cash is short\.$/);
  const r = await moneyAnswer(db(), "spent 1000 on fuel", "2027-01-06");
  // Next day: ₹11,000 − ₹7,000 bill = ₹4,000 for 19 days.
  assert.match(r.text, /Spending limit: ₹210 a day until January 25 \(₹4,000 in all\)/);
});

test("credit cards: due dates in one message become one bill each; the combined minimum shrinks and moves, then goes", async () => {
  const { moneyAnswer } = (await import("../money/chat.js")) as any;
  load("2026-12-21");
  const bills = () => ledger.listTemplates(db()).filter((t: any) => t.category === "card_minimum").map((t: any) => `${t.title}|${t.amount === null ? "?" : t.amount / 100}|${t.dayOfMonth}`).sort();
  let r = await moneyAnswer(db(), "SBI credit card due date is Jan 10th , Indusind is dec 24th and axis is jan7th", "2026-12-22");
  assert.match(r.text, /^Saved your card due dates: SBI on the 10th, IndusInd on the 24th, Axis on the 7th\. Each is now its own monthly bill\. What's the minimum due on SBI, IndusInd and Axis cards\?/);
  assert.deepEqual(bills(), ["Axis card minimum|?|7", "IndusInd card minimum|?|24", "Other card minimums (amounts not given yet)|7000|24", "SBI card minimum|?|10"]);
  // Nothing asked about bills Nikki only just learnt about (SBI and Axis days already passed this month).
  assert.equal(moneyState(db(), "2026-12-22").asks.filter((a: any) => a.kind === "bill_paid").length, 0);
  r = await moneyAnswer(db(), "IndusInd card minimum ₹4,000 due on 24th", "2026-12-22");
  assert.match(r.text, /Saved your card due dates: IndusInd on the 24th \(₹4,000\)/);
  assert.ok(bills().includes("Other card minimums (amounts not given yet)|3000|7"), "₹7,000 − ₹4,000, now on the earliest unknown card (Axis, January 7)");
  const dec = ledger.listOccurrences(db()).filter((d: any) => d.status === "open" && d.month === "2026-12" && d.category === "card_minimum").map((d: any) => `${d.title}|${d.amount / 100}|${d.dueDate}`);
  assert.deepEqual(dec, ["IndusInd card minimum|4000|2026-12-24"]);
  await moneyAnswer(db(), "Axis card minimum 1,500 due on 7th and SBI card minimum 1,500 due on 10th", "2026-12-22");
  assert.deepEqual(bills(), ["Axis card minimum|1500|7", "IndusInd card minimum|4000|24", "SBI card minimum|1500|10"]);
  assert.equal(moneyState(db(), "2026-12-22").asks.filter((a: any) => a.kind === "card_day").length, 0);
});

test("a bill due within two days becomes a 'Pay …' task with a reminder; ticking it marks the bill paid and lowers cash", async () => {
  const { moneyAnswer } = (await import("../money/chat.js")) as any;
  const { syncBillTasks } = (await import("../money/bills.js")) as any;
  const was = process.env.NIKKI_FAKE_NOW;
  process.env.NIKKI_FAKE_NOW = "2026-12-22T06:00:00Z"; // 11:30 AM in India, so the reminder is ahead
  after(() => (process.env.NIKKI_FAKE_NOW = was));
  load("2026-12-21");
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(20000), asOfDate: "2026-12-21" });
  await moneyAnswer(db(), "IndusInd card minimum ₹4,000 due on 24th", "2026-12-22");
  const tasks = db().prepare("SELECT id, title, planned_date, deadline, status FROM tasks WHERE title LIKE 'Pay %' AND deleted = 0").all() as any[];
  assert.deepEqual(tasks.map((t) => [t.title, t.planned_date, t.deadline]), [["Pay IndusInd card minimum (₹4,000) by December 24", "2026-12-22", "2026-12-24"]]);
  const rem = db().prepare("SELECT title FROM reminders WHERE task_id = ? AND status = 'pending'").all(tasks[0].id) as any[];
  assert.equal(rem.length, 1, "with Nikki's reminder");
  assert.equal(syncBillTasks(db(), "2026-12-22", "Asia/Kolkata"), 0, "never made twice");
  db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(tasks[0].id);
  const s = moneyState(db(), "2026-12-22");
  assert.equal(s.cash.amount, P(16000), "ticked: the bill is paid and cash goes down");
  assert.equal(db().prepare("SELECT status FROM fin_due WHERE template_id IS NOT NULL AND title = 'IndusInd card minimum' AND month = '2026-12'").get().status, "paid");
  // Unticked by mistake: the bill is due again and cash goes back up (27 Dec: before, Nikki ticked it again).
  db().prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(tasks[0].id);
  const back = moneyState(db(), "2026-12-22");
  assert.equal(back.cash.amount, P(20000));
  assert.equal(db().prepare("SELECT status FROM tasks WHERE id = ?").get(tasks[0].id).status, "open", "the task stays reopened");
  assert.equal(db().prepare("SELECT status FROM fin_due WHERE template_id IS NOT NULL AND title = 'IndusInd card minimum' AND month = '2026-12'").get().status, "open");
  process.env.NIKKI_FAKE_NOW = was;
});

test("an old balance is never turned into a shortfall or a limit: Nikki asks for today's balance (27 Dec report)", async () => {
  const { moneyAnswer } = (await import("../money/chat.js")) as any;
  load("2026-12-28");
  salaryOn(25);
  // Balance 9 days old; only a few spends were told since, which made an old balance minus spends look like a shortfall.
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(6000), asOfDate: "2026-12-27" });
  ledger.addEntry(db(), { date: "2027-01-02", kind: "expense", category: "food", amount: P(2000), accountId: null, toAccountId: null, inSnapshot: false, note: "" });
  const r = await moneyAnswer(db(), "received 2500", "2027-01-05");
  assert.doesNotMatch(r.text, /short/i, "no shortfall from an old balance");
  assert.doesNotMatch(r.text, /Spending limit/);
  assert.match(r.text, /I don't know what you have today\. Tell me today's balance/);
  assert.match(r.text, /your plan allows about ₹500 a day/);
  assert.match(r.text, /If the bank doesn't pause the education loan EMI, ₹[\d,]+ is due/);
  const s = moneyState(db(), "2027-01-05");
  assert.equal(s.safe.trusted, false);
  assert.ok(s.asks.some((a: any) => a.kind === "balance"), "Nikki asks for today's balance");
  // A balance from 2 days ago is still trusted.
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(30000), asOfDate: "2027-01-03" });
  assert.equal(moneyState(db(), "2027-01-05").safe.trusted, true);
});

test("card register from chat: every card's balance, APR, minimum and day saved as debt, never cash (27 Dec report)", async () => {
  const chat = (await import("../money/chat.js")) as any;
  load("2026-12-28");
  // Before the fix this was read as a ₹45,000 bank balance and the other cards were dropped.
  const r = await chat.moneyAnswer(db(), "SBI card balance 45000 at 42%, minimum 2,250 due 10th; Axis 30,000 at 36% due 7th; IndusInd owes 20k, 40% APR", "2027-01-02");
  assert.equal(r.meta.moneyProposal.type, "card_register");
  assert.match(r.text, /what you owe, not cash/);
  const done = chat.answerProposal(db(), r.meta.moneyProposal, "Yes, save them", "2027-01-02");
  assert.match(done.text, /You owe ₹95,000 on your cards in all/);
  assert.match(done.text, /SBI charges the most interest \(42%\)/);
  assert.match(done.text, /ticked the card register step/);
  const s = moneyState(db(), "2027-01-02");
  assert.equal(s.cash, null, "card debt is never cash");
  assert.equal(s.cardDebt, P(95000));
  assert.deepEqual(s.cards.map((c: any) => [c.name, c.apr]), [["SBI", 42], ["IndusInd", 40], ["Axis", 36]], "highest APR first");
  const debt = s.goals.find((g: any) => g.id === "TST-DEBT");
  assert.equal(debt.milestones.find((m: any) => m.id === "D-2").verified, true);
  // A payment to a card lowers what's owed on it.
  const acc = ledger.findAccount(db(), "SBI card");
  ledger.addEntry(db(), { date: "2027-01-03", kind: "debt_payment", category: "card", amount: P(5000), accountId: null, toAccountId: acc.id, inSnapshot: false, note: "" });
  assert.equal(moneyState(db(), "2027-01-03").cards.find((c: any) => c.name === "SBI").owed, P(40000));
});

test("a plan task that asks for card details gets a Fill in form; saving it updates money, the goal step and the task", async () => {
  const { fillInKind, completeFillIn } = (await import("../money/fillin.js")) as any;
  assert.equal(fillInKind("List all card balances, APRs and due dates; collect property ownership and loan/security papers"), "cards");
  assert.equal(fillInKind("Verify written moratorium terms and exact next EMI date"), "bank");
  assert.equal(fillInKind("Call the gym about classes"), null);
  load("2026-12-28");
  syncPlanWindow(db(), "2027-01-01", true);
  const s = moneyState(db(), "2027-01-01");
  const fill = s.fillIns.find((f: any) => f.kind === "cards");
  assert.ok(fill, "the card statements task offers Fill in");
  ledger.setCardRegister(db(), [{ name: "SBI", owed: P(45000), apr: 42, minimum: P(2250), dueDay: 10 }], "2027-01-01");
  const r = completeFillIn(db(), fill.taskId, "cards", true, "2027-01-01");
  assert.equal(r.taskDone, true);
  assert.equal(r.milestone, "D-2");
  assert.equal((db().prepare("SELECT status FROM tasks WHERE id = ?").get(fill.taskId) as any).status, "done");
  assert.ok(!moneyState(db(), "2027-01-01").fillIns.some((f: any) => f.taskId === fill.taskId), "a done task no longer asks");
  // The card's minimum and day became its monthly bill.
  assert.ok(ledger.listTemplates(db()).some((t: any) => t.title === "SBI card minimum" && t.dayOfMonth === 10));
});

test("messages about something to do are never saved as money (27 Dec review)", async () => {
  const { isMoneyMessage } = (await import("../money/chat.js")) as any;
  for (const t of ["Follow up with Ravi who paid me 20000", "Call the bank about the 50k loan balance", "Pay SBI card 5000 on the 10th", "I need to pay rent 15000", "Remind me the salary of 85000 is due"]) assert.equal(isMoneyMessage(t), false, t);
  for (const t of ["received 2769", "spent 700 on beers and 890 on netlify", "paid 5000 to SBI card", "transferred 10k from HDFC to SBI", "my balance is 80k"]) assert.equal(isMoneyMessage(t), true, t);
});

test("one brain: a plan step follows its task straight away (done, moved, deleted), not once a day", () => {
  load("2026-12-28");
  syncPlanWindow(db(), "2027-01-01", true);
  const row = db().prepare("SELECT p.id, p.task_id FROM plan_items p WHERE p.day = 3 AND p.item_class = 'seeded'").get() as any;
  db().prepare("UPDATE tasks SET planned_date = '2027-01-09' WHERE id = ?").run(row.task_id);
  syncPlanWindow(db(), "2027-01-01"); // same day: the window isn't redone, but the step still follows its task
  assert.equal((db().prepare("SELECT planned_date FROM plan_items WHERE id = ?").get(row.id) as any).planned_date, "2027-01-09");
  db().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(row.task_id);
  syncPlanWindow(db(), "2027-01-01");
  assert.equal((db().prepare("SELECT status FROM plan_items WHERE id = ?").get(row.id) as any).status, "done");
  db().prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(row.task_id);
  syncPlanWindow(db(), "2027-01-01");
  assert.equal((db().prepare("SELECT status FROM plan_items WHERE id = ?").get(row.id) as any).status, "scheduled", "reopened on the list, reopened on the plan");
});

test("one brain, a real conversation: topic switches and a correction each land in the right place, and the planner sees it all", async () => {
  const { runTurn } = (await import("../assistant.js")) as any;
  const { setProvider } = (await import("../provider/index.js")) as any;
  const land = (await import("../land.js")) as any;
  const was = process.env.NIKKI_FAKE_NOW;
  process.env.NIKKI_FAKE_NOW = "2026-12-29T04:30:00Z";
  load("2026-12-28");
  dbMod.setSetting(db(), "land_sale", "");
  dbMod.setSetting(db(), "land_tasks", "");
  land.addBrokers(db(), "Alpha Realty, Town One, A\nBeta Lands, Town Two, A"); // invented
  const seen: string[] = [];
  const blank = { questions: [], quick_replies: [], captured_items: [], task_updates: [], actions: [], meetings: [], context_updates: [], plan: null };
  setProvider({ name: "fake", model: "fake", generate: async (req: any) => { seen.push(req.messages.at(-1).content); return { model: "fake", text: JSON.stringify({ ...blank, message: "Noted." }) }; } });
  const say = (text: string) => runTurn({ ws: "personal", db: db(), text, kind: "chat", timezone: "Asia/Kolkata" });
  try {
    // 1. A spend: saved by code, no AI.
    let r = await say("spent 400 on lunch");
    assert.match(r.message.text, /400/);
    assert.equal(seen.length, 0, "spends never reach the AI");
    // 2. Switch to the land sale: the broker's stage moves.
    r = await say("Beta replied, wants 2% fee");
    assert.match(r.message.text, /Beta Lands: stage → Replied/);
    // 3. A correction straight after: undone.
    r = await say("Undo");
    assert.equal(land.listBrokers(db()).find((b: any) => b.name === "Beta Lands").stage !== "replied", true, "undo puts the stage back");
    // 4. Something to do that mentions money and a card: a task for the planner, never a payment.
    const entries = () => (db().prepare("SELECT COUNT(*) AS n FROM fin_entries").get() as any).n;
    const before = entries();
    assert.ok(before >= 1, "the lunch spend was saved");
    r = await say("Follow up with Axis bank about the 3000 card fee");
    assert.equal(entries(), before, "not saved as money");
    assert.equal(seen.length, 1, "went to the planner");
    // The planner saw the one shared summary: money, the recovery plan and the land sale together.
    assert.match(seen[0], /nikki_knows/);
    assert.match(seen[0], /recovery_plan/);
    assert.match(seen[0], /land_sale/);
    assert.match(seen[0], /Beta Lands/);
  } finally {
    setProvider(null);
    process.env.NIKKI_FAKE_NOW = was;
  }
});
