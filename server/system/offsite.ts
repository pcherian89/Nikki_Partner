import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import { clockIso, closeAll, getSetting, setSetting, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { currentInstant } from "../time.js";
import { openFile } from "../security/vault.js";
import { logActivity } from "./activity.js";
import { AAD } from "./backup.js";
import { notify } from "./notifications.js";

/**
 * The off-server copy and the recovery procedure (Release 1).
 *
 * Nightly backups sit on the same Railway volume as Nikki, so the copy that protects against losing the volume is the
 * one you download to your Mac or iPhone. This file:
 * - checks a downloaded backup you upload back ("Check a backup file"): it is decrypted in a temporary folder,
 *   SQLite's integrity check runs, your records are counted, and the copy is deleted. Nothing is changed.
 * - restores from a backup file ("Restore from a backup file"), only when you confirm and type RESTORE. The current
 *   database is kept beside it (nikki.db.before-restore-…), so a restore can itself be undone.
 * - reminds you once a week when the newest off-server copy is more than 6 days old.
 * Every step needs the same encryption key (NIKKI_ENCRYPTION_KEY, saved in your password manager).
 */

const DAY = 86_400_000;
const VERIFIED = "backup_offsite_verified";

export interface BackupReport {
  ok: boolean;
  detail: string;
  tables: number;
  counts: { tasks: number; messages: number; drafts: number; notes: number };
  newestRecordAt: string | null;
}

const count = (r: Database.Database, table: string) => {
  try {
    return (r.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } catch {
    return 0;
  }
};

/** Decrypts an uploaded backup into a temporary file and checks it. The plain copy never outlives this call. */
function inspect(sealed: Buffer, keep?: string): BackupReport {
  const empty = { tasks: 0, messages: 0, drafts: 0, notes: 0 };
  if (!sealed?.length) return { ok: false, detail: "The file was empty.", tables: 0, counts: empty, newestRecordAt: null };
  let plain: Buffer;
  try {
    plain = openFile(sealed, AAD);
  } catch {
    return { ok: false, detail: "This file couldn't be opened. It isn't a Nikki backup, it was damaged, or it was made with a different encryption key.", tables: 0, counts: empty, newestRecordAt: null };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-check-"));
  const file = path.join(tmp, "check.db");
  try {
    fs.writeFileSync(file, plain, { mode: 0o600 });
    const r = new Database(file, { readonly: true, fileMustExist: true });
    let report: BackupReport;
    try {
      const integrity = r.pragma("integrity_check", { simple: true });
      const tables = (r.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
      const core = ["tasks", "messages", "settings"].every((t) => r.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(t));
      let newest: string | null = null;
      try {
        newest = (r.prepare("SELECT MAX(created_at) AS t FROM messages").get() as { t: string | null }).t;
      } catch {
        newest = null;
      }
      const counts = { tasks: count(r, "tasks WHERE deleted = 0"), messages: count(r, "messages"), drafts: count(r, "email_drafts"), notes: count(r, "memory_items") };
      const ok = integrity === "ok" && core;
      report = { ok, detail: ok ? `The backup opened and passed its check (${tables} tables).` : `The backup opened but failed its check (${String(integrity).slice(0, 80)}).`, tables, counts, newestRecordAt: newest };
    } finally {
      r.close();
    }
    if (report.ok && keep) fs.copyFileSync(file, keep);
    return report;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** "Check a backup file": proves the copy on your device can be restored, without changing anything. */
export function verifyBackupFile(db: DB, sealed: Buffer, name: string): BackupReport {
  const report = inspect(sealed);
  if (report.ok) setSetting(db, VERIFIED, JSON.stringify({ at: clockIso(), file: name.slice(0, 80), newestRecordAt: report.newestRecordAt }));
  logActivity(db, "user", report.ok ? "backup.offsite_verified" : "backup.offsite_check_failed", name.slice(0, 80), {});
  return report;
}

export function lastOffsiteCheck(db: DB): { at: string; file: string; newestRecordAt: string | null } | null {
  try {
    return JSON.parse(getSetting(db, VERIFIED) ?? "null");
  } catch {
    return null;
  }
}

/**
 * Restores the personal database from a backup file you upload. Checks the file first; then closes the database,
 * keeps the current file as nikki.db.before-restore-<time>, and puts the restored one in its place. Nikki reopens it
 * on the next request (and brings its structure up to date). You'll be asked to sign in again.
 */
export function restoreFromBackup(sealed: Buffer): { report: BackupReport; keptAs: string } {
  const target = config.databasePath;
  const staging = `${target}.restoring`;
  fs.rmSync(staging, { force: true });
  const report = inspect(sealed, staging);
  if (!report.ok) throw new UserFacingError(`Nothing was restored. ${report.detail}`, 400, "backup_invalid");
  const stamp = currentInstant().toISOString().replace(/[:.]/g, "-");
  const keptAs = `${target}.before-restore-${stamp}`;
  closeAll(); // checkpoints the WAL into the main file
  try {
    if (fs.existsSync(target)) fs.renameSync(target, keptAs);
    for (const ext of ["-wal", "-shm"]) fs.rmSync(`${target}${ext}`, { force: true });
    fs.renameSync(staging, target);
  } catch (e) {
    // Put the original back if anything went wrong half way.
    if (!fs.existsSync(target) && fs.existsSync(keptAs)) fs.renameSync(keptAs, target);
    fs.rmSync(staging, { force: true });
    throw new UserFacingError(`The restore stopped and your current data was left in place: ${(e as Error).message}`, 500, "restore_failed");
  }
  return { report, keptAs: path.basename(keptAs) };
}

/** Weekly nudge: the off-server copy is what protects you if the server's storage is lost. */
export async function remindOffsiteBackup(db: DB) {
  const last = db.prepare("SELECT at FROM activity_log WHERE kind = 'backup.downloaded' ORDER BY seq DESC LIMIT 1").get() as { at: string } | undefined;
  const age = last ? currentInstant().getTime() - Date.parse(last.at) : Infinity;
  if (age < 6 * DAY) return null;
  const week = Math.floor(currentInstant().getTime() / (7 * DAY));
  return notify(db, {
    category: "security",
    priority: "normal",
    title: "Time to save this week's backup",
    body: last ? `Your newest backup on your own device is ${Math.floor(age / DAY)} days old. Open Nikki → Context → Safety → Backups and tap Download, then keep the file in iCloud Drive or on your Mac.` : "There's no copy of Nikki's backup on your own devices yet. Open Nikki → Context → Safety → Backups and tap Download.",
    link: "/?view=context#safety",
    dedupeKey: `backup-offsite-${week}`,
  });
}
