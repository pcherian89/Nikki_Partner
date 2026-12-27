/**
 * The money calculator: pure functions, no database, no AI. Every number Nikki shows about your money comes from here,
 * so the same facts always give the same answer. All amounts are whole paise.
 *
 * Rules (from the plan brief, section 5):
 * - Reconciled cash = latest non-overlapping balances + later receipts not already in them − later outflows not in them.
 *   A transfer between your own bank accounts moves money but doesn't change the total.
 * - Not cash, ever: card limits, loans, investments, expected salary, property value or offers.
 * - Safe to spend now = cash − unpaid essential bills and debt payments until the next reliable income (30 days when
 *   unknown) − living costs until then − money set aside. Shown at zero or above; a shortfall is shown separately.
 * - A balance older than 3 days can't be trusted: Nikki asks for today's instead of showing a shortfall or a limit
 *   worked out from it (you rarely tell her every spend, so an old balance minus the spends she knows is a guess).
 * - Everyday living runs from the balance's date, so it is only used while that balance is recent (see above).
 */

export type AccountKind = "bank" | "cash" | "card" | "loan";
export const LIQUID: AccountKind[] = ["bank", "cash"];

export interface Account {
  id: string;
  alias: string;
  kind: AccountKind;
}
export interface Snapshot {
  id: string;
  scope: "total" | "account";
  accountId: string | null;
  amount: number;
  asOf: string; // ISO instant
  asOfDate: string; // local YYYY-MM-DD
}
export type EntryKind = "receipt" | "expense" | "transfer" | "debt_payment";
export interface Entry {
  id: string;
  date: string;
  kind: EntryKind;
  category: string;
  amount: number;
  accountId: string | null;
  toAccountId: string | null;
  inSnapshot: boolean;
  /** When it was told to Nikki (ISO). A balance given later the same day already includes it. */
  createdAt?: string;
}
export interface Due {
  id: string;
  direction: "out" | "in";
  title: string;
  category: string;
  essential: boolean;
  amount: number | null;
  dueDate: string | null;
  condition: string | null; // "moratorium": only due if the loan relief is not in place
  paid: number;
  confirmed: boolean;
}
export interface Earmark {
  id: string;
  name: string;
  amount: number;
}
export type MoratoriumStatus = "approved" | "pending" | "denied" | "unknown";
export interface Moratorium {
  status: MoratoriumStatus;
  from: string | null;
  until: string | null;
  written: boolean;
}

export const STALE_DAYS = 3;

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export interface CashResult {
  /** null when no balance has been reported (unknown, never zero). */
  amount: number | null;
  asOfDate: string | null;
  mode: "total" | "accounts" | "none";
  stale: boolean;
  ageDays: number | null;
  /** Bank accounts with activity but no balance yet, so the figure may be incomplete. */
  missing: string[];
  /** Receipts and outflows counted after the balance. */
  afterIn: number;
  afterOut: number;
  /** The moment of the balance it starts from (for "spent since the balance"). */
  asOf?: string;
}

/** What an entry does to the cash in your bank accounts and wallet (transfers between them do nothing). */
function cashEffect(e: Entry, liquid: Set<string>): number {
  const fromLiquid = e.accountId === null || liquid.has(e.accountId);
  switch (e.kind) {
    case "receipt":
      return fromLiquid ? e.amount : 0;
    case "expense":
    case "debt_payment":
      return fromLiquid ? -e.amount : 0;
    case "transfer": {
      const toLiquid = e.toAccountId !== null && liquid.has(e.toAccountId);
      if (fromLiquid && toLiquid) return 0;
      if (fromLiquid && !toLiquid) return -e.amount;
      if (!fromLiquid && toLiquid) return e.amount;
      return 0;
    }
  }
}

/** Counts after a balance dated `snapDate`: entries on a later day, or on the same day if you said it came after. */
// Money that moved after a balance changes it. On the balance's own day, only what you told Nikki after giving the
// balance counts (27 Dec: a receipt told in the morning was added again on top of the evening's balance).
export const isAfter = (e: Entry, snap: { asOfDate: string; asOf: string }) =>
  e.date > snap.asOfDate || (e.date === snap.asOfDate && !e.inSnapshot && (!e.createdAt || e.createdAt >= snap.asOf));

export function reconciledCash(accounts: Account[], snapshots: Snapshot[], entries: Entry[], today: string): CashResult {
  const liquid = new Set(accounts.filter((a) => LIQUID.includes(a.kind)).map((a) => a.id));
  // Only bank and cash balances are cash: a card or loan balance is debt and never starts (or zeroes) the sum.
  const live = snapshots.filter((s) => s.scope === "total" || (s.accountId !== null && liquid.has(s.accountId))).sort((a, b) => (a.asOf < b.asOf ? -1 : a.asOf > b.asOf ? 1 : 0));
  const none: CashResult = { amount: null, asOfDate: null, mode: "none", stale: false, ageDays: null, missing: [], afterIn: 0, afterOut: 0 };
  if (!live.length) return none;
  const latestTotal = [...live].reverse().find((s) => s.scope === "total");
  const accountSnaps = live.filter((s) => s.scope === "account" && s.accountId && liquid.has(s.accountId));
  const newerAccount = latestTotal ? accountSnaps.filter((s) => s.asOf > latestTotal.asOf) : accountSnaps;

  const finish = (base: number, asOfDate: string, mode: CashResult["mode"], counted: Entry[], missing: string[]): CashResult => {
    let afterIn = 0;
    let afterOut = 0;
    for (const e of counted) {
      const fx = cashEffect(e, liquid);
      if (fx > 0) afterIn += fx;
      else afterOut -= fx;
    }
    const age = dayDiff(asOfDate, today);
    return { amount: base + afterIn - afterOut, asOfDate, mode, stale: age > STALE_DAYS, ageDays: age, missing, afterIn, afterOut, asOf: latestTotal?.asOf };
  };

  // A total for all accounts that is newer than any single-account balance: start from it.
  if (latestTotal && !newerAccount.length) {
    return finish(latestTotal.amount, latestTotal.asOfDate, "total", entries.filter((e) => isAfter(e, latestTotal)), []);
  }
  // Otherwise add up each bank account's latest balance and what happened in that account since.
  const latestPer = new Map<string, Snapshot>();
  for (const s of accountSnaps) latestPer.set(s.accountId!, s);
  let base = 0;
  const counted: Entry[] = [];
  let oldest = today;
  let oldestAt: string | undefined;
  for (const [accId, s] of latestPer) {
    base += s.amount;
    if (s.asOfDate < oldest || (s.asOfDate === oldest && (!oldestAt || s.asOf < oldestAt))) { oldest = s.asOfDate; oldestAt = s.asOf; }
    for (const e of entries) {
      const touches = e.accountId === accId || e.toAccountId === accId;
      if (!touches || !isAfter(e, s)) continue;
      // A transfer between two accounts that both have balances is counted once, through each side's own effect.
      if (e.kind === "transfer") {
        const fromHere = e.accountId === accId;
        const amt = fromHere ? -e.amount : e.amount;
        counted.push({ ...e, kind: amt > 0 ? "receipt" : "expense", amount: Math.abs(amt), accountId: accId, toAccountId: null });
      } else if (e.accountId === accId) counted.push(e);
    }
  }
  const withActivity = new Set(entries.map((e) => e.accountId).filter((x): x is string => !!x && liquid.has(x)));
  const missing = accounts.filter((a) => withActivity.has(a.id) && !latestPer.has(a.id)).map((a) => a.alias);
  const liquidSet = new Set(latestPer.keys());
  // Entries counted per account were already rewritten so their effect is right for that account.
  const liquidForCount = new Set([...liquidSet]);
  let afterIn = 0;
  let afterOut = 0;
  for (const e of counted) {
    const fx = cashEffect(e, liquidForCount);
    if (fx > 0) afterIn += fx;
    else afterOut -= fx;
  }
  const age = dayDiff(oldest, today);
  return { amount: base + afterIn - afterOut, asOfDate: oldest, mode: "accounts", stale: age > STALE_DAYS, ageDays: age, missing, afterIn, afterOut, asOf: oldestAt };
}

/**
 * "When I give today's balance it should work out what changed" (owner, 27 Dec). Each new bank balance is
 * compared with what Nikki expected from the balance before it plus the money you told her about in between. The
 * difference is money that moved without being told (salary, a refund, card payments…). It is shown, never invented
 * as entries, so nothing is counted twice if you tell Nikki about it later.
 */
export interface BalanceGap {
  date: string;
  prevDate: string;
  prevAmount: number;
  expected: number;
  actual: number;
  /** actual − expected: above zero = more came in (or less went out) than you told Nikki. */
  gap: number;
}
export function balanceGaps(accounts: Account[], snapshots: Snapshot[], entries: Entry[]): BalanceGap[] {
  const liquid = new Set(accounts.filter((a) => LIQUID.includes(a.kind)).map((a) => a.id));
  const live = snapshots.filter((s) => s.scope === "total" || (s.accountId !== null && liquid.has(s.accountId))).sort((a, b) => (a.asOf < b.asOf ? -1 : a.asOf > b.asOf ? 1 : 0));
  const out: BalanceGap[] = [];
  for (let i = 1; i < live.length; i++) {
    const s = live[i];
    // Only what was known when this balance was given (a spend told later the same day comes after it).
    const known = entries.filter((e) => e.date <= s.asOfDate && (!e.createdAt || e.createdAt <= s.asOf || e.date < s.asOfDate));
    let before: CashResult;
    let after: CashResult;
    if (s.scope === "total") {
      const earlier = live.slice(0, i);
      before = reconciledCash(accounts, earlier, known, s.asOfDate);
      after = reconciledCash(accounts, [...earlier, s], known, s.asOfDate);
    } else {
      const prev = [...live.slice(0, i)].reverse().find((x) => x.scope === "account" && x.accountId === s.accountId);
      if (!prev) continue; // the first balance of an account is a starting point, not a change
      const mine = known.filter((e) => e.accountId === s.accountId || e.toAccountId === s.accountId);
      before = reconciledCash(accounts, [prev], mine, s.asOfDate);
      after = { ...before, amount: s.amount };
    }
    if (before.amount === null || after.amount === null || !before.asOfDate) continue;
    const gap = after.amount - before.amount;
    if (gap === 0) continue;
    out.push({ date: s.asOfDate, prevDate: before.asOfDate, prevAmount: before.amount - before.afterIn + before.afterOut, expected: before.amount, actual: after.amount, gap });
  }
  return out;
}

export interface SafeLine {
  label: string;
  amount: number;
  date: string | null;
}
export interface SafeResult {
  known: boolean;
  horizonEnd: string;
  horizonReason: "next income" | "30 days";
  cash: number | null;
  lines: SafeLine[];
  /** Money you could spend, never below zero. */
  spendable: number;
  /** How far short you are of covering everything (0 when covered). */
  shortfall: number;
  /** When the loan relief isn't confirmed: the same sum if the EMI is due after all. */
  ifEmiDue: { spendable: number; shortfall: number; emi: number; date: string | null } | null;
  /** False when the balance is too old to work from: no shortfall, spare money or limit is shown, only the facts. */
  trusted: boolean;
  /** The plan's everyday allowance per day (whole rupees), shown as a guide when the balance can't be trusted. */
  planPerDay: number;
  /** The living budget for this stretch: from your last balance to the horizon, what you've spent of it, what's left. */
  living?: { since: string; budget: number; spent: number; left: number; perDay: number; over: number } | null;
  /**
   * Your spending limit until the horizon: what you can spend on everyday living without running short of the bills.
   * The plan's allowance, or less when your cash can't cover it (tight). perDay rounded down to whole rupees.
   */
  limit?: { total: number; perDay: number; days: number; planPerDay: number; tight: boolean } | null;
}

/** Whether a "moratorium" bill is actually due on a date, given what the bank has said. */
export function reliefCovers(m: Moratorium, date: string | null): boolean {
  if (m.status !== "approved") return false;
  if (!date) return !!(m.until);
  if (m.from && date < m.from) return false;
  if (m.until && date > m.until) return false;
  return true;
}

export function safeToSpend(o: {
  cash: CashResult;
  dues: Due[];
  earmarks: Earmark[];
  today: string;
  livingMonthly: number;
  livingOverride: { amount: number; until: string } | null;
  moratorium: Moratorium;
  /** Spending since your last balance. It comes out of the living budget, so it is never counted twice. */
  spentSince?: { since: string; amount: number };
}): SafeResult {
  const { today } = o;
  const nextIncome = o.dues
    .filter((d) => d.direction === "in" && d.confirmed && d.dueDate && d.dueDate > today && (d.amount ?? 0) - d.paid > 0)
    .map((d) => d.dueDate!)
    .sort()[0];
  const horizonEnd = nextIncome ?? addDaysIso(today, 30);
  const lines: SafeLine[] = [];
  let emi = 0;
  let emiDate: string | null = null;
  for (const d of o.dues) {
    if (d.direction !== "out" || !d.essential) continue;
    const left = (d.amount ?? 0) - d.paid;
    if (left <= 0) continue;
    // Unknown date: assume it falls inside the window (the careful choice) until you tell Nikki the date.
    if (d.dueDate && (d.dueDate > horizonEnd)) continue;
    if (d.condition === "moratorium") {
      if (o.moratorium.status === "approved" && reliefCovers(o.moratorium, d.dueDate)) continue;
      emi += left;
      if (d.dueDate && (!emiDate || d.dueDate < emiDate)) emiDate = d.dueDate;
      continue;
    }
    lines.push({ label: d.title, amount: left, date: d.dueDate });
  }
  const days = Math.max(0, dayDiff(today, horizonEnd));
  // The living budget runs from your last balance (anything spent after it was either typed in, or not yet known),
  // so a spend you tell Nikki about comes out of the budget once: it lowers cash and the living costs still to come.
  const since = o.spentSince && o.spentSince.since <= today ? o.spentSince.since : today;
  const spent = o.spentSince && o.spentSince.since <= today ? o.spentSince.amount : 0;
  const override = o.livingOverride && o.livingOverride.until >= today ? o.livingOverride.amount : null;
  const budget = override ?? Math.round((o.livingMonthly * Math.max(0, dayDiff(since, horizonEnd))) / 30);
  const living = override ?? Math.max(0, budget - spent);
  if (living > 0) lines.push({ label: "Everyday living until then", amount: living, date: null });
  const livingInfo = override === null && o.livingMonthly > 0 ? { since, budget, spent, left: Math.max(0, budget - spent), perDay: days > 0 ? Math.floor(Math.max(0, budget - spent) / days / 100) * 100 : 0, over: Math.max(0, spent - budget) } : null;
  for (const e of o.earmarks) if (e.amount > 0) lines.push({ label: `Set aside: ${e.name}`, amount: e.amount, date: null });
  const committed = lines.reduce((s, l) => s + l.amount, 0);
  const planPerDay = Math.floor(o.livingMonthly / 30 / 100) * 100;
  if (o.cash.amount === null) {
    return { known: false, horizonEnd, horizonReason: nextIncome ? "next income" : "30 days", cash: null, lines, spendable: 0, shortfall: 0, ifEmiDue: null, living: livingInfo, trusted: false, planPerDay };
  }
  const denied = o.moratorium.status === "denied";
  // Relief refused: the EMI is simply one of the bills. Relief pending or unknown: show both outcomes.
  const base = o.cash.amount - committed - (denied ? emi : 0);
  const available = o.cash.amount - (committed - living) - (denied ? emi : 0);
  const total = Math.max(0, Math.min(living, available));
  const limitDays = Math.max(1, days);
  const limit = { total, perDay: Math.floor(total / limitDays / 100) * 100, days: limitDays, planPerDay, tight: available < living };
  if (denied && emi) lines.push({ label: "Education loan EMI", amount: emi, date: null });
  const pendingEmi = !denied && emi > 0;
  return {
    known: true,
    horizonEnd,
    horizonReason: nextIncome ? "next income" : "30 days",
    cash: o.cash.amount,
    lines,
    spendable: Math.max(0, base),
    shortfall: Math.max(0, -base),
    ifEmiDue: pendingEmi ? { spendable: Math.max(0, base - emi), shortfall: Math.max(0, emi - base), emi, date: emiDate } : null,
    living: livingInfo,
    limit,
    trusted: !o.cash.stale,
    planPerDay,
  };
}

export function addDaysIso(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface BaselineMonth {
  month: string;
  income: number;
  living: number;
  cards: number;
  loan: number;
  move: number;
  closing: number;
}

/** Recomputes the plan's month-end balances from its inputs (used to check the baseline adds up). */
export function rollBaseline(opening: number, months: Omit<BaselineMonth, "closing">[]): BaselineMonth[] {
  let cash = opening;
  return months.map((m) => {
    cash += m.income - m.living - m.cards - m.loan - m.move;
    return { ...m, closing: cash };
  });
}

export interface MonthActuals {
  month: string;
  incomeByCategory: Record<string, number>;
  spendByCategory: Record<string, number>;
  debtPaid: number;
  income: number;
  spend: number;
}

export function monthActuals(entries: Entry[], month: string): MonthActuals {
  const r: MonthActuals = { month, incomeByCategory: {}, spendByCategory: {}, debtPaid: 0, income: 0, spend: 0 };
  for (const e of entries) {
    if (!e.date.startsWith(month)) continue;
    if (e.kind === "receipt") {
      r.incomeByCategory[e.category] = (r.incomeByCategory[e.category] ?? 0) + e.amount;
      r.income += e.amount;
    } else if (e.kind === "expense") {
      r.spendByCategory[e.category] = (r.spendByCategory[e.category] ?? 0) + e.amount;
      r.spend += e.amount;
    } else if (e.kind === "debt_payment") r.debtPaid += e.amount;
  }
  return r;
}
