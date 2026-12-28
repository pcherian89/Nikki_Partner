import type { DB } from "../db.js";
import { createTask, getSetting, setSetting } from "../db.js";
import type { MonthAdvice } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { monthActuals } from "./calc.js";
import { getLivingMonthly, listCards, listEntries, listOccurrences, getMoratorium, setLivingMonthly } from "./ledger.js";

/**
 * The money advisor, every month, with or without a plan (27 Dec, Pothen: "money should be my financial advisor for
 * ever"). Code proposes the month from what really happened last month: everyday budget from last month's spending
 * (never above what's left after this month's bills), part of what's left kept as a reserve, and the rest to the
 * highest-APR card while any card is owed (otherwise to savings). Nothing changes until you approve it with a tap;
 * approving sets the monthly everyday budget the spending limit already uses, and adds one task for the extra payment.
 */

const RESERVE_SHARE = 0.3;
const round500 = (p: number) => Math.round(p / 50000) * 50000;
const prevMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
};
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });

/** From the 25th the advice is for the coming month, learnt from this month (nearly complete by then). */
const ADVISE_NEXT_FROM_DAY = 25;
const nextMonthOf = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};

/** The loaded plan's month (living allowance and the cash it aims to end with), when the plan covers that month. */
function planMonth(db: DB, month: string): { living: number; closing: number | null } | null {
  const row = db.prepare("SELECT data FROM fin_forecasts WHERE kind = 'baseline' ORDER BY created_at LIMIT 1").get() as { data: string } | undefined;
  if (!row) return null;
  const m = (JSON.parse(row.data) as { months: Record<string, number | string>[] }).months.find((x) => x.month === month);
  if (!m) return null;
  const p = (k: string) => (m[k] === undefined || m[k] === null ? null : Math.round(Number(m[k]) * 100));
  return { living: p("living_inr") ?? 0, closing: p("target_closing_cash_inr") };
}

/**
 * 27 Dec review (owner: "what is this January plan"): the month plan must agree with the rest of Money.
 * - The EMI that only falls due if the bank doesn't pause it is shown on its own, exactly as "Where you stand" does,
 *   never mixed into the bills (it was added to them, which cut everyday spending to ₹0).
 * - With a plan loaded, everyday spending is the plan's allowance, not what you happened to tell Nikki last month
 *   (that is only part of what you spent). Without a plan: your everyday budget, or last month's spending.
 * - The bills are listed one by one so every total can be checked.
 */
export function monthAdvice(db: DB, today: string): MonthAdvice | null {
  const ahead = Number(today.slice(8, 10)) >= ADVISE_NEXT_FROM_DAY;
  const month = ahead ? nextMonthOf(today.slice(0, 7)) : today.slice(0, 7);
  const last = prevMonth(month);
  const entries = listEntries(db);
  const lastAct = monthActuals(entries, last);
  const plan = planMonth(db, month);
  if (!plan && lastAct.spend <= 0 && lastAct.income <= 0) return null; // nothing to learn from yet
  const moratorium = getMoratorium(db);
  const occ = listOccurrences(db).filter((d) => d.month === month && d.status !== "removed");
  const expectedIn = occ.filter((d) => d.direction === "in").reduce((a, d) => a + (d.amount ?? 0), 0);
  const income = expectedIn > 0 ? expectedIn : lastAct.income;
  const incomeBasis = expectedIn > 0 ? `expected in ${monthName(month)}` : lastAct.income > 0 ? `what came in during ${monthName(last)}${ahead ? " so far" : ""}` : "not known";
  const outs = occ.filter((d) => d.direction === "out" && !(d.condition === "moratorium" && moratorium.status === "approved"));
  // Only if the bank says no (or hasn't answered): the paused EMI. A refusal makes it an ordinary bill.
  const ifRefused = moratorium.status === "denied" ? [] : outs.filter((d) => d.condition === "moratorium");
  const regular = outs.filter((d) => !ifRefused.includes(d));
  const billList = regular.map((d) => ({ title: d.title, amount: d.amount ?? 0, date: d.dueDate })).filter((b) => b.amount > 0).sort((a, b) => b.amount - a.amount);
  const bills = billList.reduce((a, b) => a + b.amount, 0);
  const emi = ifRefused.reduce((a, d) => a + (d.amount ?? 0), 0);
  const left = income - bills;
  const living = getLivingMonthly(db);
  let budget: number;
  let budgetBasis: string;
  if (plan && plan.living > 0) {
    budget = plan.living;
    budgetBasis = "what your plan allows";
  } else if (living > 0) {
    budget = living;
    budgetBasis = "your everyday budget";
  } else {
    budget = round500(lastAct.spend);
    budgetBasis = `what you told Nikki you spent in ${monthName(last)}${ahead ? " so far" : ""}`;
  }
  let reserve = 0;
  let extra = 0;
  const cards = listCards(db).filter((c) => (c.owed ?? 0) > 0);
  // Highest interest first when the rates are known; otherwise the smallest balance first, so one card is cleared soonest.
  const byApr = cards.some((c) => c.apr !== null);
  const top = [...cards].sort((a, b) => (byApr ? (b.apr ?? -1) - (a.apr ?? -1) : (a.owed ?? 0) - (b.owed ?? 0)))[0] ?? null;
  const lines: string[] = [];
  const afterAll = left - budget;
  if (income > 0) {
    if (afterAll < 0) {
      lines.push(`${monthName(month)} is short by ${rupees(-afterAll)}: the bills and everyday spending come to more than what's coming in. The money you have now has to cover the gap, so keep your spending to the limit.`);
    } else if (plan) {
      // The plan already decides what happens to what's left: it is kept as cash (its target for the month's end).
      reserve = afterAll;
      lines.push(`What's left is your savings cushion: keep it in the bank.${plan.closing !== null ? ` Your plan aims for ${rupees(plan.closing)} in the bank at the end of ${monthName(month)}.` : ""}`);
      // Expert review (28 Dec): high-interest cards against cash kept for when the loan pause ends.
      const owed = cards.reduce((t, c) => t + (c.owed ?? 0), 0);
      if (owed > 0 && moratorium.status === "approved")
        lines.push(`Your cards cost about ${rupees(Math.round((owed * 0.035) / 10000) * 10000)} a month in interest. Keep your plan's emergency reserve, and keep the rest in the bank until the land sale has a signed agreement and advance: it protects you when the loan pause ends. Once it does, use what's above the reserve to clear the cards, smallest first.`);
    } else {
      reserve = round500(afterAll * RESERVE_SHARE);
      extra = Math.max(0, afterAll - reserve);
    }
  } else lines.push(`Income for ${monthName(month)} isn't known, so this is only an everyday budget. Tell me what you expect to come in.`);
  const emiIfDue = emi > 0 ? { amount: emi, after: afterAll - emi } : null;
  if (emiIfDue) {
    lines.push(
      emiIfDue.after >= 0
        ? `If the bank doesn't pause the education loan EMI, ${rupees(emi)} more is due; that would use ${rupees(emi)} of what's left.`
        : `If the bank doesn't pause the education loan EMI, ${rupees(emi)} more is due and ${monthName(month)} would be short by ${rupees(-emiIfDue.after)}. When you tell Nikki the bank has agreed, this goes away.`,
    );
  }
  const share = lastAct.spend > 0 ? budget / lastAct.spend : 1;
  const categories = Object.entries(lastAct.spendByCategory)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([category, spent]) => ({ category, lastMonth: spent, proposed: round500(spent * share) }));
  const approved = getSetting(db, `fin_month_advice_ok:${month}`);
  return {
    month,
    basedOn: last,
    soFar: ahead,
    income,
    incomeBasis,
    bills,
    billList,
    emiIfDue,
    lastMonthSpend: lastAct.spend,
    budget,
    budgetBasis,
    fromPlan: !!plan,
    planClosing: plan?.closing ?? null,
    reserve,
    extra,
    extraTo: extra > 0 ? (top ? top.name : "savings") : null,
    extraWhy: extra > 0 ? (top ? (byApr ? `${top.name} has the highest interest${top.apr !== null ? ` (${top.apr}% a year)` : ""}, so every rupee there saves the most.` : `${top.name} has the smallest balance, so it is cleared first and that minimum stops.`) : "No card is owed, so what's left goes to savings.") : null,
    categories: plan ? [] : categories,
    lines,
    approved: !!approved,
  };
}

export function approveMonthAdvice(db: DB, today: string): string {
  const a = monthAdvice(db, today);
  if (!a) return "There isn't enough from last month to advise on yet.";
  if (a.approved) return "This month's money plan is already approved.";
  setLivingMonthly(db, a.budget);
  if (a.extra > 0) {
    const [y, m] = a.month.split("-").map(Number);
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    createTask(db, { title: a.extraTo === "savings" ? `Move ${rupees(a.extra)} to savings` : `Pay ${rupees(a.extra)} extra on ${a.extraTo}`, deadline: end, priority: "normal", source: "nikki" });
  }
  setSetting(db, `fin_month_advice_ok:${a.month}`, JSON.stringify({ at: today, budget: a.budget, reserve: a.reserve, extra: a.extra }));
  return `Approved: ${rupees(a.budget)} for everyday spending in ${monthName(a.month)}${a.reserve ? `, ${rupees(a.reserve)} kept as a reserve` : ""}${a.extra ? `, ${rupees(a.extra)} to ${a.extraTo}` : ""}.`;
}
