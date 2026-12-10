import { getSetting, setSetting, updateTask, type DB } from "./db.js";

/**
 * A meeting whose time isn't fixed yet is not put on the schedule: it becomes a task "Fix time for <meeting>" on its
 * day (Pothen, 10 Dec). Once Nikki adds that meeting to the calendar, the task is done by itself.
 */
export const fixTimeTitle = (summary: string) => `Fix time for ${summary.trim()}`;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The meeting is now in the calendar: its open "Fix time for …" task (same day, same name) is done. */
export function fixTimeDone(db: DB, date: string, summary: string) {
  const t = norm(summary);
  if (!t) return;
  const rows = db.prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND status = 'open' AND title LIKE 'Fix time for %' AND IFNULL(planned_date, ?) = ?").all(date, date) as { id: string; title: string }[];
  for (const r of rows) {
    const m = norm(r.title.slice("Fix time for ".length));
    if (m && (m === t || t.includes(m) || m.includes(t))) updateTask(db, r.id, { status: "done" });
  }
}

/** Once: earlier "<meeting> (time not fixed yet)" tasks get the new wording. */
export function renameOldFixTimeTasks(db: DB) {
  if (getSetting(db, "fix_time_tasks_v1")) return;
  setSetting(db, "fix_time_tasks_v1", "1");
  const rows = db.prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND title LIKE '% (time not fixed yet)'").all() as { id: string; title: string }[];
  for (const r of rows) db.prepare("UPDATE tasks SET title = ? WHERE id = ?").run(fixTimeTitle(r.title.replace(/ \(time not fixed yet\)$/, "")), r.id);
}
