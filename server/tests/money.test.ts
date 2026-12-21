import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Money and the recovery plan (Release 1). Every figure here is INVENTED test data with the same shape as a real plan:
// no real balances, bills or plan numbers belong in this public repository.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-money-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-12-20T04:30:00Z"; // 10:00 in India

const { getDb, wipe, listTasks, getTask, updateTask, setSetting } = (await import("../db.js")) as any;
const { parseAmount, rupees, looksLikeAccountNumber } = await import("../money/amount.js");
const calc = await import("../money/calc.js");
const ledger = (await import("../money/ledger.js")) as any;
const { loadPlan, parseSeed, summarise, syncPlanWindow, listPlanItems } = (await import("../money/plan.js")) as any;
const { moneyState } = (await import("../money/summary.js")) as any;
const chat = await import("../money/chat.js");
const { runTurn } = await import("../assistant.js");
const { effectiveItemAreas } = await import("../areas.js");

const TODAY = "2026-12-20";
const db = () => getDb("personal");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  wipe(db());
  for (const k of ["recovery_plan", "plan_window_day", "fin_moratorium", "fin_living_monthly", "fin_living_override", "fin_bank_answered"]) setSetting(db(), k, "");
  process.env.NIKKI_FAKE_NOW = "2026-12-20T04:30:00Z";
});
const P = (r: number) => r * 100;

/** An invented plan: 10 daily actions + 4 sessions from Jan 1, 3 goals, a 3-month baseline. */
function fakeSeed(over: Record<string, unknown> = {}) {
  const tasks: any[] = [];
  for (let d = 1; d <= 10; d++) {
    const date = `2027-01-${String(d).padStart(2, "0")}`;
    tasks.push({ task_id: `TST-D${String(d).padStart(2, "0")}-MAIN`, day: d, week: 1, planned_date: date, deadline: date, workstream: d === 1 ? "Debt" : d === 3 ? "Avagama / Family" : d === 4 ? "Coaching / Career" : "Career", task: d === 1 ? "Call the lender about relief. Ask for written terms." : `Plan step ${d}.`, expected_outcome: "Done.", estimated_minutes: 30, priority: d === 1 ? "critical" : "high", status: "planned", approval_gate: "direct user", task_class: "seeded", goal_ids: ["TST-DEBT"], parent_event_id: null });
  }
  for (const d of [1, 3, 6, 8]) tasks.push({ task_id: `TST-D${String(d).padStart(2, "0")}-LIVE`, day: d, week: 1, planned_date: `2027-01-${String(d).padStart(2, "0")}`, deadline: null, workstream: "Existing coaching", task: "Existing session", expected_outcome: "Session done.", estimated_minutes: 60, priority: "high", status: "planned", approval_gate: "existing engagement", task_class: "recurring_provisional", goal_ids: ["TST-COACH"], parent_event_id: null });
  return {
    schema_version: "4.0-test",
    project_name: "Test Recovery Plan",
    plan_start: "2027-01-01",
    plan_end: "2027-01-10",
    timezone: "Asia/Kolkata",
    schedule_constraints: { weekly_side_work_cap_minutes: 600 },
    tasks,
    goals: [
      { goal_id: "TST-DEBT", name: "Debt sorted", metric_contracts: [{ milestone_id: "D-1", metric: "Written terms", unit: "verified", target: true, target_date: null, checkpoints: [] }] },
      { goal_id: "TST-CASH", name: "Stable cash", metric_contracts: [{ milestone_id: "C-1", metric: "Closing usable cash", unit: "INR", target: 30000, target_date: "2027-03-31", checkpoints: [{ date: "2027-01", target: 10000 }] }] },
      { goal_id: "TST-COACH", name: "Coaching", metric_contracts: [{ milestone_id: "K-1", metric: "Paid clients", unit: "clients", target: 2, target_date: "2027-03-31", checkpoints: [] }] },
    ],
    finance: {
      actuals_at_import: { account_snapshots: [], entries: [], verified_liquid_cash_inr: null },
      planning_inputs: { salary_net_inr: 40000, existing_coaching_receipts_inr: 5000, education_emi_inr: 70000, moratorium_status: "requested_unconfirmed", credit_cards_minimum_total_inr: 7000, solo_living_budget_inr: 15000, initial_emergency_reserve_inr: 30000 },
      baseline: {
        conditional_on: "test only",
        months: [
          { month: "2027-01", target_usable_income_inr: 45000, living_inr: 15000, card_minimums_inr: 7000, conditional_loan_payment_inr: 0, one_time_move_inr: 0, target_closing_cash_inr: 23000 },
          { month: "2027-02", target_usable_income_inr: 47500, living_inr: 15000, card_minimums_inr: 7000, conditional_loan_payment_inr: 0, one_time_move_inr: 40000, target_closing_cash_inr: 8500 },
          { month: "2027-03", target_usable_income_inr: 47500, living_inr: 30000, card_minimums_inr: 7000, conditional_loan_payment_inr: 0, one_time_move_inr: 0, target_closing_cash_inr: 19000 },
        ],
      },
    },
    adaptive_rule_templates: [{ rule_id: "BANK-APPROVED", event: "approved" }],
    adaptive_policy: {},
    goal_health_policy: {},
    ...over,
  };
}

// ---------- amounts ----------

test("amounts: rupees typed in many ways become exact paise", () => {
  assert.equal(parseAmount("₹80,000"), 8_000_000);
  assert.equal(parseAmount("80k"), 8_000_000);
  assert.equal(parseAmount("Rs 3,500"), 350_000);
  assert.equal(parseAmount("1.25 crore"), 1_250_000_000);
  assert.equal(parseAmount("1.2 lakh"), 12_000_000);
  assert.equal(parseAmount("₹1,20,000"), 12_000_000);
  assert.equal(parseAmount("card A on 5 Jan"), null);
  assert.equal(parseAmount("paid 12.50"), null, "a small bare number with no currency mark is not taken as money");
  assert.equal(rupees(12_000_000), "₹1,20,000");
  assert.equal(rupees(350_050), "₹3,500.50");
  assert.ok(looksLikeAccountNumber("HDFC 50100123456789"));
  assert.ok(!looksLikeAccountNumber("HDFC salary"));
});

// ---------- the calculator ----------

const A = (id: string, kind: any = "bank") => ({ id, alias: id, kind });
const snap = (amount: number, date: string, scope: any = "total", accountId: string | null = null) => ({ id: `s${date}${amount}`, scope, accountId, amount, asOf: `${date}T05:00:00Z`, asOfDate: date });
const ent = (kind: any, amount: number, date: string, o: any = {}) => ({ id: `e${kind}${amount}${date}`, date, kind, category: o.category ?? "other", amount, accountId: o.accountId ?? null, toAccountId: o.toAccountId ?? null, inSnapshot: !!o.inSnapshot });

test("cash: a receipt already in the balance is not counted twice; a later expense lowers it; a transfer keeps the total", () => {
  const accs = [A("hdfc"), A("sbi"), A("card", "card")];
  const s = [snap(P(50000), TODAY)];
  let e = [ent("receipt", P(40000), TODAY, { inSnapshot: true, category: "salary" })];
  assert.equal(calc.reconciledCash(accs, s, e, TODAY).amount, P(50000));
  e = [...e, ent("expense", P(2500), "2026-12-21")];
  assert.equal(calc.reconciledCash(accs, s, e, "2026-12-21").amount, P(47500));
  e = [...e, ent("transfer", P(10000), "2026-12-21", { accountId: "hdfc", toAccountId: "sbi" })];
  assert.equal(calc.reconciledCash(accs, s, e, "2026-12-21").amount, P(47500), "moving money between your own accounts changes nothing");
  e = [...e, ent("expense", P(3000), "2026-12-21", { accountId: "card" })];
  assert.equal(calc.reconciledCash(accs, s, e, "2026-12-21").amount, P(47500), "spending on a credit card isn't cash out yet");
  e = [...e, ent("debt_payment", P(3000), "2026-12-21", { toAccountId: "card" })];
  assert.equal(calc.reconciledCash(accs, s, e, "2026-12-21").amount, P(44500), "paying the card is");
});

test("cash: unknown stays unknown; old balances are stale; same-day after counts", () => {
  assert.equal(calc.reconciledCash([], [], [], TODAY).amount, null);
  const old = calc.reconciledCash([A("x")], [snap(P(10000), "2026-12-10")], [], TODAY);
  assert.equal(old.stale, true);
  assert.equal(old.ageDays, 10);
  const r = calc.reconciledCash([A("x")], [snap(P(10000), TODAY)], [ent("receipt", P(500), TODAY)], TODAY);
  assert.equal(r.amount, P(10500));
});

test("cash: per-account balances add up and each account's own entries count", () => {
  const accs = [A("hdfc"), A("sbi")];
  const s = [snap(P(30000), "2026-12-19", "account", "hdfc"), snap(P(5000), TODAY, "account", "sbi")];
  const e = [ent("expense", P(1000), TODAY, { accountId: "hdfc" }), ent("transfer", P(2000), TODAY, { accountId: "hdfc", toAccountId: "sbi" })];
  // SBI's balance today came after the transfer only if not marked in it; here inSnapshot=false so it counts.
  const r = calc.reconciledCash(accs, s, e, TODAY);
  assert.equal(r.amount, P(30000 - 1000 - 2000 + 5000 + 2000));
  assert.equal(r.mode, "accounts");
});

const due = (o: any) => ({ id: o.id ?? Math.random().toString(), direction: "out", title: o.title ?? "Bill", category: o.category ?? "bill", essential: true, amount: o.amount, dueDate: o.dueDate ?? null, condition: o.condition ?? null, paid: o.paid ?? 0, confirmed: true, ...o });

test("safe to spend: both outcomes while loan relief is pending; refused relief makes the EMI a bill", () => {
  const cash = calc.reconciledCash([A("x")], [snap(P(50000), TODAY)], [], TODAY);
  const dues = [due({ title: "Card minimums", amount: P(7000) }), due({ title: "EMI", amount: P(70000), condition: "moratorium" })];
  const base = { cash, dues, earmarks: [{ id: "r", name: "Emergency reserve", amount: P(30000) }], today: TODAY, livingMonthly: P(15000), livingOverride: { amount: P(9000), until: "2027-01-01" } };
  const pending = calc.safeToSpend({ ...base, moratorium: { status: "pending", from: null, until: null, written: false } });
  assert.equal(pending.spendable, P(4000));
  assert.deepEqual(pending.ifEmiDue, { spendable: 0, shortfall: P(66000), emi: P(70000) });
  const denied = calc.safeToSpend({ ...base, moratorium: { status: "denied", from: null, until: null, written: false } });
  assert.equal(denied.spendable, 0);
  assert.equal(denied.shortfall, P(66000));
  const approved = calc.safeToSpend({ ...base, moratorium: { status: "approved", from: "2026-12-01", until: "2027-06-30", written: true } });
  assert.equal(approved.spendable, P(4000));
  assert.equal(approved.ifEmiDue, null);
  // Relief that ends before the EMI's date doesn't cover it.
  const ends = calc.safeToSpend({ ...base, dues: [due({ title: "EMI", amount: P(70000), condition: "moratorium", dueDate: "2027-01-05" })], moratorium: { status: "approved", from: "2026-12-01", until: "2026-12-31", written: true } });
  assert.ok(ends.ifEmiDue, "relief that has ended leaves the EMI at risk");
});

test("safe to spend: unknown cash gives no figure; a paid bill isn't counted again; window ends at next salary", () => {
  const unknown = calc.safeToSpend({ cash: calc.reconciledCash([], [], [], TODAY), dues: [], earmarks: [], today: TODAY, livingMonthly: P(15000), livingOverride: null, moratorium: { status: "unknown", from: null, until: null, written: false } });
  assert.equal(unknown.known, false);
  const cash = calc.reconciledCash([A("x")], [snap(P(20000), TODAY)], [], TODAY);
  const r = calc.safeToSpend({ cash, dues: [due({ amount: P(5000), paid: P(5000) }), { ...due({ amount: P(40000) }), direction: "in", dueDate: "2026-12-30", confirmed: true }], earmarks: [], today: TODAY, livingMonthly: P(15000), livingOverride: null, moratorium: { status: "unknown", from: null, until: null, written: false } });
  assert.equal(r.horizonEnd, "2026-12-30");
  assert.equal(r.spendable, P(20000 - 5000), "10 days of a ₹15,000 month = ₹5,000 living; the paid bill adds nothing");
});

test("baseline: closing balances roll forward from the inputs", () => {
  const rolled = calc.rollBaseline(0, fakeSeed().finance.baseline.months.map((m: any) => ({ month: m.month, income: P(m.target_usable_income_inr), living: P(m.living_inr), cards: P(m.card_minimums_inr), loan: P(m.conditional_loan_payment_inr), move: P(m.one_time_move_inr) })));
  assert.deepEqual(rolled.map((r) => r.closing), [P(23000), P(8500), P(19000)]);
});

// ---------- the plan file ----------

test("plan: dry run counts items, sessions and goals; checks the baseline; saves nothing", () => {
  const s = summarise(db(), parseSeed(fakeSeed()), TODAY);
  assert.equal(s.items, 14);
  assert.equal(s.dailyActions, 10);
  assert.equal(s.sessions, 4);
  assert.equal(s.goals, 3);
  assert.equal(s.baselineAddsUp, true);
  assert.deepEqual(s.broughtForward, ["TST-D01-MAIN"], "the critical bank step is done now, not on day 1");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM plan_items").get().n, 0);
  const bad = fakeSeed();
  bad.finance.baseline.months[1].target_closing_cash_inr = 9999;
  assert.equal(summarise(db(), parseSeed(bad), TODAY).baselineAddsUp, false);
});

test("plan: a file with actual balances is refused; duplicate ids are refused", () => {
  const withActuals = fakeSeed();
  withActuals.finance.actuals_at_import.account_snapshots = [{ amount: 1 }] as any;
  assert.throws(() => loadPlan(db(), parseSeed(withActuals), TODAY), /actual balances/);
  const dup = fakeSeed();
  dup.tasks.push({ ...dup.tasks[0] });
  assert.throws(() => parseSeed(dup), /twice/);
});

test("plan: loading puts only the next 14 days on the task list, with areas; loading again adds nothing", () => {
  const r = loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  assert.equal(r.tasksCreated, 3, "Dec 20 to Jan 2: the brought-forward bank step, the Jan 1 session and Jan 2's step");
  const bank = listTasks(db()).find((t: any) => /lender/.test(t.title));
  assert.equal(bank.plannedDate, TODAY);
  assert.equal(bank.priority, "high");
  assert.equal(bank.deadline, "2027-01-01");
  assert.equal(bank.projectId, "pj_tst");
  assert.equal(effectiveItemAreas(db())[`task:${bank.id}`], "personal");
  // Later: Dec 28 brings Jan 1-10 into the window.
  const n = syncPlanWindow(db(), "2026-12-28", true);
  assert.equal(n, 11);
  const tasks = listTasks(db()).filter((t: any) => t.projectId === "pj_tst");
  assert.equal(tasks.length, 14);
  assert.equal(tasks.filter((t: any) => t.deadline).length, 1, "only critical items carry a hard deadline");
  assert.equal(tasks.filter((t: any) => t.title === "Coaching session (provisional)").length, 4);
  const areas = effectiveItemAreas(db());
  assert.equal(areas[`task:${tasks.find((t: any) => /step 3/.test(t.title)).id}`], "avagama");
  assert.equal(areas[`task:${tasks.find((t: any) => /step 4/.test(t.title)).id}`], "fitness");
  // Load the same file again (and an edited copy): nothing duplicated, history kept.
  updateTask(db(), bank.id, { status: "done" });
  loadPlan(db(), parseSeed(fakeSeed()), "2026-12-28");
  syncPlanWindow(db(), "2026-12-29", true);
  assert.equal(listTasks(db()).filter((t: any) => t.projectId === "pj_tst").length, 14);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM plan_items").get().n, 14);
  assert.equal(listPlanItems(db()).find((i: any) => i.id === "TST-D01-MAIN").status, "done");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_goals").get().n, 3);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_forecasts").get().n, 1);
  assert.throws(() => db().prepare("UPDATE fin_forecasts SET reason = 'x'").run(), /locked/);
});

test("plan: planning figures become bills and income with unknown dates, never a balance", () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  const s = moneyState(db(), TODAY);
  assert.equal(s.active, true);
  assert.equal(s.cash, null, "no balance from a plan file");
  assert.equal(s.moratorium, "pending");
  assert.deepEqual(s.asks.map((a: any) => a.kind), ["balance", "bank", "salary_day", "card_day"]);
  const debt = s.goals.find((g: any) => g.id === "TST-DEBT");
  assert.equal(debt.status, "at_risk", "pending relief is never green");
  assert.equal(s.goals.find((g: any) => g.id === "TST-CASH").status, "unknown");
  assert.equal(s.goals.find((g: any) => g.id === "TST-COACH").status, "upcoming", "not late before the plan starts");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_snapshots").get().n, 0);
});

test("bank question: 'still waiting' is remembered; Nikki asks again 3 days later, not before", () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  ledger.setMoratorium(db(), { status: "pending", from: null, until: null, written: false }, TODAY);
  const kinds = (day: string) => moneyState(db(), day).asks.map((a: any) => a.kind);
  assert.ok(!kinds(TODAY).includes("bank"), "answered today: not asked again");
  assert.ok(!kinds("2026-12-22").includes("bank"));
  assert.ok(kinds("2026-12-23").includes("bank"), "asked again after 3 days");
  ledger.setMoratorium(db(), { status: "approved", from: TODAY, until: null, written: true }, TODAY);
  assert.ok(!kinds("2026-12-30").includes("bank"), "approved in writing: never asked again");
});

// ---------- talking about money ----------

test("chat: plain spending is saved straight away with Undo; cash goes down; Undo puts it back", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(10000), asOfDate: "2026-12-19" });
  const m = await say("spent 500 on fuel");
  assert.match(m.text, /^Recorded ₹500 spent on fuel, today\./);
  assert.deepEqual((m.meta as any).quickReplies, ["Undo"]);
  assert.equal(moneyState(db(), TODAY).cash.amount, P(9500));
  const u = await say("Undo");
  assert.match(u.text, /^Undone/);
  assert.equal(moneyState(db(), TODAY).cash.amount, P(10000));
});

test("chat: two spends in one message are both saved (with or without 'spent'), one Undo removes both", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(10000), asOfDate: "2026-12-19" });
  let m = await say("Spent 600 on beers and 850 on netlify");
  assert.match(m.text, /^Recorded 2 spends today: ₹600 on beers and ₹850 on netlify \(₹1,450 in all\)/);
  assert.equal(moneyState(db(), TODAY).cash.amount, P(8550));
  const cats = db().prepare("SELECT category FROM fin_entries ORDER BY amount_paise").all().map((r: any) => r.category);
  assert.deepEqual(cats, ["food", "subscriptions"]);
  m = await say("Undo");
  assert.match(m.text, /^Undone: those 2 entries are removed/);
  assert.equal(moneyState(db(), TODAY).cash.amount, P(10000));
  m = await say("300 on coffee and 1,200 on groceries");
  assert.match(m.text, /^Recorded 2 spends/);
  assert.equal(moneyState(db(), TODAY).cash.amount, P(8500));
  m = await say("450 on lunch");
  assert.match(m.text, /^Recorded ₹450 spent on lunch/);
});

const say = async (text: string) => (await runTurn({ db: db(), ws: "personal", text, kind: "chat", timezone: "Asia/Kolkata" } as any)).message;

test("chat: a balance, then salary already in it, then an expense: shown first, saved on yes, cash right", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  let m = await say("My bank balance is ₹50,000 today");
  assert.match(m.text, /₹50,000.*balance across all your bank accounts/);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_snapshots").get().n, 0, "nothing saved before yes");
  m = await say("Yes, all accounts together");
  assert.match(m.text, /Recorded ₹50,000/);
  m = await say("Salary of ₹40,000 came in today");
  assert.match(m.text, /already in that balance\?/);
  m = await say("Already in that balance");
  assert.match(m.text, /Recorded once/);
  assert.equal(moneyState(db(), TODAY).cash!.amount, P(50000));
  m = await say("I spent 2.5k on groceries");
  assert.match(m.text, /₹2,500 spent on groceries/);
  m = await say("Came after it");
  assert.equal(moneyState(db(), TODAY).cash!.amount, P(47500));
  m = await say("Actually the balance was 48k, not 50k");
  assert.match(m.text, /Replace the balance of ₹50,000 with ₹48,000/);
  await say("Yes, correct it");
  assert.equal(moneyState(db(), TODAY).cash!.amount, P(45500));
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_snapshots WHERE status = 'replaced'").get().n, 1, "the old balance is kept");
});

test("chat: 'no' saves nothing; one account by name; no account numbers", async () => {
  let m = await say("I have 20k in HDFC salary");
  assert.match(m.text, /balance of Hdfc Salary|balance of HDFC salary/i);
  await say("No");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM fin_snapshots").get().n, 0);
  m = await say("my balance is 20000");
  m = await say("Just one account");
  assert.match(m.text, /Which account/);
  m = await say("HDFC salary");
  assert.match(m.text, /Recorded ₹20,000 as the Hdfc Salary balance/i);
  assert.throws(() => ledger.ensureAccount(db(), "50100123456789", "bank"), /not its number/);
});

test("chat: can I afford it? answers from the calculator with both loan outcomes", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: TODAY });
  ledger.setLivingOverride(db(), { amount: P(9000), until: "2027-01-31" });
  // The EMI and card minimums from the plan, with dates unknown, both count inside the window.
  const m = await say("Can I afford ₹15,000 for a trip?");
  // No reserve has been set aside yet (the plan's reserve is a target), so it isn't subtracted.
  assert.match(m.text, /you have ₹34,000 you could spend/);
  assert.match(m.text, /₹36,000 short of covering what's due/);
  assert.match(m.text, /I wouldn't commit to ₹15,000 for the trip/);
  assert.match(m.text, /Is your next EMI date confirmed\?/);
});

test("chat: loan relief news updates the debt goal; a property offer is never cash", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  let m = await say("The bank approved the moratorium until June, I have it in writing");
  assert.match(m.text, /approved until/);
  await say("Yes, update it");
  const s = moneyState(db(), TODAY);
  assert.equal(s.moratorium, "approved");
  const debt = s.goals.find((g: any) => g.id === "TST-DEBT");
  assert.equal(debt.milestones[0].status, "achieved", "written relief meets the 'written terms' milestone");
  assert.notEqual(debt.status, "at_risk");
  assert.equal(chat.isMoneyMessage("I have a buyer offering ₹1.25 crore for the property"), false, "an offer goes to the planner, never into cash");
  assert.equal(chat.parseMoney(db(), "I have a buyer offering ₹1.25 crore", TODAY), null);
  assert.equal(chat.isMoneyMessage("My card limit is 2 lakh"), false);
});

test("chat: salary day and card payment move bills; a part payment leaves the bill open", async () => {
  loadPlan(db(), parseSeed(fakeSeed()), TODAY);
  await say("My salary comes on the 28th");
  await say("Yes, use it");
  const sal = ledger.listOccurrences(db()).find((d: any) => d.category === "salary" && d.month === "2026-12");
  assert.equal(sal.dueDate, "2026-12-28");
  let m = await say("Paid ₹3,000 to my credit card");
  assert.match(m.text, /₹3,000 paid to Credit Card/);
  await say("Came after it");
  const card = ledger.listOccurrences(db()).find((d: any) => d.category === "card_minimum" && d.month === "2026-12");
  assert.equal(card.paid, P(3000));
  assert.equal(card.status, "open", "₹3,000 of ₹7,000: still open");
  m = await say("Paid 4000 to my credit card");
  await say("Yes, record it");
  assert.equal(ledger.listOccurrences(db()).find((d: any) => d.id === card.id).status, "paid");
});

test("chat: task messages that mention the bank still go to the planner, not the money step", () => {
  assert.equal(chat.isMoneyMessage("Task for Monday: get the bank's written moratorium terms and the exact next EMI date"), false);
  assert.equal(chat.isMoneyMessage("Remind me to pay the card on Friday"), false);
  assert.equal(chat.isMoneyMessage("I spent ₹500 on fuel"), true);
  assert.equal(chat.isMoneyMessage("how much can I spend?"), true);
});
