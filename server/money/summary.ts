import type { DB } from "../db.js";
import { getSetting } from "../db.js";
import type { MoneyState, GoalStatusView, MoneyAsk, MoneyDetail } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { addDaysIso, balanceGaps, isAfter, monthActuals, reconciledCash, safeToSpend, type CashResult, type Moratorium, type SafeResult } from "./calc.js";
import { listFillIns } from "./fillin.js";
import { bankAnsweredOn, listCards, duesForCalc, ensureOccurrences, getLivingMonthly, getLivingOverride, getMoratorium, listAccounts, listEarmarks, listEntries, listOccurrences, listSnapshots, listTemplates } from "./ledger.js";
import { getPlanMeta, listPlanItems } from "./plan.js";
import { settleBillTasks } from "./bills.js";
import { monthAdvice } from "./advisor.js";
import { evaluateGoals } from "./health.js";
import { listClosedMonths, listSuggestions, monthToClose, nextPlanDraft, noticeEvents, weekReview } from "./rules.js";

/**
 * Everything the Money section on Home and the Money page show, computed in one place by the calculator. The status
 * of each goal comes from the goal checks (health.ts): judged on evidence, never green without it.
 */

const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });
const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

function compute(db: DB, today: string) {
  ensureOccurrences(db, today);
  settleBillTasks(db, today);
  const accounts = listAccounts(db);
  const snaps = listSnapshots(db);
  const entries = listEntries(db);
  const cash = reconciledCash(accounts, snaps, entries, today);
  const moratorium = getMoratorium(db);
  const dues = duesForCalc(db, today);
  const since = cash.asOfDate && cash.asOfDate <= today ? cash.asOfDate : today;
  // Spent since the balance: on the balance's own day, only what was told after it (the rest is already in it).
  const spent = entries
    // Monthly bills you paid (subscriptions, autopays) are bills, not everyday spending: they never lower your limit.
    .filter((e) => e.kind === "expense" && e.category !== "subscriptions" && !e.dueId && e.date <= today && (cash.asOfDate && cash.asOf && since === cash.asOfDate ? isAfter(e, { asOfDate: since, asOf: cash.asOf }) : e.date >= since))
    .reduce((a, e) => a + e.amount, 0);
  const safe = safeToSpend({ cash, dues, earmarks: listEarmarks(db), today, livingMonthly: getLivingMonthly(db), livingOverride: getLivingOverride(db), moratorium, spentSince: { since, amount: spent } });
  return { accounts, snaps, entries, cash, moratorium, dues, safe };
}

/** Days Nikki waits before asking about the bank again after "still waiting". */
const BANK_REASK_DAYS = 3;

function asks(db: DB, today: string, cash: CashResult, m: Moratorium, hasPlan: boolean): MoneyAsk[] {
  const out: MoneyAsk[] = [];
  const toClose = monthToClose(db, today);
  if (toClose) out.push({ kind: "month_close", text: `Close ${monthName(toClose)}: what was your total bank balance at the end of the month?`, id: toClose });
  if (cash.amount === null) out.push({ kind: "balance", text: "What's your bank balance today? It can be one account or all of them together." });
  else if (cash.stale) out.push({ kind: "balance", text: `Your last balance is from ${shortDate(cash.asOfDate!)}. What is it today?` });
  // After you answer "still waiting" (or "approved, not in writing"), Nikki asks again after BANK_REASK_DAYS days.
  const answered = bankAnsweredOn(db);
  const askBank = !answered || addDaysIso(answered, BANK_REASK_DAYS) <= today;
  if (!askBank) {
    /* answered recently */
  } else if (hasPlan && (m.status === "pending" || m.status === "unknown")) out.push({ kind: "bank", text: "Has the bank replied about pausing your education loan EMI (the moratorium)?" });
  else if (m.status === "approved" && !m.written) out.push({ kind: "bank", text: "Do you have the bank's approval in writing yet?" });
  // A bill whose day has passed and isn't marked paid: ask, rather than keep counting it as due (asked again after 3 days).
  for (const d of listOccurrences(db)) {
    if (d.direction !== "out" || d.status !== "open" || !d.dueDate || d.dueDate >= today || d.dueDate < addDaysIso(today, -45)) continue;
    if (d.condition === "moratorium" && m.status === "approved") continue;
    const asked = getSetting(db, `bill_asked:${d.id}`);
    if (asked && addDaysIso(asked, 3) > today) continue;
    out.push({ kind: "bill_paid", text: `Did you pay ${d.title} (${rupees((d.amount ?? 0) - d.paid)}, due ${shortDate(d.dueDate)})? Until you say so, Nikki counts it as still due.`, id: d.id });
  }
  const salary = listTemplates(db).find((t) => t.direction === "in" && t.category === "salary");
  if (salary && !salary.dayOfMonth) out.push({ kind: "salary_day", text: "Which day of the month does your salary usually arrive?", id: salary.id });
  const due = listTemplates(db).find((t) => t.direction === "out" && t.category === "card_minimum" && !t.dayOfMonth);
  if (due) out.push({ kind: "card_day", text: "Roughly which day of the month are your card payments due?", id: due.id });
  return out;
}

export function moneyState(db: DB, today: string): MoneyState {
  const meta = getPlanMeta(db);
  const hasRecords = !!(db.prepare("SELECT 1 FROM fin_snapshots LIMIT 1").get() || db.prepare("SELECT 1 FROM fin_due LIMIT 1").get());
  if (!meta && !hasRecords) return { active: false, plan: null, cash: null, safe: null, cards: [], cardDebt: null, fillIns: [], spendByCategory: [], nextBills: [], month: null, goals: [], asks: [], moratorium: "unknown", suggestions: [], review: null, nextPlan: null, advice: null };
  const { cash, moratorium, dues, safe, accounts, snaps, entries } = compute(db, today);
  const month = today.slice(0, 7);
  const gaps = balanceGaps(accounts, snaps, entries);
  const lastGap = gaps.length && gaps[gaps.length - 1].date === cash.asOfDate ? gaps[gaps.length - 1] : null;
  const untold = gaps.filter((g) => g.date.startsWith(month)).reduce((a, g) => a + g.gap, 0);
  const cards = listCards(db).sort((a, b) => (b.apr ?? -1) - (a.apr ?? -1));
  const act = monthActuals(listEntries(db), month);
  const target = baselineMonth(db, month);
  const goals = evaluateGoals(db, { today, cash, safe, moratorium });
  // Something changed (the bank's answer, a shortfall, a review date)? Propose next steps once per event.
  noticeEvents(db, today, safe, goals);
  const nextBills = dues
    .filter((d) => d.direction === "out" && (d.amount ?? 0) - d.paid > 0 && !(d.condition === "moratorium" && moratorium.status === "approved"))
    .sort((a, b) => (a.dueDate ?? "9999") < (b.dueDate ?? "9999") ? -1 : 1)
    .slice(0, 3)
    .map((d) => ({ title: d.title, amount: (d.amount ?? 0) - d.paid, date: d.dueDate, conditional: d.condition === "moratorium" }));
  return {
    active: true,
    plan: meta ? { name: meta.name, start: meta.start, end: meta.end, targetsEnd: targetsEnd(db) } : null,
    cash: cash.amount === null ? null : { amount: cash.amount, asOfDate: cash.asOfDate!, stale: cash.stale, ageDays: cash.ageDays ?? 0, missing: cash.missing, balance: cash.amount - cash.afterIn + cash.afterOut, afterIn: cash.afterIn, afterOut: cash.afterOut, gap: lastGap ? { since: lastGap.prevDate, sinceAmount: lastGap.prevAmount, expected: lastGap.expected, gap: lastGap.gap } : null },
    safe: safe.known ? { spendable: safe.spendable, shortfall: safe.shortfall, horizonEnd: safe.horizonEnd, horizonReason: safe.horizonReason, ifEmiDue: safe.ifEmiDue, trusted: safe.trusted, planPerDay: safe.planPerDay, lines: safe.lines, living: safe.living ?? null, limit: safe.limit ?? null } : null,
    cards,
    cardDebt: cards.some((c) => c.owed !== null) ? cards.reduce((a, c) => a + (c.owed ?? 0), 0) : null,
    cardInterest: cards.some((c) => (c.owed ?? 0) > 0) ? cardInterest(cards.reduce((a, c) => a + (c.owed ?? 0), 0)) : null,
    fillIns: listFillIns(db, today),
    spendByCategory: byCategory(listEntries(db), month),
    nextBills,
    month: { month, income: act.income, spend: act.spend, debtPaid: act.debtPaid, untold, targetIncome: target?.income ?? null, targetSpend: target ? target.living + target.cards : null, targetClosing: target?.closing ?? null },
    goals,
    asks: asks(db, today, cash, moratorium, !!meta),
    moratorium: moratorium.status,
    suggestions: listSuggestions(db, today),
    review: weekReview(db, today, goals),
    nextPlan: nextPlanDraft(db, today, goals),
    advice: safeAdvice(db, today),
  };
}

/** Usual Indian card rates on a carried balance: 3.5%–3.75% a month (42%–45% a year). An estimate, rounded to ₹100. */
export const cardInterest = (owed: number) => ({ low: Math.round((owed * 0.035) / 10000) * 10000, high: Math.round((owed * 0.0375) / 10000) * 10000 });

function byCategory(entries: { kind: string; category: string; amount: number; date: string }[], month: string) {
  const sums = new Map<string, number>();
  for (const e of entries) if (e.kind === "expense" && e.date.startsWith(month)) sums.set(e.category, (sums.get(e.category) ?? 0) + e.amount);
  return [...sums].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
}

/** The last day of the plan's last monthly target (null without a baseline). */
export function targetsEnd(db: DB): string | null {
  const row = db.prepare("SELECT data FROM fin_forecasts WHERE kind = 'baseline' ORDER BY created_at LIMIT 1").get() as { data: string } | undefined;
  const last = row ? (JSON.parse(row.data) as { months: { month: string }[] }).months.map((m) => m.month).sort().pop() : undefined;
  return last && /^\d{4}-\d{2}$/.test(last) ? new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0)).toISOString().slice(0, 10) : null;
}

function baselineMonth(db: DB, month: string) {
  const row = db.prepare("SELECT data FROM fin_forecasts WHERE kind = 'baseline' ORDER BY created_at LIMIT 1").get() as { data: string } | undefined;
  if (!row) return null;
  const months = (JSON.parse(row.data) as { months: Record<string, number | string>[] }).months;
  const m = months.find((x) => x.month === month);
  if (!m) return null;
  const p = (k: string) => Math.round(Number(m[k] ?? 0) * 100);
  return { income: p("target_usable_income_inr"), living: p("living_inr"), cards: p("card_minimums_inr"), closing: p("target_closing_cash_inr") };
}

/** The Money page: the summary plus accounts, recent entries, all upcoming bills and income, and the baseline months. */
export function moneyDetail(db: DB, today: string): MoneyDetail {
  const s = moneyState(db, today);
  const accounts = listAccounts(db);
  const snaps = listSnapshots(db);
  const latest = (id: string) => [...snaps].reverse().find((x) => x.scope === "account" && x.accountId === id);
  const total = [...snaps].reverse().find((x) => x.scope === "total");
  const row = db.prepare("SELECT data FROM fin_forecasts WHERE kind = 'baseline' ORDER BY created_at LIMIT 1").get() as { data: string } | undefined;
  const base = row ? (JSON.parse(row.data) as { months: Record<string, number | string>[]; conditionalOn: string }) : null;
  const entries = listEntries(db, { since: `${today.slice(0, 7)}-01` });
  const prev = listEntries(db).filter((e) => e.date < `${today.slice(0, 7)}-01`).slice(-10);
  const m = getMoratorium(db);
  const items = listPlanItems(db);
  return {
    ...s,
    accounts: accounts.map((a) => {
      const l = latest(a.id);
      return { id: a.id, alias: a.alias, kind: a.kind, balance: l ? { amount: l.amount, asOfDate: l.asOfDate, snapshotId: l.id } : null };
    }),
    totalSnapshot: total ? { amount: total.amount, asOfDate: total.asOfDate, snapshotId: total.id } : null,
    entries: [...prev, ...entries].reverse().map((e) => ({ id: e.id, date: e.date, kind: e.kind, category: e.category, amount: e.amount, account: accounts.find((a) => a.id === e.accountId)?.alias ?? null, toAccount: accounts.find((a) => a.id === e.toAccountId)?.alias ?? null, note: e.note, inSnapshot: e.inSnapshot })),
    upcoming: listOccurrences(db)
      .filter((d) => d.status === "open" && (!d.dueDate || d.dueDate >= today) && !(d.templateId && d.month && d.month < today.slice(0, 7)))
      .map((d) => ({ id: d.id, direction: d.direction, title: d.title, amount: d.amount === null ? null : d.amount - d.paid, date: d.dueDate, month: d.month, confirmed: d.confirmed, conditional: d.condition === "moratorium" })),
    earmarks: listEarmarks(db).map((e) => ({ id: e.id, name: e.name, amount: e.amount })),
    livingMonthly: getLivingMonthly(db),
    loanRelief: { status: m.status, from: m.from, until: m.until, written: m.written },
    baseline: base
      ? {
          conditionalOn: base.conditionalOn,
          months: base.months.map((x) => ({ month: String(x.month), income: Math.round(Number(x.target_usable_income_inr) * 100), closing: Math.round(Number(x.target_closing_cash_inr) * 100) })),
        }
      : null,
    plan: s.plan,
    closedMonths: listClosedMonths(db),
    planProgress: items.length
      ? { total: items.length, done: items.filter((i) => i.status === "done").length, onList: items.filter((i) => i.status === "scheduled").length, sessions: items.filter((i) => i.session).length, nextUp: items.filter((i) => i.status === "planned").slice(0, 5).map((i) => ({ id: i.id, title: i.title, date: i.plannedDate })) }
      : null,
    windowDay: getSetting(db, "plan_window_day"),
  };
}

function safeAdvice(db: DB, today: string) {
  try {
    return monthAdvice(db, today);
  } catch {
    return null;
  }
}
