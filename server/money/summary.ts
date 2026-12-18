import type { DB } from "../db.js";
import { getSetting } from "../db.js";
import type { MoneyState, GoalStatusView, MoneyAsk, MoneyDetail } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { addDaysIso, monthActuals, reconciledCash, safeToSpend, type CashResult, type Moratorium, type SafeResult } from "./calc.js";
import { bankAnsweredOn, duesForCalc, ensureOccurrences, getLivingMonthly, getLivingOverride, getMoratorium, listAccounts, listEarmarks, listEntries, listOccurrences, listSnapshots, listTemplates } from "./ledger.js";
import { getPlanMeta, listPlanItems } from "./plan.js";

/**
 * Everything the Money section on Home and the Money page show, computed in one place by the calculator. The status
 * of each goal here is the first, simple version (Release 1): honest about what isn't known yet, and never green
 * without evidence. The full goal checks come in Release 2.
 */

const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });
const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

function compute(db: DB, today: string) {
  ensureOccurrences(db, today);
  const accounts = listAccounts(db);
  const snaps = listSnapshots(db);
  const entries = listEntries(db);
  const cash = reconciledCash(accounts, snaps, entries, today);
  const moratorium = getMoratorium(db);
  const dues = duesForCalc(db);
  const safe = safeToSpend({ cash, dues, earmarks: listEarmarks(db), today, livingMonthly: getLivingMonthly(db), livingOverride: getLivingOverride(db), moratorium });
  return { accounts, snaps, entries, cash, moratorium, dues, safe };
}

interface Contract { metric_contracts?: { milestone_id: string; metric: string; unit: string; target: unknown; target_date: string | null; checkpoints?: { date: string; target: unknown }[] }[] }

function goalStatuses(db: DB, today: string, cash: CashResult, safe: SafeResult, m: Moratorium): GoalStatusView[] {
  const rows = db.prepare("SELECT id, name, contract FROM fin_goals ORDER BY position").all() as { id: string; name: string; contract: string }[];
  const meta = getPlanMeta(db);
  return rows.map((g) => {
    const c = JSON.parse(g.contract) as Contract;
    const first = c.metric_contracts?.[0];
    const nextCheckpoint = first?.checkpoints?.find((cp) => cp.date >= today.slice(0, cp.date.length));
    if (/DEBT$/.test(g.id)) {
      if (m.status === "denied") return { id: g.id, name: g.name, status: "off_track", line: "Loan relief refused: the full EMI is due. Talk to the bank and an adviser now." };
      if (m.status === "approved" && m.written) return { id: g.id, name: g.name, status: "on_track", line: `Written relief${m.until ? ` until ${shortDate(m.until)}` : ""}. Keep every card payment covered.` };
      if (m.status === "approved") return { id: g.id, name: g.name, status: "at_risk", line: "Relief approved but not yet in writing. Get the written terms and next EMI date." };
      return { id: g.id, name: g.name, status: "at_risk", line: "Written EMI relief not confirmed yet. Follow up with the bank." };
    }
    if (/CASH$/.test(g.id)) {
      if (cash.amount === null) return { id: g.id, name: g.name, status: "unknown", line: "Needs your current balance." };
      if (cash.stale) return { id: g.id, name: g.name, status: "unknown", line: `Your balance is ${cash.ageDays} days old. Tell Nikki today's balance.` };
      if (safe.shortfall > 0) return { id: g.id, name: g.name, status: "at_risk", line: `${rupees(safe.shortfall)} short of covering bills and your reserve before ${shortDate(safe.horizonEnd)}.` };
      if (nextCheckpoint && typeof nextCheckpoint.target === "number") return { id: g.id, name: g.name, status: "upcoming", line: `Next check: end of ${monthName(nextCheckpoint.date.slice(0, 7))}, target ${rupees(Math.round(nextCheckpoint.target * 100))} ${first?.metric?.toLowerCase() ?? ""}.`.trim() };
      return { id: g.id, name: g.name, status: "upcoming", line: "Tracking from your balances." };
    }
    const started = meta ? today >= meta.start : false;
    const target = first ? `${first.metric}${typeof first.target === "number" ? `: ${first.target}` : ""}${first.target_date ? ` by ${shortDate(first.target_date)}` : ""}` : "";
    return { id: g.id, name: g.name, status: started ? "unknown" : "upcoming", line: started ? `Needs evidence. ${target}`.trim() : `Starts with the plan. ${target}`.trim() };
  });
}

/** Days Nikki waits before asking about the bank again after "still waiting". */
const BANK_REASK_DAYS = 3;

function asks(db: DB, today: string, cash: CashResult, m: Moratorium, hasPlan: boolean): MoneyAsk[] {
  const out: MoneyAsk[] = [];
  if (cash.amount === null) out.push({ kind: "balance", text: "What's your bank balance today? It can be one account or all of them together." });
  else if (cash.stale) out.push({ kind: "balance", text: `Your last balance is from ${shortDate(cash.asOfDate!)}. What is it today?` });
  // After you answer "still waiting" (or "approved, not in writing"), Nikki asks again after BANK_REASK_DAYS days.
  const answered = bankAnsweredOn(db);
  const askBank = !answered || addDaysIso(answered, BANK_REASK_DAYS) <= today;
  if (!askBank) {
    /* answered recently */
  } else if (hasPlan && (m.status === "pending" || m.status === "unknown")) out.push({ kind: "bank", text: "Has the bank replied about the EMI moratorium?" });
  else if (m.status === "approved" && !m.written) out.push({ kind: "bank", text: "Do you have the bank's approval in writing yet?" });
  const salary = listTemplates(db).find((t) => t.direction === "in" && t.category === "salary");
  if (salary && !salary.dayOfMonth) out.push({ kind: "salary_day", text: "Which day of the month does your salary usually arrive?", id: salary.id });
  const due = listTemplates(db).find((t) => t.direction === "out" && t.category === "card_minimum" && !t.dayOfMonth);
  if (due) out.push({ kind: "card_day", text: "Roughly which day of the month are your card payments due?", id: due.id });
  return out;
}

export function moneyState(db: DB, today: string): MoneyState {
  const meta = getPlanMeta(db);
  const hasRecords = !!(db.prepare("SELECT 1 FROM fin_snapshots LIMIT 1").get() || db.prepare("SELECT 1 FROM fin_due LIMIT 1").get());
  if (!meta && !hasRecords) return { active: false, plan: null, cash: null, safe: null, nextBills: [], month: null, goals: [], asks: [], moratorium: "unknown" };
  const { cash, moratorium, dues, safe } = compute(db, today);
  const month = today.slice(0, 7);
  const act = monthActuals(listEntries(db), month);
  const target = baselineMonth(db, month);
  const nextBills = dues
    .filter((d) => d.direction === "out" && (d.amount ?? 0) - d.paid > 0 && !(d.condition === "moratorium" && moratorium.status === "approved"))
    .sort((a, b) => (a.dueDate ?? "9999") < (b.dueDate ?? "9999") ? -1 : 1)
    .slice(0, 3)
    .map((d) => ({ title: d.title, amount: (d.amount ?? 0) - d.paid, date: d.dueDate, conditional: d.condition === "moratorium" }));
  return {
    active: true,
    plan: meta ? { name: meta.name, start: meta.start, end: meta.end } : null,
    cash: cash.amount === null ? null : { amount: cash.amount, asOfDate: cash.asOfDate!, stale: cash.stale, ageDays: cash.ageDays ?? 0, missing: cash.missing },
    safe: safe.known ? { spendable: safe.spendable, shortfall: safe.shortfall, horizonEnd: safe.horizonEnd, horizonReason: safe.horizonReason, ifEmiDue: safe.ifEmiDue, lines: safe.lines } : null,
    nextBills,
    month: { month, income: act.income, spend: act.spend, debtPaid: act.debtPaid, targetIncome: target?.income ?? null, targetSpend: target ? target.living + target.cards : null, targetClosing: target?.closing ?? null },
    goals: goalStatuses(db, today, cash, safe, moratorium),
    asks: asks(db, today, cash, moratorium, !!meta),
    moratorium: moratorium.status,
  };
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
      .filter((d) => d.status === "open" && (!d.dueDate || d.dueDate >= today))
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
    planProgress: items.length
      ? { total: items.length, done: items.filter((i) => i.status === "done").length, onList: items.filter((i) => i.status === "scheduled").length, sessions: items.filter((i) => i.session).length, nextUp: items.filter((i) => i.status === "planned").slice(0, 5).map((i) => ({ id: i.id, title: i.title, date: i.plannedDate })) }
      : null,
    windowDay: getSetting(db, "plan_window_day"),
  };
}
