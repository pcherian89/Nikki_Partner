import { clockIso, getSetting, getTask, type DB } from "./db.js";
import { addDays, currentInstant, localNow, localToUtc } from "./time.js";
import { eventsBetween } from "./google/calendarSync.js";
import { getPrefs } from "./system/notifications.js";
import { createReminder } from "./reminders.js";

/**
 * Nikki's own reminder for a task she put on today or tomorrow, when the email gave no time. A sensible fallback, not
 * a rule: today it's the afternoon (16:00, or soon after now if that has passed), tomorrow the morning (09:00), moved
 * out of meetings and quiet hours, and never in the past. When you change one of Nikki's reminders to another time,
 * that time becomes the default ("you like 11 AM"). No AI is used to pick it.
 */

/** Set by editReminder (reminders.ts) when you move one of Nikki's reminders. */
const KEY_TODAY = "auto_reminder_time_today";
const KEY_LATER = "auto_reminder_time_later";
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function inQuiet(db: DB, time: string): boolean {
  const q = getPrefs(db).quietHours;
  if (!q?.enabled) return false;
  const t = toMin(time);
  const s = toMin(q.start);
  const e = toMin(q.end);
  return s <= e ? t >= s && t < e : t >= s || t < e;
}

/** The time Nikki would choose for a task on `day`, or null when no sensible time is left (late tonight). */
export function suggestReminderTime(db: DB, tz: string, day: string, before?: string | null): { date: string; time: string } | null {
  const now = localNow(tz);
  if (day < now.date) return null;
  const isToday = day === now.date;
  const learned = getSetting(db, isToday ? KEY_TODAY : KEY_LATER);
  let t = toMin(learned && /^\d\d:\d\d$/.test(learned) ? learned : isToday ? "16:00" : "09:00");
  // Due at a set time that day: an hour before it, not after.
  if (before && /^\d\d:\d\d$/.test(before)) t = Math.min(t, toMin(before) - 60);
  if (isToday) {
    const soonest = Math.ceil((toMin(now.time) + 45) / 30) * 30; // at least 45 minutes away, on the half hour
    if (t < soonest) t = soonest;
  }
  // Not during a meeting: just after it ends.
  const meetings = eventsBetween(db, day, day).timed;
  for (let i = 0; i < 6; i++) {
    const m = meetings.find((x) => toMin(x.start) <= t && t < toMin(x.end));
    if (!m) break;
    t = toMin(m.end);
  }
  if (t >= 24 * 60) return null;
  if (inQuiet(db, toTime(t))) {
    if (isToday) return null; // too late today: no reminder rather than one in the night
    const q = getPrefs(db).quietHours;
    t = Math.max(t, toMin(q.end));
  }
  return { date: day, time: toTime(t) };
}

/**
 * Adds Nikki's reminder to a task on today or tomorrow, unless it already has one (yours or Nikki's). Returns the
 * reminder's local time, or null when none was added.
 */
export function autoRemind(db: DB, tz: string, task: { id: string; title: string; plannedDate: string | null; deadline: string | null; deadlineTime?: string | null }): string | null {
  const now = localNow(tz);
  const day = task.plannedDate;
  if (!day || (day !== now.date && day !== addDays(now.date, 1))) return null;
  if (db.prepare("SELECT 1 FROM reminders WHERE task_id = ? AND status IN ('pending','due')").get(task.id)) return null;
  // You removed Nikki's reminder for this task, or dealt with one today: no new one.
  if (getSetting(db, `auto_reminder_off:${task.id}`)) return null;
  const since = new Date(currentInstant().getTime() - 36 * 3600_000).toISOString();
  const closed = db.prepare("SELECT done_at FROM reminders WHERE task_id = ? AND status IN ('done','cancelled') AND done_at >= ?").all(task.id, since) as { done_at: string }[];
  if (closed.some((r) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(r.done_at)) === now.date)) return null;
  const when = suggestReminderTime(db, tz, day, task.deadlineTime);
  if (!when) return null;
  try {
    createReminder(db, { title: task.title, taskId: task.id, when, source: "nikki" }, tz);
    return when.time;
  } catch {
    return null;
  }
}

/**
 * One task, one day: Nikki's own reminders for a task sit on the day you plan to do it. When the task moves (by a
 * button, in chat, or from an email review), her reminder moves with it, keeping its time of day when that still
 * makes sense. A task on today or tomorrow with no reminder gets one. Reminders you set yourself never move.
 */
export function alignTaskReminders(db: DB, tz: string, taskId: string): void {
  const t = getTask(db, taskId);
  if (!t || t.status !== "open" || t.type !== "action") return;
  const now = localNow(tz);
  // The day you'll do it: the planned day, or (when none is planned) the deadline, today at the latest.
  const day = t.plannedDate ?? (t.deadline ? (t.deadline < now.date ? now.date : t.deadline) : null);
  if (!day || day < now.date) return;
  const mine = db.prepare("SELECT id, remind_at FROM reminders WHERE task_id = ? AND source = 'nikki' AND status = 'pending'").all(taskId) as { id: string; remind_at: string }[];
  const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso));
  const timeOf = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  for (const r of mine) {
    if (dayOf(r.remind_at) === day) continue;
    // Same time of day on the new day when it's still ahead and not in quiet hours; otherwise Nikki's usual time.
    let time: string | null = timeOf(r.remind_at);
    let at = localToUtc(day, time, tz);
    if (at.getTime() < currentInstant().getTime() + 15 * 60_000 || inQuiet(db, time)) {
      const s = suggestReminderTime(db, tz, day);
      time = s?.time ?? null;
      at = time ? localToUtc(day, time, tz) : at;
    }
    if (!time) {
      db.prepare("UPDATE reminders SET status = 'cancelled', done_at = ? WHERE id = ?").run(clockIso(), r.id);
      continue;
    }
    db.prepare("UPDATE reminders SET remind_at = ?, anchor = NULL, fired_at = NULL WHERE id = ?").run(at.toISOString(), r.id);
  }
  autoRemind(db, tz, { id: t.id, title: t.title, plannedDate: day, deadline: t.deadline, deadlineTime: t.deadline === day ? t.deadlineTime : null });
}

/** Today's and tomorrow's open tasks each have a reminder on their day (cheap: no AI, a few rows). */
export function alignPlannedReminders(db: DB, tz: string): void {
  const now = localNow(tz);
  const rows = db.prepare("SELECT id FROM tasks WHERE deleted = 0 AND status = 'open' AND type = 'action' AND (planned_date IN (?, ?) OR (planned_date IS NULL AND deadline <= ?))").all(now.date, addDays(now.date, 1), addDays(now.date, 1)) as { id: string }[];
  for (const r of rows) alignTaskReminders(db, tz, r.id);
}
