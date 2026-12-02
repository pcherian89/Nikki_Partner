/**
 * Phase 0 foundation tables. Additive only: nothing here changes or drops an existing table, so older code keeps
 * working on a migrated database and the pre-upgrade snapshot (db.ts) can always be put back.
 *
 * These tables hold system state (sessions, jobs, approvals, the activity log, AI spend, notifications), not the
 * user's planning data, so they are deliberately NOT in `TABLES` (export/import) — an export never carries session
 * hashes, credentials or approval records.
 */
export const SYSTEM_SCHEMA = `
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  verified_at TEXT,
  second_factor INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  confidential INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  ai_allowed INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS connected_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  account_hint TEXT,
  space_id TEXT NOT NULL,
  status TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  credential_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  summary TEXT,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS agent_runs_agent ON agent_runs(agent_id, started_at);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  schedule TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  system INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  lease_owner TEXT,
  lease_until TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  catch_up TEXT NOT NULL DEFAULT 'once',
  last_status TEXT,
  last_error TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  scheduled_for TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS job_runs_job ON job_runs(job_id, started_at);
CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  space_id TEXT NOT NULL,
  agent_id TEXT,
  level TEXT NOT NULL,
  params TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  approved_hash TEXT,
  approval_valid_until TEXT,
  approved_by_session TEXT,
  execute_after TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  error TEXT,
  reason TEXT,
  snoozed_until TEXT
);
CREATE INDEX IF NOT EXISTS actions_status ON actions(status, created_at);
CREATE TABLE IF NOT EXISTS activity_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT,
  space_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE TRIGGER IF NOT EXISTS activity_log_no_update BEFORE UPDATE ON activity_log BEGIN SELECT RAISE(ABORT, 'The activity log is append-only.'); END;
CREATE TRIGGER IF NOT EXISTS activity_log_no_delete BEFORE DELETE ON activity_log BEGIN SELECT RAISE(ABORT, 'The activity log is append-only.'); END;
CREATE TABLE IF NOT EXISTS ai_usage (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  month TEXT NOT NULL,
  day TEXT NOT NULL,
  workflow TEXT NOT NULL,
  agent_id TEXT,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_usage_month ON ai_usage(month, day);
CREATE TABLE IF NOT EXISTS budget_reservations (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  month TEXT NOT NULL,
  day TEXT NOT NULL,
  workflow TEXT NOT NULL,
  agent_id TEXT,
  amount_usd REAL NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  sensitive INTEGER NOT NULL DEFAULT 0,
  link TEXT,
  space_id TEXT,
  dedupe_key TEXT UNIQUE,
  read_at TEXT,
  push_status TEXT NOT NULL DEFAULT 'none',
  push_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created_at);
-- Phase 1A: Google sign-in round trips (single use, 10 minutes; only a hash of the state is kept).
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  session_id TEXT,
  verifier TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT
);
-- Phase 1A: extra details for calendar events copied from Google (the event itself is a row in meetings).
CREATE TABLE IF NOT EXISTS google_events (
  meeting_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  calendar_name TEXT,
  event_id TEXT NOT NULL,
  date TEXT,
  title TEXT,
  html_link TEXT,
  location TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS google_events_account ON google_events(account_id);
-- Stage 2: reply drafts kept in Nikki until you send them yourself (one open draft per conversation).
CREATE TABLE IF NOT EXISTS email_drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT,
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  reply_to_sender TEXT,
  reply_to_subject TEXT,
  gmail_link TEXT,
  gmail_draft_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_drafts_account ON email_drafts(account_id);
-- Release 1: what you told Nikki about your email ("emails from Asha are important", "ignore newsletters").
CREATE TABLE IF NOT EXISTS email_preferences (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(kind, value)
);
-- Release 1: how Nikki sorted an email (needs reply, waiting, FYI, noise). Short reason only, no email content.
-- Keyed by conversation and its latest message date, so a new reply is sorted again. Kept 30 days; removed on disconnect.
CREATE TABLE IF NOT EXISTS email_triage (
  key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  by_ai INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_triage_account ON email_triage(account_id);
-- What you cleared from Home: "handled" (you dealt with it), "hidden" (off Home, the task or commitment stays) or
-- "not_important". item = "email:<account>|<thread>", "task:<id>", "commitment:<id>", "reminder:<id>". sig = what it
-- looked like when cleared (an email's message count, a task's dates): it only comes back when that changes, such as
-- a new message in the conversation. Nothing in Gmail or anywhere else is changed.
CREATE TABLE IF NOT EXISTS home_cleared (
  item TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  sig TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- Release 2: what Nikki is handling for you. Each one was set up in conversation and confirmed by you; nothing here
-- runs unless its status is 'active' and agents aren't stopped. kind: briefing | follow_up | meeting_prep.
CREATE TABLE IF NOT EXISTS responsibilities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_run_at TEXT,
  last_result TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  done_at TEXT
);
-- Release 2: commitments both ways. direction 'mine' = you owe it; 'theirs' = someone owes you.
CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  what TEXT NOT NULL,
  who TEXT NOT NULL DEFAULT '',
  due TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  source TEXT NOT NULL DEFAULT 'chat',
  link TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  done_at TEXT
);
-- Final release: the inbox review. One row per conversation Nikki looked at (by its latest message), so each email is
-- read once: 'filtered' (noise, with the reason, so you can see what was left out), 'reviewed' (read by the AI) or
-- 'pending'. Headers only (sender, subject); no email text. Kept 30 days; removed when an account is disconnected.
CREATE TABLE IF NOT EXISTS inbox_seen (
  key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  result TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT '',
  sender_email TEXT,
  subject TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_seen_account ON inbox_seen(account_id, at);
-- What a review found: an action, a request, a promise (yours or theirs), a changed deadline, something delivered, a
-- changed meeting. Linked to the task or commitment it created or updated, and to its email. status: new | kept | done
-- | dismissed. A dismissed finding is never recreated from the same email (same conversation and fingerprint).
CREATE TABLE IF NOT EXISTS inbox_findings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  what TEXT NOT NULL,
  who TEXT NOT NULL DEFAULT '',
  due TEXT,
  due_firm INTEGER NOT NULL DEFAULT 0,
  confidence TEXT NOT NULL DEFAULT 'medium',
  why TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT '',
  sender_email TEXT,
  link TEXT,
  fingerprint TEXT NOT NULL,
  important INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  task_id TEXT,
  commitment_id TEXT,
  change_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_findings_thread ON inbox_findings(account_id, thread_id);
CREATE INDEX IF NOT EXISTS inbox_findings_status ON inbox_findings(status, created_at);
-- Phase 1A: how many requests Nikki made to Google each day (no content).
CREATE TABLE IF NOT EXISTS provider_calls (
  day TEXT NOT NULL,
  product TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (day, product)
);
`;

/** Tables cleared by "Delete my data" in addition to the planning tables. Sessions, the activity log, AI spend and
 *  system jobs are kept: they are needed for security and for the budget, and the log records ids only. */
export const SYSTEM_WIPE_TABLES = ["notifications", "actions", "agent_runs", "job_runs", "google_events", "email_drafts", "responsibilities", "commitments", "inbox_seen", "inbox_findings"];

/** Columns added after a table first shipped (additive only). Applied on every start; a no-op once present. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["actions", "reason", "TEXT"],
  ["actions", "snoozed_until", "TEXT"],
  // Phase 1A: connected Google accounts.
  ["connected_accounts", "email", "TEXT"],
  ["connected_accounts", "display_name", "TEXT"],
  ["connected_accounts", "account_type", "TEXT"],
  ["connected_accounts", "google_sub", "TEXT"],
  ["connected_accounts", "services", "TEXT NOT NULL DEFAULT '[]'"],
  ["connected_accounts", "agent_access", "TEXT NOT NULL DEFAULT 'none'"],
  ["connected_accounts", "calendars", "TEXT NOT NULL DEFAULT '[]'"],
  ["connected_accounts", "sync_status", "TEXT"],
  ["connected_accounts", "last_sync_at", "TEXT"],
  ["connected_accounts", "connected_at", "TEXT"],
  // Release 1: the draft workspace (new emails, CC and BCC, earlier versions, the sending address kept with the draft).
  ["email_drafts", "kind", "TEXT NOT NULL DEFAULT 'reply'"],
  ["email_drafts", "cc", "TEXT NOT NULL DEFAULT ''"],
  ["email_drafts", "bcc", "TEXT NOT NULL DEFAULT ''"],
  ["email_drafts", "versions", "TEXT NOT NULL DEFAULT '[]'"],
  ["email_drafts", "from_email", "TEXT"],
  // Release 1: Save to Gmail (only with your per-account permission). What Nikki last wrote there, to spot edits made in Gmail.
  ["email_drafts", "gmail_message_id", "TEXT"],
  ["email_drafts", "gmail_saved_hash", "TEXT"],
  ["email_drafts", "gmail_saved_at", "TEXT"],
  ["email_drafts", "gmail_draft_url", "TEXT"],
  // Release 4: Drive files attached to a draft (references only; the file is read from Drive when it's saved or sent).
  ["email_drafts", "attachments", "TEXT NOT NULL DEFAULT '[]'"],
  // Final release: a commitment can belong to a task (one responsibility: the task, your promise, its reminders).
  ["commitments", "task_id", "TEXT"],
  ["oauth_states", "scopes", "TEXT NOT NULL DEFAULT ''"],
];
export function ensureSystemColumns(db: { prepare: (sql: string) => { all: () => unknown[]; run: () => unknown } }) {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes(column)) db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
  }
}
