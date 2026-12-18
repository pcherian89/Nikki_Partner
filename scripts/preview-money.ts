/**
 * Local preview for the Money release screenshots. Runs Nikki with EXAMPLE data and no AI. Never run on a hosted
 * deployment. Usage: PREVIEW_SEED=/path/to/plan.json npx tsx scripts/preview-money.ts  (then open http://localhost:5199)
 * Without PREVIEW_SEED a small made-up plan is used. PREVIEW_EMPTY=1 shows Money before any balance is given;
 * PREVIEW_NOPLAN=1 shows it before the plan file is loaded.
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
if (!process.env.PREVIEW_NOPLAN) loadPlan(db, parseSeed(seed), today);

if (!process.env.PREVIEW_EMPTY && !process.env.PREVIEW_NOPLAN) {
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

app.listen(5199, () => console.log("Preview on http://localhost:5199"));
