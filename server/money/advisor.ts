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

export function monthAdvice(db: DB, today: string): MonthAdvice | null {
  const ahead = Number(today.slice(8, 10)) >= ADVISE_NEXT_FROM_DAY;
  const month = ahead ? nextMonthOf(today.slice(0, 7)) : today.slice(0, 7);
  const last = prevMonth(month);
  const entries = listEntries(db);
  const lastAct = monthActuals(entries, last);
  if (lastAct.spend <= 0 && lastAct.income <= 0) return null; // nothing to learn from yet
  const moratorium = getMoratorium(db);
  const occ = listOccurrences(db).filter((d) => d.month === month && d.status !== "removed");
  const expectedIn = occ.filter((d) => d.direction === "in").reduce((a, d) => a + (d.amount ?? 0), 0);
  const income = expectedIn > 0 ? expectedIn : lastAct.income;
  const incomeBasis = expectedIn > 0 ? `expected in ${monthName(month)}` : lastAct.income > 0 ? `what came in during ${monthName(last)}${ahead ? " so far" : ""}` : "not known";
  const bills = occ
    .filter((d) => d.direction === "out" && !(d.condition === "moratorium" && moratorium.status === "approved"))
    .reduce((a, d) => a + (d.amount ?? 0), 0);
  const left = income - bills;
  let budget = round500(lastAct.spend) || getLivingMonthly(db);
  let reserve = 0;
  let extra = 0;
  const cards = listCards(db).filter((c) => (c.owed ?? 0) > 0);
  // Highest interest first when the rates are known; otherwise the smallest balance first, so one card is cleared soonest.
  const byApr = cards.some((c) => c.apr !== null);
  const top = [...cards].sort((a, b) => (byApr ? (b.apr ?? -1) - (a.apr ?? -1) : (a.owed ?? 0) - (b.owed ?? 0)))[0] ?? null;
  const lines: string[] = [];
  if (income > 0) {
    if (budget > left) {
      budget = Math.max(0, round500(left));
      lines.push(`Money is tight: after ${monthName(month)}'s bills only ${rupees(Math.max(0, left))} is left, so the everyday budget is cut to that. Nothing goes to extra payments or savings.`);
    } else {
      const rest = left - budget;
      reserve = round500(rest * RESERVE_SHARE);
      extra = Math.max(0, rest - reserve);
    }
  } else lines.push(`Income for ${monthName(month)} isn't known, so this is only an everyday budget. Tell me what you expect to come in.`);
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
    lastMonthSpend: lastAct.spend,
    budget,
    reserve,
    extra,
    extraTo: extra > 0 ? (top ? top.name : "savings") : null,
    extraWhy: extra > 0 ? (top ? (byApr ? `${top.name} has the highest interest${top.apr !== null ? ` (${top.apr}% a year)` : ""}, so every rupee there saves the most.` : `${top.name} has the smallest balance, so it is cleared first and that minimum stops.`) : "No card is owed, so what's left goes to savings.") : null,
    categories,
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
