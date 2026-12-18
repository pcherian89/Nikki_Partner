/**
 * Money and the recovery plan (schema 16, additive only).
 *
 * Every amount is a whole number of paise (₹1 = 100 paise): never a fraction, so sums are exact.
 * Nothing here holds an account number, a card number or a bank login: accounts have a short name you choose.
 *
 * - fin_accounts: your accounts by name (bank, cash, card, loan). Debt terms live on the card or loan account.
 * - fin_snapshots: a balance you reported, for one account or for all your bank accounts together, at a time.
 * - fin_entries: money in or out you told Nikki about (receipt, expense, transfer, debt payment). A correction never
 *   overwrites: the old row is marked replaced and points at the new one. Undo marks it undone.
 * - fin_due: bills, EMIs, card minimums (direction 'out') and expected income (direction 'in'). A row with recurrence
 *   'monthly' is a template; each month's real occurrence is its own row (template id + ':' + YYYY-MM) so what was paid
 *   is kept per month. Expected income is never counted as cash.
 * - fin_earmarks: money set aside (emergency reserve, move fund) so the same rupee is never counted twice.
 * - fin_forecasts: the plan's baseline (locked, never edited) and later forecast versions.
 * - fin_goals: the plan's goals with their measurable targets (the contract) and current status.
 * - plan_items: the plan's dated actions with stable ids. Each becomes an ordinary Nikki task 14 days ahead.
 */
export const MONEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS fin_accounts (
  id TEXT PRIMARY KEY,
  alias TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  terms TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fin_snapshots (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  account_id TEXT,
  amount_paise INTEGER NOT NULL,
  as_of TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'chat',
  confidence TEXT NOT NULL DEFAULT 'reported',
  status TEXT NOT NULL DEFAULT 'active',
  replaced_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fin_snapshots_date ON fin_snapshots(status, as_of);
CREATE TABLE IF NOT EXISTS fin_entries (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  amount_paise INTEGER NOT NULL,
  account_id TEXT,
  to_account_id TEXT,
  due_id TEXT,
  in_snapshot INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'chat',
  status TEXT NOT NULL DEFAULT 'active',
  replaced_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fin_entries_date ON fin_entries(status, date);
CREATE TABLE IF NOT EXISTS fin_due (
  id TEXT PRIMARY KEY,
  template_id TEXT,
  direction TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  essential INTEGER NOT NULL DEFAULT 1,
  amount_paise INTEGER,
  due_date TEXT,
  day_of_month INTEGER,
  month TEXT,
  recurrence TEXT NOT NULL DEFAULT 'once',
  confirmed INTEGER NOT NULL DEFAULT 0,
  condition TEXT,
  paid_paise INTEGER NOT NULL DEFAULT 0,
  account_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  origin TEXT NOT NULL DEFAULT 'chat',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fin_due_template ON fin_due(template_id, month);
CREATE TABLE IF NOT EXISTS fin_earmarks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  release_condition TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fin_forecasts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  as_of TEXT NOT NULL,
  data TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  locked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS fin_baseline_locked BEFORE UPDATE ON fin_forecasts WHEN OLD.locked = 1 BEGIN SELECT RAISE(ABORT, 'The plan baseline is locked.'); END;
CREATE TABLE IF NOT EXISTS fin_goals (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  contract TEXT NOT NULL,
  baseline TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_items (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  day INTEGER,
  planned_date TEXT,
  baseline_date TEXT,
  deadline TEXT,
  title TEXT NOT NULL,
  workstream TEXT NOT NULL DEFAULT '',
  expected_outcome TEXT NOT NULL DEFAULT '',
  estimate_minutes INTEGER,
  priority TEXT NOT NULL DEFAULT 'high',
  item_class TEXT NOT NULL,
  goal_ids TEXT NOT NULL DEFAULT '[]',
  approval_gate TEXT NOT NULL DEFAULT '',
  area TEXT,
  depends_on TEXT,
  reason TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL UNIQUE,
  parent_event_id TEXT,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plan_items_date ON plan_items(status, planned_date);
`;

/** Exported with "Export my data" and restored by "Import from a file". */
export const MONEY_TABLES = ["fin_accounts", "fin_snapshots", "fin_entries", "fin_due", "fin_earmarks", "fin_forecasts", "fin_goals", "plan_items"];
