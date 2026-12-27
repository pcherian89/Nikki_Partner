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
 * Schema 17 (additive): fin_milestones (your evidence for each goal's milestone: a count, an amount or "verified"),
 * fin_goal_status (the last computed status per goal, to notice changes), fin_suggestions (tasks Nikki proposes when
 * something changes; you accept or dismiss), fin_events (things that happened, once each), fin_month_close (each closed
 * month's actuals, compared with the locked baseline).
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
CREATE TABLE IF NOT EXISTS fin_milestones (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  value TEXT NOT NULL,
  as_of TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fin_goal_status (
  goal_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  line TEXT NOT NULL DEFAULT '',
  as_of TEXT NOT NULL,
  previous TEXT
);
CREATE TABLE IF NOT EXISTS fin_suggestions (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  why TEXT NOT NULL DEFAULT '',
  area TEXT,
  goal_id TEXT,
  planned_date TEXT,
  status TEXT NOT NULL DEFAULT 'proposed',
  task_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS fin_suggestions_status ON fin_suggestions(status, created_at);
CREATE TABLE IF NOT EXISTS fin_events (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fin_month_close (
  month TEXT PRIMARY KEY,
  income_paise INTEGER NOT NULL,
  spend_paise INTEGER NOT NULL,
  debt_paid_paise INTEGER NOT NULL,
  closing_paise INTEGER NOT NULL,
  closing_source TEXT NOT NULL,
  closed_at TEXT NOT NULL
);
-- Schema 18 (additive): the land sale (27 Dec). One row per broker: stage, priority, the five answers, fee terms, the
-- broker's view of the price, and the next step. Names and numbers are app data only, never in the code.
CREATE TABLE IF NOT EXISTS land_brokers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  place TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'A',
  stage TEXT NOT NULL DEFAULT 'not_contacted',
  not_fit_reason TEXT NOT NULL DEFAULT '',
  answers TEXT NOT NULL DEFAULT '{}',
  fee_terms TEXT NOT NULL DEFAULT '',
  price_view TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  exclusive_asked INTEGER NOT NULL DEFAULT 0,
  messaged_on TEXT,
  visit_on TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/** Exported with "Export my data" and restored by "Import from a file". */
export const MONEY_TABLES = ["fin_accounts", "fin_snapshots", "fin_entries", "fin_due", "fin_earmarks", "fin_forecasts", "fin_goals", "plan_items", "fin_milestones", "fin_goal_status", "fin_suggestions", "fin_events", "fin_month_close", "land_brokers"];
