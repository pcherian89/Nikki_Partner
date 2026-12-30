/**
 * Local preview for the Money release screenshots. Runs Nikki with EXAMPLE data and no AI. Never run on a hosted
 * deployment. Usage: PREVIEW_SEED=/path/to/plan.json npx tsx scripts/preview-money.ts  (then open http://localhost:5199)
 * Without PREVIEW_SEED a small made-up plan is used. PREVIEW_EMPTY=1 shows Money before any balance is given;
 * PREVIEW_NOPLAN=1 shows it before the plan file is loaded. PREVIEW_SCENARIO=feb (with PREVIEW_NOW=2027-02-15T04:30:00Z)
 * shows six weeks in: January closed, a weekly review, suggestions and the next 30-day draft (all example figures).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-preview-money-"));
Object.assign(process.env, {
  DATABASE_PATH: path.join(tmp, "nikki.db"),
  ANTHROPIC_API_KEY: "",
  NIKKI_TEST: "1",
  NIKKI_FAKE_NOW: process.env.PREVIEW_NOW ?? "2026-12-21T04:30:00Z",
  PORT: "5199",
  NODE_ENV: "production",
});

const { app } = await import("../server/index.js");
const { getDb, saveProfile, getProfile, addMessage } = (await import("../server/db.js")) as any;
const { loadPlan, parseSeed } = await import("../server/money/plan.js");
const ledger = await import("../server/money/ledger.js");

const today = (process.env.NIKKI_FAKE_NOW ?? "").slice(0, 10);
const db = getDb("personal");
saveProfile(db, { ...getProfile(db), name: "Pothen", timezone: "Asia/Kolkata", workStart: "12:30", workEnd: "21:30" });

const made = {
  project_name: "Example Recovery Plan",
  plan_start: "2027-01-01",
  plan_end: "2027-03-01",
  tasks: Array.from({ length: 20 }, (_, i) => ({ task_id: `EX-D${String(i + 1).padStart(2, "0")}-MAIN`, day: i + 1, planned_date: `2027-01-${String(i + 1).padStart(2, "0")}`, deadline: null, workstream: i === 0 ? "Debt" : i % 3 ? "Career" : "Coaching", task: i === 0 ? "Confirm the lender's written terms and next payment date." : `Example plan step ${i + 1}.`, expected_outcome: "Done.", estimated_minutes: 45, priority: i === 0 ? "critical" : "high", task_class: "seeded", goal_ids: ["EX-DEBT"] })),
  goals: [
    { goal_id: "EX-DEBT", name: "Debt resolution", metric_contracts: [] },
    { goal_id: "EX-CASH", name: "Financial stability", metric_contracts: [{ milestone_id: "C1", metric: "Closing usable cash", target: 50000, target_date: "2027-03-31", checkpoints: [{ date: "2027-01", target: 20000 }] }] },
    { goal_id: "EX-CAREER", name: "Higher income", metric_contracts: [{ milestone_id: "K1", metric: "Applications", target: 20, target_date: "2027-02-15", checkpoints: [] }] },
  ],
  finance: {
    planning_inputs: { salary_net_inr: 60000, existing_coaching_receipts_inr: 8000, education_emi_inr: 50000, moratorium_status: "requested_unconfirmed", credit_cards_minimum_total_inr: 6000, solo_living_budget_inr: 18000, initial_emergency_reserve_inr: 25000 },
    baseline: { conditional_on: "example only", months: [{ month: "2027-01", target_usable_income_inr: 68000, living_inr: 18000, card_minimums_inr: 6000, conditional_loan_payment_inr: 0, one_time_move_inr: 0, target_closing_cash_inr: 44000 }] },
  },
};
const seed = process.env.PREVIEW_SEED ? JSON.parse(fs.readFileSync(process.env.PREVIEW_SEED, "utf8")) : made;
if (process.env.PREVIEW_SCENARIO === "feb") {
  const { syncPlanWindow } = await import("../server/money/plan.js");
  const { setMilestone } = await import("../server/money/health.js");
  const { closeMonth, raiseEvent } = await import("../server/money/rules.js");
  const { listTasks, updateTask } = (await import("../server/db.js")) as any;
  loadPlan(db, parseSeed(seed), "2026-12-18");
  for (let d = "2026-12-25"; d <= today; d = new Date(Date.parse(`${d}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)) syncPlanWindow(db, d, true);
  syncPlanWindow(db, today, true);
  for (const t of listTasks(db)) if (t.plannedDate && t.plannedDate < "2027-02-12") updateTask(db, t.id, { status: "done" });
  // Example figures only.
  ledger.addEntry(db, { date: "2027-01-01", kind: "receipt", category: "salary", amount: 8_500_000, accountId: null, toAccountId: null, inSnapshot: false, note: "salary" });
  ledger.addEntry(db, { date: "2027-01-20", kind: "receipt", category: "coaching", amount: 1_000_000, accountId: null, toAccountId: null, inSnapshot: false, note: "coaching" });
  ledger.addSnapshot(db, { scope: "total", accountId: null, amount: 5_200_000, asOfDate: "2027-01-31" });
  closeMonth(db, "2027-01");
  ledger.setMoratorium(db, { status: "approved", from: "2027-01-01", until: "2027-06-30", written: true }, "2027-01-08");
  ledger.addEntry(db, { date: "2027-02-01", kind: "receipt", category: "salary", amount: 8_500_000, accountId: null, toAccountId: null, inSnapshot: false, note: "salary" });
  ledger.addSnapshot(db, { scope: "total", accountId: null, amount: 9_800_000, asOfDate: "2027-02-14" });
  setMilestone(db, "FR27-DEBT", "DEBT-02", { verified: true }, "2027-01-03");
  setMilestone(db, "FR27-CAREER", "CAREER-01", { n: 24 }, "2027-02-14");
  setMilestone(db, "FR27-COACH", "COACH-01", { n: 1 }, "2027-02-14");
  setMilestone(db, "FR27-COACH", "COACH-02", { n: 0 }, "2027-02-14");
  raiseEvent(db, "JOB-INTERVIEW", "2027-02-14:example", today, "You mentioned an interview.");
} else if (process.env.PREVIEW_SCENARIO === "dec21") {
  // Example figures only: a small balance, card day 12 and salary day 28 set, the bank still waiting.
  loadPlan(db, parseSeed(seed), "2026-12-18");
  ledger.addSnapshot(db, { scope: "total", accountId: null, amount: 412_300, asOfDate: "2026-12-18" });
  for (const t of ledger.listTemplates(db)) {
    if (t.category === "card_minimum") ledger.updateTemplate(db, t.id, { dayOfMonth: 12, confirmed: true }, "2026-12");
    if (t.category === "salary") ledger.updateTemplate(db, t.id, { dayOfMonth: 28, confirmed: true }, "2026-12");
  }
  ledger.setMoratorium(db, { status: "pending", from: null, until: null, written: false }, "2026-12-17");
  // The morning note, a weekly class, and two spends typed in chat (all example figures).
  const { morningNote } = await import("../server/money/daily.js");
  const { moneyState } = await import("../server/money/summary.js");
  const { syncPlanWindow } = await import("../server/money/plan.js");
  const { syncMeetingSeries } = await import("../server/meetingSeries.js");
  for (const [id, d] of [["c1", "2026-12-14"], ["c2", "2026-12-16"], ["c3", "2026-12-18"]])
    db.prepare("INSERT INTO meetings (id, date, title, start, end, created_at, deleted, source) VALUES (?, ?, 'Evening class', '17:00', '17:45', '2026-12-10T08:00:00Z', 0, 'manual')").run(id, d);
  syncMeetingSeries(db, today);
  syncPlanWindow(db, today, true);
  morningNote(db, today, moneyState(db, today));
  const { moneyAnswer } = await import("../server/money/chat.js");
  addMessage(db, { role: "user", text: "Spent 450 on snacks and 300 on software", meta: { kind: "chat" } });
  const sp = await moneyAnswer(db, "Spent 450 on snacks and 300 on software", today);
  addMessage(db, { role: "assistant", text: sp!.text, meta: { kind: "chat", ...sp!.meta } });
} else if (process.env.PREVIEW_SCENARIO === "brain") {
  // One brain (27 Dec), example figures and INVENTED brokers only: a 9-day-old balance, a card-register plan step,
  // the land sale started, and three chat turns (an old-balance question, a card register, a broker update).
  seed.tasks[1] = { ...seed.tasks[1], task: "List all card balances, APRs and due dates.", planned_date: "2027-01-02" };
  loadPlan(db, parseSeed(seed), "2026-12-18");
  ledger.addSnapshot(db, { scope: "total", accountId: null, amount: 412_300, asOfDate: "2026-12-18" });
  ledger.setMoratorium(db, { status: "pending", from: null, until: null, written: false }, "2026-12-17");
  const land = await import("../server/land.js");
  land.addBrokers(db, "Example Realty, Town One, A\nSample Lands, Town Two, A\nDemo Homes, Town Three, A\nTest Plots, Town Four, B");
  if (process.env.PREVIEW_LANDDEADLINE) land.saveLandSettings(db, { deadline: process.env.PREVIEW_LANDDEADLINE });
  const { syncPlanWindow } = await import("../server/money/plan.js");
  syncPlanWindow(db, today, true);
  land.syncLandTasks(db, today);
  // An invented goal with a plan (a project), so every kind of plan shows.
  const { applyProjectDraft } = await import("../server/projects.js");
  applyProjectDraft(db, { projectId: null, title: "Run a half marathon", goal: "Finish a half marathon in under 2 hours 15 minutes by June 2027.", targetDate: "2027-06-13", assumptions: [], dependencies: [],
    milestones: [{ id: null, ref: "m1", title: "Run 5 km without stopping", targetDate: "2027-01-31" }, { id: null, ref: "m2", title: "Run 10 km", targetDate: "2027-03-15" }, { id: null, ref: "m3", title: "Race day", targetDate: "2027-06-13" }],
    tasks: [{ ref: "t1", title: "Buy running shoes", milestoneRef: "m1", priority: "normal", estimateMinutes: 60 }, { ref: "t2", title: "First 20-minute run", milestoneRef: "m1", priority: "normal", estimateMinutes: 30 }] } as any, { source: "user", tasksSource: "user" } as any);
  // Invented: the plan's numbers to track, and last month's spending for the monthly money advice.
  const ms = await import("../server/measures.js");
  const pid = (db.prepare("SELECT id FROM projects WHERE title = 'Run a half marathon'").get() as { id: string }).id;
  const run = ms.addMeasure(db, pid, { name: "Longest run", unit: "km", target: 21.1 });
  ms.logMeasure(db, run.id, 2, "2026-12-20");
  ms.logMeasure(db, run.id, 4.5, "2026-12-26");
  ms.addMeasure(db, pid, { name: "Runs this week", unit: "", target: 3 });
  for (const [category, amount] of [["groceries", 1_100_000], ["fuel", 450_000], ["eating out", 380_000], ["shopping", 270_000]] as const)
    ledger.addEntry(db, { date: "2026-12-14", kind: "expense", category, amount, accountId: null, toAccountId: null, inSnapshot: true, note: category });
  ledger.addEntry(db, { date: "2026-12-01", kind: "receipt", category: "salary", amount: 6_000_000, accountId: null, toAccountId: null, inSnapshot: true, note: "salary" });
  for (const [n, d] of [["Bank A", 10], ["Bank B", 24], ["Bank C", 7]] as const) ledger.setCardBill(db, n, null, d, today);
  const { moneyAnswer } = await import("../server/money/chat.js");
  for (const q of ["How much can I spend today?", "Beta replied"]) {
    if (q === "Beta replied") {
      const t = "Sample replied, has sold big plots, wants 2% fee";
      addMessage(db, { role: "user", text: t, meta: { kind: "chat" } });
      const r = land.landAnswer(db, t, today);
      addMessage(db, { role: "assistant", text: r!.text, meta: { kind: "chat" } });
      continue;
    }
    addMessage(db, { role: "user", text: q, meta: { kind: "chat" } });
    const a = await moneyAnswer(db, q, today);
    addMessage(db, { role: "assistant", text: a!.text, meta: { kind: "chat", ...a!.meta } });
  }
  if (process.env.PREVIEW_NEWBAL) {
    // Review 27 Dec: invented spends after the old balance, then today's balance, so the "expected vs bank" note shows.
    ledger.addEntry(db, { date: "2026-12-22", kind: "expense", category: "food", amount: 120_000, accountId: null, toAccountId: null, inSnapshot: false, note: "food" });
    ledger.addSnapshot(db, { scope: "total", accountId: null, amount: Number(process.env.PREVIEW_NEWBAL), asOfDate: today });
  }
} else if (!process.env.PREVIEW_NOPLAN) loadPlan(db, parseSeed(seed), today);

if (!process.env.PREVIEW_EMPTY && !process.env.PREVIEW_NOPLAN && !process.env.PREVIEW_SCENARIO) {
  // Example figures only (the brief's own illustration), never real balances.
  ledger.addSnapshot(db, { scope: "total", accountId: null, amount: 8_000_000, asOfDate: today });
  ledger.setLivingOverride(db, { amount: 1_500_000, until: "2027-01-31" });
  const acc = ledger.ensureAccount(db, "Salary account", "bank");
  ledger.addEntry(db, { date: today, kind: "expense", category: "groceries", amount: 350_000, accountId: acc.id, toAccountId: null, inSnapshot: true, note: "groceries" });
  addMessage(db, { role: "user", text: "Can I afford ₹15,000 for a trip?", meta: { kind: "chat" } });
  const { moneyAnswer } = await import("../server/money/chat.js");
  const a = await moneyAnswer(db, "Can I afford ₹15,000 for a trip?", today);
  addMessage(db, { role: "assistant", text: a!.text, meta: { kind: "chat", ...a!.meta } });
}

if (process.env.PREVIEW_AUTOPAY) {
  // Invented autopay email, to show Nikki's offer in chat.
  const { offerAutopays, parseAutopay } = await import("../server/money/autopay.js");
  const d = new Date(Date.now() - 2 * 864e5).toISOString();
  await offerAutopays(db, today, "Asia/Kolkata", async () => [parseAutopay("Auto Pay of INR 499.00 for EXAMPLEMUSIC* PREMIUM SUB processed", "", d)!]);
}

app.listen(5199, () => console.log("Preview on http://localhost:5199"));
