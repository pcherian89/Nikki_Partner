import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// The final build (27 Dec): plan pages track numbers, goal steps reach Today by themselves, skills load per message,
// the Watchman notices what slips, and the money advisor proposes every month. Invented data only.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-final-build-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2027-02-03T04:30:00Z";

const { app } = await import("../index.js");
const { setProvider } = await import("../provider/index.js");
const { getDb, wipe } = await import("../db.js");
const { pickSkills, systemPrompt, SYSTEM_PROMPT_CORE } = await import("../prompt.js");
const { watchLines } = await import("../watch.js");
const { brainFacts } = await import("../brain.js");

const TZ = "Asia/Kolkata";
let server: Server;
let base = "";
let rid = 0;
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
  process.env.NIKKI_FAKE_NOW = "2027-02-03T04:30:00Z";
});

async function api(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", "x-workspace": "personal", "x-timezone": TZ, "x-client-id": "dev-a" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}
const state = async () => (await api("GET", "/api/state")).json.state;
const blank = { questions: [], quick_replies: [], captured_items: [], task_updates: [], actions: [], meetings: [], context_updates: [], memory_updates: [], project_plan: null, plan: null };
let lastSystem = "";
const fakeReply = (over: Record<string, unknown>) =>
  setProvider({ name: "fake", model: "fake", generate: async (req: any) => ((lastSystem = req.system), { model: "fake", text: JSON.stringify({ ...blank, message: "ok", ...over }) }) });
const chat = (text: string) => api("POST", "/api/messages", { text, kind: "chat", clientRequestId: `req-${++rid}-xxxxxxxx` });
const act = (type: string, over: Record<string, unknown> = {}) => ({ type, task_id: "", minutes: 0, from: "", to: "", date: "", time: "", priority: "", flag: false, ...over });

const marathon = {
  project_id: "",
  title: "Run a half marathon",
  goal: "Finish a half marathon by June.",
  target_date: "2027-06-06",
  assumptions: [],
  dependencies: [],
  milestones: [
    { id: "", ref: "m1", title: "Run 5 km without stopping", target_date: "2027-02-04", remove: false },
    { id: "", ref: "m2", title: "Run 10 km", target_date: "2027-04-01", remove: false },
  ],
  tasks: [
    { ref: "t1", title: "Buy running shoes", milestone_ref: "m1", priority: "high", estimate_minutes: 0 },
    { ref: "t2", title: "First 3 km run", milestone_ref: "m1", priority: "normal", estimate_minutes: 0 },
  ],
  measures: [{ name: "Longest run", unit: "km", target: 21.1 }],
  reason: "Four months, built up slowly.",
};

async function planMarathon() {
  fakeReply({ project_plan: marathon });
  const r = await chat("I have a goal: run a half marathon by June");
  assert.deepEqual(r.json.state.proposal.projectPlan.measures, [{ name: "Longest run", unit: "km", target: 21.1 }], "the numbers to track are part of the proposal");
  assert.equal((await api("POST", `/api/proposals/${r.json.state.proposal.id}/confirm`, {})).status, 200);
  return (await state()).projects[0];
}

test("a plan's numbers to track are saved with it, logged from chat with Undo, and from the page", async () => {
  const p = await planMarathon();
  assert.equal(p.measures.length, 1);
  const m = p.measures[0];
  assert.equal(m.name, "Longest run");
  assert.equal(m.latest, null, "no invented value");

  fakeReply({ message: "Nice run.", actions: [act("log_measure", { measure_id: m.id, value: 6 })] });
  const r = await chat("ran 6 km today");
  const receipt = r.json.state.messages.at(-1).meta.receipts[0];
  assert.equal(receipt.ok, true);
  assert.match(receipt.text, /Recorded Longest run: 6 km\. Target 21\.1 km/);
  let pm = r.json.state.projects[0].measures[0];
  assert.equal(pm.latest, 6);
  assert.equal(pm.latestDate, "2027-02-03");

  const u = await api("POST", `/api/undo/${receipt.undoId}`);
  assert.equal(u.json.message, "Removed that reading.");
  pm = (await state()).projects[0].measures[0];
  assert.equal(pm.latest, null, "Undo removes the reading");

  await api("POST", `/api/measures/${m.id}/values`, { value: 3 });
  process.env.NIKKI_FAKE_NOW = "2027-02-10T04:30:00Z";
  await api("POST", `/api/measures/${m.id}/values`, { value: 8 });
  pm = (await state()).projects[0].measures[0];
  assert.equal(pm.latest, 8);
  assert.equal(pm.start, 3, "progress runs from the first value");
  assert.equal(pm.pct, Math.round(((8 - 3) / (21.1 - 3)) * 100));

  const added = await api("POST", `/api/projects/${p.id}/measures`, { name: "Runs this week", unit: "", target: 3 });
  assert.equal(added.json.state.projects[0].measures.length, 2);
  await api("DELETE", `/api/measures/${m.id}`);
  assert.deepEqual((await state()).projects[0].measures.map((x: any) => x.name), ["Runs this week"]);
});

test("goal steps reach Today by themselves: one per plan, late ones move up, a step moved later is left alone", async () => {
  const p = await planMarathon();
  let s = await state();
  const onToday = s.tasks.filter((t: any) => t.plannedDate === "2027-02-03");
  assert.equal(onToday.length, 1, "the next step is on Today the day the plan is approved");
  assert.equal(onToday[0].title, "Buy running shoes");

  // Not done today: tomorrow it is still in front of you (moved to tomorrow), and nothing else is added.
  process.env.NIKKI_FAKE_NOW = "2027-02-04T04:30:00Z";
  s = await state();
  assert.deepEqual(s.tasks.filter((t: any) => t.plannedDate === "2027-02-04").map((t: any) => t.title), ["Buy running shoes"]);

  // You move it to Saturday: Nikki respects that and adds nothing today.
  const shoes = s.tasks.find((t: any) => t.title === "Buy running shoes");
  await api("PATCH", `/api/tasks/${shoes.id}`, { plannedDate: "2027-02-06" });
  process.env.NIKKI_FAKE_NOW = "2027-02-05T04:30:00Z";
  s = await state();
  assert.equal(s.tasks.filter((t: any) => t.projectId === p.id && t.plannedDate === "2027-02-05").length, 0);

  // A paused plan never adds steps.
  await api("POST", `/api/projects/${p.id}/status`, { status: "paused" });
  process.env.NIKKI_FAKE_NOW = "2027-02-08T04:30:00Z";
  s = await state();
  assert.equal(s.tasks.filter((t: any) => t.plannedDate === "2027-02-08").length, 0);
});

test("skills: the core always, extra packs only when the message needs them, everything when unsure", async () => {
  assert.deepEqual(pickSkills(["spent 400 on lunch"]), ["money"]);
  assert.deepEqual(pickSkills(["message the broker about the land"]), ["outreach"]);
  assert.deepEqual(pickSkills(["I have a goal: run a half marathon"]), ["coach"]);
  assert.deepEqual(pickSkills(["add milk to my list"]), [], "a plain task needs only the core");
  assert.deepEqual(pickSkills(["should I pay my card or save?", "yes"]), ["money", "coach"], "a short reply keeps the skills of the question it answers");
  assert.equal(pickSkills(["so here is the thing about the situation that has been bothering me for weeks now honestly"]).length, 4, "unsure: load every skill");
  assert.ok(pickSkills([""], "weekly_review").includes("coach"));
  const core = systemPrompt([]);
  assert.equal(core, SYSTEM_PROMPT_CORE);
  assert.ok(!core.includes("### Money advisor"));
  assert.ok(systemPrompt(["money"]).includes("pay_extra_first"));
  assert.ok(systemPrompt(["money"]).length < systemPrompt(["money", "outreach", "coach", "watch"]).length);

  fakeReply({ message: "Saved." });
  await chat("add milk to my list");
  assert.ok(!lastSystem.includes("### Coach"), "the chat sends only what the message needs");
  await chat("I have a goal: learn to swim");
  assert.ok(lastSystem.includes("### Coach") && lastSystem.includes("project_plan"));
});

test("the Watchman notices a late milestone, a step that keeps moving and a balance too old to trust", async () => {
  const db = getDb("personal");
  await planMarathon(); // its first milestone is due Feb 4
  await api("POST", "/api/money/balance", { amount: 12000, date: "2027-01-25" });
  process.env.NIKKI_FAKE_NOW = "2027-02-06T04:30:00Z";
  const lines = watchLines(db, "2027-02-06");
  assert.ok(lines.some((l) => l.startsWith("Your balance is 12 days old")), lines.join(" | "));
  assert.ok(lines.some((l) => l.includes("“Run 5 km without stopping” was due 2027-02-04")), lines.join(" | "));
  assert.ok(lines.length <= 3, "never more than three");
  assert.deepEqual(brainFacts(db, "2027-02-06")!.watch, lines, "the chat sees the same lines");
});

test("the money advisor proposes every month without a plan, and approving sets the budget and the extra payment", async () => {
  await api("POST", "/api/money/balance", { amount: 50000 });
  for (const [category, amount] of [["groceries", 9000], ["fuel", 4000], ["eating out", 3200]] as const) await api("POST", "/api/money/entry", { kind: "expense", amount, category, date: "2027-01-15" });
  await api("POST", "/api/money/entry", { kind: "receipt", amount: 60000, category: "salary", date: "2027-01-01" });
  await api("POST", "/api/money/cards", { cards: [{ name: "Card A", owed: 40000, apr: 42, minimum: 2000 }, { name: "Card B", owed: 10000, apr: 36, minimum: 500 }] });
  const m = (await api("GET", "/api/money")).json.money;
  assert.equal(m.plan, null, "no recovery plan loaded");
  const a = m.advice;
  assert.ok(a, "advice exists without a plan");
  assert.equal(a.basedOn, "2027-01");
  assert.equal(a.lastMonthSpend, 1620000);
  assert.equal(a.budget, 1600000, "last month's spending, rounded to ₹500");
  assert.equal(a.extraTo, "Card A", "the extra goes to the highest-APR card");
  assert.equal(a.income - a.bills - a.budget, a.reserve + a.extra, "every rupee is placed");
  assert.equal(a.approved, false);
  assert.equal(a.categories[0].category, "groceries");

  const ok = await api("POST", "/api/money/month-advice");
  assert.match(ok.json.text, /^Approved: ₹16,000 for everyday spending in February/);
  assert.equal(ok.json.money.advice.approved, true);
  assert.equal(ok.json.money.livingMonthly, 1600000, "the spending limit now uses the approved budget");
  const s = await state();
  assert.ok(s.tasks.some((t: any) => t.title.startsWith("Pay ₹") && t.title.endsWith("extra on Card A") && t.deadline === "2027-02-28"));
  assert.match(String((brainFacts(getDb("personal"), "2027-02-03")!.money as any).month_advice), /^Approved for 2027-02/);

  // From the 25th the advice is for the coming month, learnt from this one so far.
  await api("POST", "/api/money/entry", { kind: "expense", amount: 5000, category: "groceries", date: "2027-02-20" });
  process.env.NIKKI_FAKE_NOW = "2027-02-26T04:30:00Z";
  const next = (await api("GET", "/api/money")).json.money.advice;
  assert.equal(next.month, "2027-03");
  assert.equal(next.basedOn, "2027-02");
  assert.equal(next.soFar, true);
  assert.equal(next.approved, false, "a new month needs its own approval");
});

test("review 27 Dec: money told earlier the same day is already in a balance given later (a morning receipt is not added again)", async () => {
  process.env.NIKKI_FAKE_NOW = "2027-02-03T04:30:00Z";
  (await import("../money/ledger.js")).setLivingMonthly(getDb("personal"), 1800000);
  await api("POST", "/api/money/balance", { amount: 6000, date: "2027-01-30" });
  await api("POST", "/api/money/entry", { kind: "receipt", amount: 3000, category: "coaching" }); // morning
  await api("POST", "/api/money/entry", { kind: "expense", amount: 500, category: "food" }); // morning
  process.env.NIKKI_FAKE_NOW = "2027-02-03T12:40:00Z";
  let m = (await api("POST", "/api/money/balance", { amount: 41200 })).json.money;
  assert.equal(m.cash.amount, 4120000, "the evening balance already includes the morning's money");
  assert.equal(m.cash.balance, 4120000);
  assert.equal(m.safe.living.spent, 0, "the morning's spend is in the balance, so it isn't taken off the budget again");
  process.env.NIKKI_FAKE_NOW = "2027-02-03T14:00:00Z";
  m = (await api("POST", "/api/money/entry", { kind: "expense", amount: 400, category: "food" })).json.money;
  assert.equal(m.cash.amount, 4080000, "a spend after the balance lowers it");
  assert.equal(m.cash.afterOut, 40000);
  assert.equal(m.safe.living.spent, 40000);
});

test("review 27 Dec: cards named only as monthly bills (three of them) are listed as cards", async () => {
  const { setCardBill } = await import("../money/ledger.js");
  const db = getDb("personal");
  await api("POST", "/api/money/balance", { amount: 10000 });
  for (const [n, d] of [["Bank A", 10], ["Bank B", 24], ["Bank C", 7]] as const) setCardBill(db, n, null, d, "2027-02-03");
  let cards = (await api("GET", "/api/money")).json.money.cards;
  assert.deepEqual(cards.map((c: any) => c.name).sort(), ["Bank A", "Bank B", "Bank C"]);
  assert.equal(cards.find((c: any) => c.name === "Bank A").dueDay, 10);
  // Filling one in from the register keeps one row per card.
  cards = (await api("POST", "/api/money/cards", { cards: [{ name: "Bank A", owed: 20000, apr: 40 }] })).json.money.cards;
  assert.equal(cards.length, 3);
  const a = cards.find((c: any) => c.name === "Bank A");
  assert.equal(a.owed, 2000000);
  assert.equal(a.dueDay, 10, "the day comes from the bill");
});

test("review 27 Dec: card debt from the bank's name, monthly subscriptions, and the weekly review against the plan", async () => {
  const { parseMoney, applyProposal, moneyAnswer } = await import("../money/chat.js");
  const db = getDb("personal");
  await api("POST", "/api/money/balance", { amount: 30000 });
  // "I owe Bank A …": a known bank name, no word "card" needed.
  const r = parseMoney(db, "I owe HDFC 40000 this month, minimum 2000", "2027-02-03") as any;
  assert.equal(r.proposal.type, "card_register");
  assert.deepEqual(r.proposal.cards.map((c: any) => [c.name, c.owed, c.minimum]), [["HDFC", 4000000, 200000]]);
  assert.equal(parseMoney(db, "HDFC balance 20k", "2027-02-03") && (parseMoney(db, "HDFC balance 20k", "2027-02-03") as any).proposal?.type === "card_register", false, "a bank balance is not card debt");

  // Subscriptions in dollars: Nikki asks for the rupee amount; in rupees, each becomes a monthly bill.
  const ask = await moneyAnswer(db, "my claude and chatgpt plans are 20 dollars each, auto debited every month", "2027-02-03");
  assert.match(ask!.text, /How much in rupees/);
  const add = parseMoney(db, "Claude ₹1,800 and ChatGPT ₹1,800 every month on the 5th", "2027-02-03") as any;
  assert.deepEqual(add.proposal.items.map((i: any) => [i.title, i.amount]), [["Claude", 180000], ["ChatGPT", 180000]]);
  applyProposal(db, add.proposal, "2027-02-03");
  const bills = (await api("GET", "/api/money")).json.money.templates ?? null;
  const rows = db.prepare("SELECT title, amount_paise, day_of_month FROM fin_due WHERE recurrence = 'monthly' AND category = 'subscriptions' ORDER BY title").all();
  assert.deepEqual(rows, [{ title: "ChatGPT", amount_paise: 180000, day_of_month: 5 }, { title: "Claude", amount_paise: 180000, day_of_month: 5 }]);
  void bills;
});

// Review 27 Dec (owner: the month plan and the balance must agree with the rest of Money). Invented figures only.
const examplePlan = (month: string) => ({
  project_name: "Example plan",
  plan_start: `${month}-01`,
  plan_end: `${month}-28`,
  tasks: [{ task_id: "EX-D01-MAIN", day: 1, planned_date: `${month}-02`, deadline: null, workstream: "Debt", task: "Example step.", expected_outcome: "Done.", estimated_minutes: 30, priority: "high", task_class: "seeded", goal_ids: ["EX-CASH"] }],
  goals: [{ goal_id: "EX-CASH", name: "Cash", metric_contracts: [] }],
  finance: {
    planning_inputs: { salary_net_inr: 60000, existing_coaching_receipts_inr: 8000, education_emi_inr: 50000, moratorium_status: "requested_unconfirmed", credit_cards_minimum_total_inr: 6000, solo_living_budget_inr: 18000, initial_emergency_reserve_inr: 25000 },
    baseline: { conditional_on: "example", months: [{ month, target_usable_income_inr: 68000, living_inr: 18000, card_minimums_inr: 6000, conditional_loan_payment_inr: 0, one_time_move_inr: 0, target_closing_cash_inr: 44000 }] },
  },
});

test("review 27 Dec: the month ahead follows the plan, lists every bill and keeps the unconfirmed EMI separate", async () => {
  const load = await api("POST", "/api/plan/load", examplePlan("2027-02"));
  assert.equal(load.status, 200, JSON.stringify(load.json));
  await api("POST", "/api/money/balance", { amount: 20000 });
  const a = (await api("GET", "/api/money")).json.money.advice;
  assert.ok(a, "advice exists with a plan, even with nothing told last month");
  assert.equal(a.fromPlan, true);
  assert.equal(a.budget, 1800000, "everyday spending is the plan's allowance, never ₹0 from a short record");
  assert.ok(a.emiIfDue && a.emiIfDue.amount === 5000000, "the EMI that depends on the bank is shown on its own");
  assert.ok(!a.billList.some((b: any) => /loan|emi/i.test(b.title)), "and is not in the bills");
  assert.equal(a.billList.reduce((s: number, b: any) => s + b.amount, 0), a.bills, "the bills add up to the total shown");
  assert.equal(a.reserve, a.income - a.bills - a.budget, "the plan keeps what's left");
  assert.equal(a.extra, 0);
  assert.equal(a.emiIfDue.after, a.reserve - 5000000);

  await api("POST", "/api/money/relief", { status: "approved", written: true });
  const b = (await api("GET", "/api/money")).json.money.advice;
  assert.equal(b.emiIfDue, null, "once the bank agrees, the EMI line goes away");
  assert.equal(b.bills, a.bills);
});

test("review 27 Dec: a new balance is compared with what Nikki expected, and the difference is shown, not invented as entries", async () => {
  await api("POST", "/api/money/balance", { amount: 9000, date: "2027-01-28" });
  await api("POST", "/api/money/entry", { kind: "expense", amount: 1000, category: "food", date: "2027-01-30" });
  process.env.NIKKI_FAKE_NOW = "2027-02-03T10:30:00Z";
  await api("POST", "/api/money/balance", { amount: 31000 });
  const m = (await api("GET", "/api/money")).json.money;
  assert.equal(m.cash.amount, 3100000, "Nikki goes by the bank");
  assert.deepEqual(m.cash.gap, { since: "2027-01-28", sinceAmount: 900000, expected: 800000, gap: 2300000 });
  assert.equal(m.month.untold, 2300000, "this month's tile can say the balance rose by more than was told");
  assert.equal(m.month.income, 0, "no entry was invented");

  // Telling Nikki later what it was shrinks the gap, so nothing is counted twice.
  await api("POST", "/api/money/entry", { kind: "receipt", amount: 23000, category: "salary", date: "2027-02-01" });
  const m2 = (await api("GET", "/api/money")).json.money;
  assert.equal(m2.cash.gap, null);
  assert.equal(m2.cash.amount, 3100000);
});

test("review 27 Dec: telling Nikki a balance in chat says how far it is from what she expected", async () => {
  await api("POST", "/api/money/balance", { amount: 9000, date: "2027-01-28" });
  await chat("my balance today is 31000");
  const r = await chat("Yes, all accounts together");
  const text = JSON.stringify(r.json.state.messages.at(-1));
  assert.match(text, /I expected ₹9,000 from your January 28 balance/);
  assert.match(text, /₹22,000 more came in/);
});

test("expert plans 28 Dec: a goal's draft goes through research and the review panel before it is shown", async () => {
  const calls: any[] = [];
  const draft = marathon;
  const reviewed = { ...marathon, target_date: "2027-06-06", milestones: [...marathon.milestones, { id: "", ref: "m3", title: "Race day", target_date: "2027-06-06", remove: false }] };
  setProvider({
    name: "fake",
    model: "fake",
    generate: async (req: any) => {
      calls.push(req);
      if (req.workflow === "plan_research") return { model: "fake", text: "- First-time half marathon training usually takes 12–20 weeks (https://example.org/training)" };
      if (req.workflow === "plan_review")
        return { model: "fake", text: JSON.stringify({ verdict: "Doable, but not by March.", changes: ["Moved race day to June: beginners need 12–20 weeks."], earliest: "2027-05-02", likely: "2027-06-06", stretch_note: "March 1 is earlier than realistic.", assumptions: ["You can run 3 times a week"], sources: ["https://example.org/training"], project_plan: reviewed }) };
      return { model: "fake", text: JSON.stringify({ ...blank, message: "Here's a plan.", project_plan: draft }) };
    },
  });
  const r = await chat("I have a goal: run a half marathon by March");
  const last = r.json.state.messages.at(-1);
  assert.deepEqual(calls.map((c) => c.workflow ?? "planner"), ["planner", "plan_research", "plan_review"]);
  assert.equal(calls[1].webSearch, 3, "at most three searches");
  assert.equal(calls[1].freeText, true);
  assert.match(last.text, /Checked by my review panel .*with research: Doable, but not by March\./);
  assert.match(last.text, /Realistic finish: earliest May 2, 2027, likely June 6, 2027\./);
  assert.match(last.text, /Sources: https:\/\/example\.org\/training/);
  assert.match(JSON.stringify(r.json.state.proposal), /Race day/, "the reviewed plan is the one proposed");
});

test("expert plans 28 Dec: if the review fails, Nikki says the draft isn't reviewed (never a silent expert label)", async () => {
  setProvider({
    name: "fake",
    model: "fake",
    generate: async (req: any) => {
      if (req.workflow === "plan_research" || req.workflow === "plan_review") throw new Error("down");
      return { model: "fake", text: JSON.stringify({ ...blank, message: "Here's a plan.", project_plan: marathon }) };
    },
  });
  const r = await chat("I have a goal: run a half marathon");
  const last = r.json.state.messages.at(-1);
  assert.match(last.text, /not yet reviewed/);
  assert.doesNotMatch(last.text, /Checked by my review panel/);
});

test("expert review 28 Dec: the loan pause's end is watched against the land sale, and card interest is estimated", async () => {
  await api("POST", "/api/plan/load", examplePlan("2027-02"));
  await api("POST", "/api/money/relief", { status: "approved", until: "2027-03-31", written: true });
  const lines = watchLines(getDb("personal"), "2027-02-03");
  assert.match(lines[0], /^The education loan pause ends March 31; then the ₹50,000 EMI is due again\. The land sale hasn't started in Nikki yet\. The pause can't be extended, so if there's no sale agreement by February 14, start keeping your cash for the EMI\./);
  assert.match(watchLines(getDb("personal"), "2027-03-01")[0], /If there's no sale agreement yet, keep your cash for the EMI, pay only card minimums/);
  assert.ok(!watchLines(getDb("personal"), "2026-12-20").some((l) => l.includes("loan pause")), "quiet until 90 days before");
  await api("POST", "/api/money/cards", { cards: [{ name: "Card A", owed: 40000, minimum: 2000 }] });
  const m = (await api("GET", "/api/money")).json.money;
  assert.deepEqual(m.cardInterest, { low: 140000, high: 150000 });
  assert.ok(m.advice.lines.some((l: string) => l.startsWith("Your cards cost about ₹1,400 a month in interest.")));
});

test("live check 28 Dec: no pause end date means no loan pause warning, and a move fund range never shows ₹NaN", async () => {
  const plan = examplePlan("2027-02");
  plan.goals = [{ goal_id: "EX-FAMILY", name: "Move", metric_contracts: [{ milestone_id: "MOVE-01", metric: "Savings for the move, reserve included", unit: "INR range", target: [90000, 110000], target_date: null }] }] as never;
  await api("POST", "/api/plan/load", plan);
  await api("POST", "/api/money/relief", { status: "approved", written: false });
  assert.ok(!watchLines(getDb("personal"), "2027-02-03").some((l) => l.includes("loan pause")), "the plan's end date is not the pause's end date");
  await api("POST", "/api/money/balance", { amount: 20000 });
  const m = (await api("GET", "/api/money")).json.money;
  const line = m.goals.find((g: { id: string }) => g.id === "EX-FAMILY").line as string;
  assert.ok(!line.includes("NaN"), line);
  assert.match(line, /needs ₹90,000 or more/);
});

test("live check 28 Dec: a plan whose monthly targets run past its steps reports the later end", async () => {
  const plan = examplePlan("2027-02");
  plan.finance.baseline.months.push({ ...plan.finance.baseline.months[0], month: "2027-04" });
  await api("POST", "/api/plan/load", plan);
  const m = (await api("GET", "/api/money")).json.money;
  assert.equal(m.plan.end, "2027-02-28");
  assert.equal(m.plan.targetsEnd, "2027-04-30");
});
