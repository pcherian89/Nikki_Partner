import { clockIso, getSetting, newId, setSetting, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { logActivity } from "../system/activity.js";
import { looksLikeAccountNumber } from "./amount.js";
import type { Account, AccountKind, Due, Earmark, Entry, EntryKind, Moratorium, Snapshot } from "./calc.js";
import { isAfter } from "./calc.js";

/**
 * Reading and writing your money records. Every change happens in one transaction and is logged (ids only, never
 * amounts). Nothing is ever overwritten: a correction keeps the old row, marked "replaced", pointing at the new one.
 */

// ---------- accounts ----------

interface AccountRow { id: string; alias: string; kind: AccountKind; terms: string; status: string }
const toAccount = (r: AccountRow): Account & { terms: Record<string, unknown> } => ({ id: r.id, alias: r.alias, kind: r.kind, terms: JSON.parse(r.terms || "{}") });

export function listAccounts(db: DB) {
  return (db.prepare("SELECT id, alias, kind, terms, status FROM fin_accounts WHERE status = 'active' ORDER BY created_at").all() as AccountRow[]).map(toAccount);
}

export function findAccount(db: DB, words: string): (Account & { terms: Record<string, unknown> }) | null {
  const w = words.toLowerCase();
  const all = listAccounts(db);
  return all.find((a) => a.alias.toLowerCase() === w) ?? all.filter((a) => w.includes(a.alias.toLowerCase())).sort((a, b) => b.alias.length - a.alias.length)[0] ?? null;
}

export function ensureAccount(db: DB, alias: string, kind: AccountKind): Account {
  const name = alias.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!name) throw new UserFacingError("An account needs a short name, like “HDFC salary” or “Card A”.", 400, "money_invalid");
  if (looksLikeAccountNumber(name)) throw new UserFacingError("Please use a short name for the account, not its number. Nikki never stores account or card numbers.", 400, "money_number");
  const existing = db.prepare("SELECT id, alias, kind, terms, status FROM fin_accounts WHERE lower(alias) = lower(?)").get(name) as AccountRow | undefined;
  if (existing) {
    if (existing.status !== "active") db.prepare("UPDATE fin_accounts SET status = 'active', updated_at = ? WHERE id = ?").run(clockIso(), existing.id);
    return toAccount(existing);
  }
  const id = newId("acc");
  const now = clockIso();
  db.prepare("INSERT INTO fin_accounts (id, alias, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, name, kind, now, now);
  logActivity(db, "user", "money.account_added", id, { kind });
  return { id, alias: name, kind };
}

// ---------- snapshots ----------

interface SnapRow { id: string; scope: "total" | "account"; account_id: string | null; amount_paise: number; as_of: string; as_of_date: string; source: string; status: string; replaced_by: string | null; created_at: string }
const toSnap = (r: SnapRow): Snapshot & { source: string; status: string; createdAt: string } => ({ id: r.id, scope: r.scope, accountId: r.account_id, amount: r.amount_paise, asOf: r.as_of, asOfDate: r.as_of_date, source: r.source, status: r.status, createdAt: r.created_at });

export function listSnapshots(db: DB, all = false) {
  return (db.prepare(`SELECT * FROM fin_snapshots ${all ? "" : "WHERE status = 'active'"} ORDER BY as_of`).all() as SnapRow[]).map(toSnap);
}

export function addSnapshot(db: DB, s: { scope: "total" | "account"; accountId: string | null; amount: number; asOfDate: string; asOf?: string; source?: string }) {
  if (!Number.isInteger(s.amount)) throw new UserFacingError("Amounts must be whole paise.", 400, "money_invalid");
  if (s.scope === "account" && !s.accountId) throw new UserFacingError("Which account is that balance for?", 400, "money_invalid");
  const id = newId("snap");
  db.prepare("INSERT INTO fin_snapshots (id, scope, account_id, amount_paise, as_of, as_of_date, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, s.scope, s.accountId, s.amount, s.asOf ?? clockIso(), s.asOfDate, s.source ?? "chat", clockIso(),
  );
  logActivity(db, "user", "money.balance", id, { kind: s.scope });
  return id;
}

/** "The balance was ₹78,000, not ₹80,000": a new balance replaces the old one, which is kept in history. */
export function correctSnapshot(db: DB, id: string, amount: number) {
  return db.transaction(() => {
    const old = db.prepare("SELECT * FROM fin_snapshots WHERE id = ? AND status = 'active'").get(id) as SnapRow | undefined;
    if (!old) throw new UserFacingError("That balance is no longer there.", 404, "money_missing");
    const nid = newId("snap");
    db.prepare("INSERT INTO fin_snapshots (id, scope, account_id, amount_paise, as_of, as_of_date, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'correction', ?)").run(nid, old.scope, old.account_id, amount, old.as_of, old.as_of_date, clockIso());
    db.prepare("UPDATE fin_snapshots SET status = 'replaced', replaced_by = ? WHERE id = ?").run(nid, id);
    logActivity(db, "user", "money.balance_corrected", nid, { from: id });
    return nid;
  })();
}

export function removeSnapshot(db: DB, id: string) {
  const r = db.prepare("UPDATE fin_snapshots SET status = 'undone' WHERE id = ? AND status = 'active'").run(id);
  if (!r.changes) throw new UserFacingError("That balance is no longer there.", 404, "money_missing");
  logActivity(db, "user", "money.balance_undone", id);
}

// ---------- entries ----------

interface EntryRow { id: string; date: string; kind: EntryKind; category: string; amount_paise: number; account_id: string | null; to_account_id: string | null; due_id: string | null; in_snapshot: number; note: string; status: string; replaced_by: string | null; created_at: string }
const toEntry = (r: EntryRow): Entry & { note: string; dueId: string | null; status: string; createdAt: string } => ({
  id: r.id, date: r.date, kind: r.kind, category: r.category, amount: r.amount_paise, accountId: r.account_id, toAccountId: r.to_account_id, inSnapshot: !!r.in_snapshot, note: r.note, dueId: r.due_id, status: r.status, createdAt: r.created_at,
});

export function listEntries(db: DB, o: { all?: boolean; since?: string } = {}) {
  const where = [o.all ? "" : "status = 'active'", o.since ? "date >= @since" : ""].filter(Boolean).join(" AND ");
  return (db.prepare(`SELECT * FROM fin_entries ${where ? `WHERE ${where}` : ""} ORDER BY date, created_at`).all(o.since ? { since: o.since } : {}) as EntryRow[]).map(toEntry);
}

export interface NewEntry {
  date: string;
  kind: EntryKind;
  category: string;
  amount: number;
  accountId: string | null;
  toAccountId: string | null;
  inSnapshot: boolean;
  note?: string;
  dueId?: string | null;
}

export function addEntry(db: DB, e: NewEntry) {
  if (!Number.isInteger(e.amount) || e.amount <= 0) throw new UserFacingError("Amounts must be whole paise above zero.", 400, "money_invalid");
  if (e.note && looksLikeAccountNumber(e.note)) throw new UserFacingError("That note looks like it has an account or card number. Nikki never stores those.", 400, "money_number");
  return db.transaction(() => {
    // Income you received settles that month's expected income of the same kind (salary, coaching), even when the
    // amount differs, so it is never counted twice (once received, once still "expected").
    let settlesIncome = false;
    if (e.kind === "receipt" && !e.dueId) {
      const inc = db.prepare("SELECT id FROM fin_due WHERE recurrence = 'once' AND direction = 'in' AND status = 'open' AND category = ? AND month = ? ORDER BY due_date LIMIT 1").get(e.category, e.date.slice(0, 7)) as { id: string } | undefined;
      if (inc) {
        e = { ...e, dueId: inc.id };
        settlesIncome = true;
      }
    }
    const id = newId("ent");
    db.prepare("INSERT INTO fin_entries (id, date, kind, category, amount_paise, account_id, to_account_id, due_id, in_snapshot, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      id, e.date, e.kind, e.category, e.amount, e.accountId, e.toAccountId, e.dueId ?? null, e.inSnapshot ? 1 : 0, (e.note ?? "").slice(0, 200), clockIso(),
    );
    if (settlesIncome) db.prepare("UPDATE fin_due SET paid_paise = COALESCE(amount_paise, ?), status = 'paid', updated_at = ? WHERE id = ?").run(e.amount, clockIso(), e.dueId);
    else if (e.dueId) applyToDue(db, e.dueId, e.amount);
    logActivity(db, "user", "money.entry", id, { kind: e.kind });
    return id;
  })();
}

export function undoEntry(db: DB, id: string) {
  db.transaction(() => {
    const row = db.prepare("SELECT * FROM fin_entries WHERE id = ? AND status = 'active'").get(id) as EntryRow | undefined;
    if (!row) throw new UserFacingError("That entry is no longer there.", 404, "money_missing");
    db.prepare("UPDATE fin_entries SET status = 'undone' WHERE id = ?").run(id);
    if (row.due_id) {
      const due = db.prepare("SELECT direction FROM fin_due WHERE id = ?").get(row.due_id) as { direction: string } | undefined;
      if (due?.direction === "in") db.prepare("UPDATE fin_due SET paid_paise = 0, status = 'open', updated_at = ? WHERE id = ?").run(clockIso(), row.due_id);
      else applyToDue(db, row.due_id, -row.amount_paise);
    }
    logActivity(db, "user", "money.entry_undone", id);
  })();
}

export function correctEntry(db: DB, id: string, patch: Partial<NewEntry>) {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM fin_entries WHERE id = ? AND status = 'active'").get(id) as EntryRow | undefined;
    if (!row) throw new UserFacingError("That entry is no longer there.", 404, "money_missing");
    const cur = toEntry(row);
    undoEntry(db, id);
    const nid = addEntry(db, { date: cur.date, kind: cur.kind, category: cur.category, amount: cur.amount, accountId: cur.accountId, toAccountId: cur.toAccountId, inSnapshot: cur.inSnapshot, note: cur.note, dueId: cur.dueId, ...patch });
    db.prepare("UPDATE fin_entries SET status = 'replaced', replaced_by = ? WHERE id = ?").run(nid, id);
    return nid;
  })();
}

// ---------- bills and expected income ----------

interface DueRow { id: string; template_id: string | null; direction: "out" | "in"; title: string; category: string; essential: number; amount_paise: number | null; due_date: string | null; day_of_month: number | null; month: string | null; recurrence: string; confirmed: number; condition: string | null; paid_paise: number; account_id: string | null; status: string }
export type DueView = Due & { templateId: string | null; recurrence: string; dayOfMonth: number | null; month: string | null; status: string; accountId: string | null };
const toDue = (r: DueRow): DueView => ({
  id: r.id, templateId: r.template_id, direction: r.direction, title: r.title, category: r.category, essential: !!r.essential, amount: r.amount_paise, dueDate: r.due_date, condition: r.condition, paid: r.paid_paise, confirmed: !!r.confirmed, recurrence: r.recurrence, dayOfMonth: r.day_of_month, month: r.month, status: r.status, accountId: r.account_id,
});

export function listTemplates(db: DB) {
  return (db.prepare("SELECT * FROM fin_due WHERE recurrence = 'monthly' AND status != 'removed' ORDER BY created_at").all() as DueRow[]).map(toDue);
}

/** Plain words for the plan's combined card bill on screen (owner's review: the stored name read as jargon). */
export const shownBillTitle = (t: string) => (t === "Other card minimums (amounts not given yet)" ? "Card minimums from your plan (until you give each card's)" : t);

/** Real occurrences (one-off bills and each month of a repeating one). */
export function listOccurrences(db: DB) {
  return (db.prepare("SELECT * FROM fin_due WHERE recurrence = 'once' AND status != 'removed' ORDER BY COALESCE(due_date, month || '-31')").all() as DueRow[]).map(toDue).map((d) => ({ ...d, title: shownBillTitle(d.title) }));
}

export function addDueTemplate(db: DB, d: { id?: string; direction: "out" | "in"; title: string; category: string; essential: boolean; amount: number | null; dayOfMonth: number | null; confirmed: boolean; condition?: string | null; accountId?: string | null; origin?: string }) {
  const id = d.id ?? newId("due");
  const now = clockIso();
  db.prepare(
    "INSERT INTO fin_due (id, direction, title, category, essential, amount_paise, day_of_month, recurrence, confirmed, condition, account_id, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).run(id, d.direction, d.title, d.category, d.essential ? 1 : 0, d.amount, d.dayOfMonth, d.confirmed ? 1 : 0, d.condition ?? null, d.accountId ?? null, d.origin ?? "chat", now, now);
  return id;
}

export function addOneOffDue(db: DB, d: { direction: "out" | "in"; title: string; category: string; essential: boolean; amount: number | null; dueDate: string | null; confirmed: boolean; accountId?: string | null }) {
  const id = newId("due");
  const now = clockIso();
  db.prepare("INSERT INTO fin_due (id, direction, title, category, essential, amount_paise, due_date, month, recurrence, confirmed, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'once', ?, ?, ?, ?)").run(
    id, d.direction, d.title, d.category, d.essential ? 1 : 0, d.amount, d.dueDate, d.dueDate ? d.dueDate.slice(0, 7) : null, d.confirmed ? 1 : 0, d.accountId ?? null, now, now,
  );
  logActivity(db, "user", "money.due_added", id);
  return id;
}

/** Changes a repeating bill or income (amount, day of month) and its open occurrences from this month on. */
export function updateTemplate(db: DB, id: string, patch: { amount?: number | null; dayOfMonth?: number | null; confirmed?: boolean; title?: string }, fromMonth: string) {
  db.transaction(() => {
    const t = db.prepare("SELECT * FROM fin_due WHERE id = ? AND recurrence = 'monthly'").get(id) as DueRow | undefined;
    if (!t) throw new UserFacingError("That bill is no longer there.", 404, "money_missing");
    const amount = patch.amount !== undefined ? patch.amount : t.amount_paise;
    const day = patch.dayOfMonth !== undefined ? patch.dayOfMonth : t.day_of_month;
    const confirmed = patch.confirmed !== undefined ? (patch.confirmed ? 1 : 0) : t.confirmed;
    const title = patch.title ?? t.title;
    db.prepare("UPDATE fin_due SET amount_paise = ?, day_of_month = ?, confirmed = ?, title = ?, updated_at = ? WHERE id = ?").run(amount, day, confirmed, title, clockIso(), id);
    const occ = db.prepare("SELECT * FROM fin_due WHERE template_id = ? AND month >= ? AND status = 'open'").all(id, fromMonth) as DueRow[];
    for (const o of occ) {
      db.prepare("UPDATE fin_due SET amount_paise = ?, due_date = ?, confirmed = ?, title = ?, updated_at = ? WHERE id = ?").run(amount, day ? dateIn(o.month!, day) : null, confirmed, title, clockIso(), o.id);
    }
    logActivity(db, "user", "money.due_changed", id);
  })();
}

const dateIn = (month: string, day: number) => {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, "0")}`;
};

/** Makes sure each repeating bill and income has a row for this month and next month. Safe to run any number of times. */
export function ensureOccurrences(db: DB, today: string) {
  const months = [today.slice(0, 7), nextMonth(today.slice(0, 7))];
  const ins = db.prepare(
    "INSERT OR IGNORE INTO fin_due (id, template_id, direction, title, category, essential, amount_paise, due_date, day_of_month, month, recurrence, confirmed, condition, account_id, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'once', ?, ?, ?, ?, ?, ?)",
  );
  const now = clockIso();
  db.transaction(() => {
    for (const t of db.prepare("SELECT * FROM fin_due WHERE recurrence = 'monthly' AND status = 'open'").all() as (DueRow & { origin: string })[]) {
      for (const m of months) {
        ins.run(`${t.id}:${m}`, t.id, t.direction, t.title, t.category, t.essential, t.amount_paise, t.day_of_month ? dateIn(m, t.day_of_month) : null, t.day_of_month, m, t.confirmed, t.condition, t.account_id, t.origin, now, now);
      }
    }
  })();
}

export const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};

function applyToDue(db: DB, dueId: string, amount: number) {
  const d = db.prepare("SELECT amount_paise, paid_paise FROM fin_due WHERE id = ?").get(dueId) as { amount_paise: number | null; paid_paise: number } | undefined;
  if (!d) return;
  const paid = Math.max(0, d.paid_paise + amount);
  // Marked paid only when the whole amount is covered; a part payment leaves it open with what's left.
  const status = d.amount_paise !== null && paid >= d.amount_paise ? "paid" : "open";
  db.prepare("UPDATE fin_due SET paid_paise = ?, status = ?, updated_at = ? WHERE id = ?").run(paid, status, clockIso(), dueId);
}

/** For each repeating bill: the occurrence that counts now (dated ones in the window, or the earliest unpaid undated one). */
export function duesForCalc(db: DB, today?: string): DueView[] {
  // A repeating bill's occurrence from a month that has ended is an old estimate, not money due now.
  const month = today?.slice(0, 7);
  const occ = listOccurrences(db).filter((d) => d.status === "open" && !(month && d.templateId && d.month && d.month < month));
  const out: DueView[] = [];
  const undatedTaken = new Set<string>();
  for (const d of occ) {
    if (d.templateId && !d.dueDate) {
      if (undatedTaken.has(d.templateId)) continue;
      undatedTaken.add(d.templateId);
    }
    out.push(d);
  }
  return out;
}

// ---------- earmarks ----------

export function listEarmarks(db: DB): (Earmark & { purpose: string; releaseCondition: string })[] {
  return (db.prepare("SELECT id, name, amount_paise, purpose, release_condition FROM fin_earmarks WHERE status = 'active' ORDER BY created_at").all() as { id: string; name: string; amount_paise: number; purpose: string; release_condition: string }[]).map((r) => ({
    id: r.id, name: r.name, amount: r.amount_paise, purpose: r.purpose, releaseCondition: r.release_condition,
  }));
}

/**
 * You said a bill is paid. If its day is on or before your latest balance, that balance already shows the payment, so
 * it is just marked paid; if it's after, it's recorded as money out on its day so your cash goes down.
 */
export function markBillPaid(db: DB, id: string, today: string) {
  const d = db.prepare("SELECT * FROM fin_due WHERE id = ? AND status = 'open' AND direction = 'out'").get(id) as DueRow | undefined;
  if (!d) return false;
  const left = (d.amount_paise ?? 0) - d.paid_paise;
  const last = (db.prepare("SELECT MAX(as_of_date) AS d FROM fin_snapshots WHERE status = 'active'").get() as { d: string | null }).d;
  const day = d.due_date && d.due_date <= today ? d.due_date : today;
  if (left > 0 && last && day > last) addEntry(db, { date: day, kind: "debt_payment", category: d.category, amount: left, accountId: null, toAccountId: null, inSnapshot: false, note: d.title, dueId: id });
  else db.prepare("UPDATE fin_due SET paid_paise = COALESCE(amount_paise, paid_paise), status = 'paid', updated_at = ? WHERE id = ?").run(clockIso(), id);
  return true;
}

/** Money you've actually put aside for a reserve (0 takes it out of the sums; the plan's target stays). */
export function setReserveAside(db: DB, planId: string, amount: number) {
  const id = `plan:${planId}:reserve`;
  const row = db.prepare("SELECT name FROM fin_earmarks WHERE id = ?").get(id) as { name: string } | undefined;
  setEarmark(db, { id, name: row?.name ?? "Emergency reserve", amount, purpose: "Protected; not for spending.", releaseCondition: "Only for a genuine emergency." });
  if (amount <= 0) db.prepare("UPDATE fin_earmarks SET status = 'target' WHERE id = ?").run(id);
}

export function setEarmark(db: DB, e: { id?: string; name: string; amount: number; purpose?: string; releaseCondition?: string }) {
  const id = e.id ?? newId("ear");
  const now = clockIso();
  db.prepare(
    "INSERT INTO fin_earmarks (id, name, amount_paise, purpose, release_condition, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, amount_paise = excluded.amount_paise, purpose = excluded.purpose, release_condition = excluded.release_condition, status = 'active', updated_at = excluded.updated_at",
  ).run(id, e.name, e.amount, e.purpose ?? "", e.releaseCondition ?? "", now, now);
  return id;
}

// ---------- settings: loan relief, living costs ----------

/** The day you last answered "has the bank replied?" (or null). */
export function bankAnsweredOn(db: DB): string | null {
  return getSetting(db, "fin_bank_answered") || null;
}

export function getMoratorium(db: DB): Moratorium {
  const raw = getSetting(db, "fin_moratorium");
  if (!raw) return { status: "unknown", from: null, until: null, written: false };
  try {
    return { status: "unknown", from: null, until: null, written: false, ...(JSON.parse(raw) as Partial<Moratorium>) };
  } catch {
    return { status: "unknown", from: null, until: null, written: false };
  }
}

/** Saves the loan relief state. `answeredOn` (your answer's date) lets Nikki wait a few days before asking again. */
export function setMoratorium(db: DB, m: Moratorium, answeredOn?: string) {
  setSetting(db, "fin_moratorium", JSON.stringify(m));
  if (answeredOn) setSetting(db, "fin_bank_answered", answeredOn);
  logActivity(db, "user", "money.loan_relief", null, { status: m.status });
}

export function getLivingMonthly(db: DB): number {
  return Number(getSetting(db, "fin_living_monthly") ?? 0) || 0;
}
export function setLivingMonthly(db: DB, paise: number) {
  setSetting(db, "fin_living_monthly", String(paise));
}
export function getLivingOverride(db: DB): { amount: number; until: string } | null {
  const raw = getSetting(db, "fin_living_override");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { amount: number; until: string };
  } catch {
    return null;
  }
}
export function setLivingOverride(db: DB, v: { amount: number; until: string } | null) {
  setSetting(db, "fin_living_override", v ? JSON.stringify(v) : "");
}

// ---------- credit cards, one bill each ----------

/**
 * Each credit card as its own monthly bill (21 Dec, Pothen: SBI on the 10th, IndusInd on the 24th, Axis on the 7th).
 * The plan starts with one combined "card minimums" bill. As you name cards, that combined bill shrinks by each card's
 * minimum and moves to the earliest card whose amount you haven't given yet, so nothing is counted twice and nothing
 * is counted late. Once every named card has its amount, the combined bill goes. A card bill whose day has already
 * passed this month starts next month (Nikki never asks whether you paid a bill it learnt about afterwards).
 */
export function setCardBill(db: DB, name: string, amount: number | null, day: number, today: string): { created: boolean } {
  const month = today.slice(0, 7);
  const title = `${name} card minimum`;
  let created = false;
  db.transaction(() => {
    const all = db.prepare("SELECT * FROM fin_due WHERE recurrence = 'monthly' AND category = 'card_minimum' AND status != 'removed'").all() as (DueRow & { origin: string })[];
    const combined = all.find((t) => t.origin !== "card");
    if (combined && !getSetting(db, "fin_card_total")) setSetting(db, "fin_card_total", String(combined.amount_paise ?? 0));
    const mine = all.find((t) => t.origin === "card" && t.title.toLowerCase() === title.toLowerCase());
    if (mine) updateTemplate(db, mine.id, { dayOfMonth: day, confirmed: true, ...(amount !== null ? { amount } : {}) }, month);
    else {
      const id = addDueTemplate(db, { direction: "out", title, category: "card_minimum", essential: true, amount, dayOfMonth: day, confirmed: true, origin: "card" });
      ensureOccurrences(db, today);
      db.prepare("UPDATE fin_due SET status = 'removed', updated_at = ? WHERE template_id = ? AND status = 'open' AND due_date < ?").run(clockIso(), id, today);
      created = true;
    }
    if (combined) reconcileCombined(db, combined.id, today);
  })();
  return { created };
}

function reconcileCombined(db: DB, combinedId: string, today: string) {
  const month = today.slice(0, 7);
  const cards = db.prepare("SELECT amount_paise, day_of_month FROM fin_due WHERE recurrence = 'monthly' AND category = 'card_minimum' AND origin = 'card' AND status != 'removed'").all() as { amount_paise: number | null; day_of_month: number | null }[];
  const total = Number(getSetting(db, "fin_card_total") ?? 0);
  const known = cards.reduce((a, c) => a + (c.amount_paise ?? 0), 0);
  const unknown = cards.filter((c) => c.amount_paise === null && c.day_of_month);
  if (!unknown.length && cards.length) {
    // Every card you named has its amount: the combined estimate is no longer needed.
    db.prepare("UPDATE fin_due SET status = 'removed', updated_at = ? WHERE id = ? OR (template_id = ? AND status = 'open' AND month >= ?)").run(clockIso(), combinedId, combinedId, month);
    return;
  }
  const day = Number(today.slice(8, 10));
  const nextOf = (d: number) => (d >= day ? d : d + 31); // this month if still ahead, else next month
  const earliest = unknown.sort((a, b) => nextOf(a.day_of_month!) - nextOf(b.day_of_month!))[0]?.day_of_month ?? null;
  updateTemplate(db, combinedId, { amount: Math.max(0, total - known), ...(earliest ? { dayOfMonth: earliest } : {}), confirmed: true, title: "Other card minimums (amounts not given yet)" }, month);
  // If that card's day has passed this month, the combined amount is next month's: this month's row goes.
  db.prepare("UPDATE fin_due SET status = 'removed', updated_at = ? WHERE template_id = ? AND month = ? AND status = 'open' AND due_date < ?").run(clockIso(), combinedId, month, today);
}

// ---------- card register (27 Dec, Pothen: "I should be able to write in all the balances for all 3 cards") ----------

export interface CardInput {
  /** The card's short name, like "SBI" (never a number). Stored as "<name> card". */
  name: string;
  /** What you owe on it now, in paise (null = not given). Debt, never cash. */
  owed: number | null;
  /** Interest rate a year, in percent (null = not given). */
  apr: number | null;
  /** Monthly minimum payment in paise (null = not given). */
  minimum: number | null;
  /** Day of the month the payment is due (null = not given). */
  dueDay: number | null;
}

export interface CardView {
  id: string;
  name: string;
  owed: number | null;
  owedAsOf: string | null;
  apr: number | null;
  minimum: number | null;
  dueDay: number | null;
}

const cardAlias = (name: string) => `${name.trim().replace(/\s+card$/i, "")} card`;

/**
 * Saves each card's balance, APR, minimum and due day in one go: the balance as a dated snapshot on the card account
 * (never counted as cash), the APR on the card's terms, and the minimum and day as the card's monthly bill.
 */
export function setCardRegister(db: DB, cards: CardInput[], today: string): CardView[] {
  db.transaction(() => {
    for (const c of cards) {
      const acc = ensureAccount(db, cardAlias(c.name), "card");
      if (acc.kind !== "card") db.prepare("UPDATE fin_accounts SET kind = 'card', updated_at = ? WHERE id = ?").run(clockIso(), acc.id);
      const row = db.prepare("SELECT terms FROM fin_accounts WHERE id = ?").get(acc.id) as { terms: string };
      const terms = { ...JSON.parse(row.terms || "{}") } as Record<string, unknown>;
      if (c.apr !== null) terms.apr = c.apr;
      if (c.minimum !== null) terms.minimum = c.minimum;
      if (c.dueDay !== null) terms.dueDay = c.dueDay;
      db.prepare("UPDATE fin_accounts SET terms = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(terms), clockIso(), acc.id);
      if (c.owed !== null) addSnapshot(db, { scope: "account", accountId: acc.id, amount: c.owed, asOfDate: today, source: "card_register" });
      const short = c.name.trim().replace(/\s+card$/i, "");
      // A minimum given without a day still updates that card's monthly bill when its day is already known.
      const day = c.dueDay ?? (db.prepare("SELECT day_of_month FROM fin_due WHERE recurrence = 'monthly' AND category = 'card_minimum' AND origin = 'card' AND status != 'removed' AND lower(title) = lower(?)").get(`${short} card minimum`) as { day_of_month: number | null } | undefined)?.day_of_month ?? null;
      if (day) setCardBill(db, short, c.minimum, day, today);
    }
  })();
  logActivity(db, "user", "money.card_register", null, { cards: cards.length });
  return listCards(db);
}

/** Every card you told Nikki about: what you owe now (the last balance less payments to it since), APR, minimum, day. */
export function listCards(db: DB): CardView[] {
  const snaps = listSnapshots(db);
  const entries = listEntries(db);
  const fromAccounts: CardView[] = listAccounts(db)
    .filter((a) => a.kind === "card")
    .map((a) => {
      const snap = [...snaps].reverse().find((s) => s.scope === "account" && s.accountId === a.id);
      const paid = snap ? entries.filter((e) => e.toAccountId === a.id && (e.kind === "debt_payment" || e.kind === "transfer") && isAfter(e, snap)).reduce((s, e) => s + e.amount, 0) : 0;
      const t = a.terms as { apr?: number; minimum?: number; dueDay?: number };
      return { id: a.id, name: a.alias.replace(/\s+card$/i, ""), owed: snap ? Math.max(0, snap.amount - paid) : null, owedAsOf: snap?.asOfDate ?? null, apr: typeof t.apr === "number" ? t.apr : null, minimum: typeof t.minimum === "number" ? t.minimum : null, dueDay: typeof t.dueDay === "number" ? t.dueDay : null };
    });
  // Cards you named only as a monthly bill ("<bank> card minimum on the 10th", 22 Dec) are cards too: one list, one
  // name each (27 Dec review). Their minimum and day come from the bill.
  const known = new Set(fromAccounts.map((c) => c.name.toLowerCase()));
  const fromBills = (db.prepare("SELECT id, title, amount_paise, day_of_month FROM fin_due WHERE recurrence = 'monthly' AND category = 'card_minimum' AND origin = 'card' AND status != 'removed' ORDER BY created_at").all() as { id: string; title: string; amount_paise: number | null; day_of_month: number | null }[])
    .map((b) => ({ id: b.id, name: b.title.replace(/\s+card minimum$/i, "").trim(), owed: null, owedAsOf: null, apr: null, minimum: b.amount_paise, dueDay: b.day_of_month }))
    .filter((c) => c.name && !known.has(c.name.toLowerCase()));
  // A card in both: fill the register's gaps from its bill.
  for (const c of fromAccounts) {
    const b = db.prepare("SELECT amount_paise, day_of_month FROM fin_due WHERE recurrence = 'monthly' AND category = 'card_minimum' AND origin = 'card' AND status != 'removed' AND lower(title) = lower(?)").get(`${c.name} card minimum`) as { amount_paise: number | null; day_of_month: number | null } | undefined;
    if (b) {
      c.minimum ??= b.amount_paise;
      c.dueDay ??= b.day_of_month;
    }
  }
  return [...fromAccounts, ...fromBills];
}
