import type { DB } from "../db.js";
import { protectStoredSecrets } from "../security/secrets.js";
import { vaultStatus } from "../security/vault.js";
import { ensureExampleAgent } from "../agents/profiles.js";
import "../agents/engine.js"; // registers the agent job handler
import { logActivity } from "./activity.js";
import { recoverActions, runScheduledActions } from "./actions.js";
import { makeBackup, pruneBackups } from "./backup.js";
import { getBudget, meteringSince, saveBudget } from "./budget.js";
import { getSetting, setSetting } from "../db.js";
import { recoverJobs, registerJobHandler, upsertJob } from "./jobs.js";
import { pruneNotifications, sendQuietDigest } from "./notifications.js";
import { seedSpaces } from "./spaces.js";
import { runRestoreCheck } from "../google/recovery.js";
import { clearEmailFromChat } from "../google/accounts.js";
import { remindOffsiteBackup } from "./offsite.js";
import { registerHandling } from "../handling.js";
import { registerMoneyDaily } from "../money/daily.js";

registerJobHandler("system.quiet_digest", async (db) => void (await sendQuietDigest(db)));
registerJobHandler("system.scheduled_actions", async (db) => void (await runScheduledActions(db)));
registerJobHandler("system.backup", async (db) => {
  // Each nightly backup is test-restored straight away, so the recovery check always reflects the newest file.
  if (await makeBackup(db)) runRestoreCheck(db);
});
registerJobHandler("system.housekeeping", async (db) => {
  // Once a week, if the newest copy on your own device is more than 6 days old.
  await remindOffsiteBackup(db).catch(() => undefined);
  pruneNotifications(db);
  pruneBackups();
  // Email headers shown in chat are kept for 30 days at most.
  clearEmailFromChat(db, (_g, createdAt) => Date.parse(createdAt) < Date.now() - 30 * 86_400_000);
  db.prepare("DELETE FROM email_triage WHERE created_at < ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString());
  // Drafts are your own writing and are kept until you delete them (owner decision, 30 Nov 2026).
});

/** Seeds the built-in jobs (idempotent: ids are fixed, schedules kept unless changed here). */
export function seedSystemJobs(db: DB) {
  upsertJob(db, { id: "sys_quiet_digest", kind: "system.quiet_digest", name: "Quiet-hours summary", schedule: { type: "interval", minutes: 15 }, system: true, catchUp: "skip" });
  upsertJob(db, { id: "sys_scheduled_actions", kind: "system.scheduled_actions", name: "Run scheduled approved actions", schedule: { type: "interval", minutes: 1 }, system: true, catchUp: "once" });
  upsertJob(db, { id: "sys_backup", kind: "system.backup", name: "Nightly encrypted backup", schedule: { type: "daily", time: "02:30" }, system: true, catchUp: "once" });
  upsertJob(db, { id: "sys_housekeeping", kind: "system.housekeeping", name: "Tidy old notifications and backups", schedule: { type: "daily", time: "03:30" }, system: true, catchUp: "once" });
}

/** Runs once when the server starts (and in tests). Safe to run repeatedly. */
export async function bootstrapSystem(db: DB) {
  seedSpaces(db);
  const v = vaultStatus();
  if (v.problem) console.error(`[security] ${v.problem}`);
  const r = protectStoredSecrets(db);
  if (r.sealed || r.rewrapped) logActivity(db, "system", "secrets.protected", null, { count: r.sealed + r.rewrapped });
  recoverJobs(db);
  await recoverActions(db);
  seedSystemJobs(db);
  registerHandling(db); // what Nikki is handling: runs only what you set up and confirmed
  registerMoneyDaily(db); // morning money check: goals, alerts, plan window (only once a plan is loaded)
  ensureExampleAgent(db);
  meteringSince(db); // records when Nikki's own AI measurement began (no history is back-filled)
  applyApprovedBudget(db);
}

/**
 * Owner's approval (1 Dec 2026, final release): the monthly AI budget goes from $5 to $10, so three email reviews a
 * day fit. Once only, and only from the old $5 default: a budget you set yourself is never changed. The $0.25 daily
 * limit for background work stays.
 */
function applyApprovedBudget(db: DB) {
  if (getSetting(db, "budget_approved_10")) return;
  const b = getBudget(db);
  if (b.monthlyUsd === 5) {
    saveBudget(db, { ...b, monthlyUsd: 10 });
    logActivity(db, "system", "budget.approved_change", null, { from: 5, to: 10 });
  }
  setSetting(db, "budget_approved_10", new Date().toISOString());
}
