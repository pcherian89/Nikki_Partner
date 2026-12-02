import { getSetting, type DB } from "./db.js";
import { addDays, localNow } from "./time.js";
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
export function suggestReminderTime(db: DB, tz: string, day: string): { date: string; time: string } | null {
  const now = localNow(tz);
  if (day < now.date) return null;
  const isToday = day === now.date;
  const learned = getSetting(db, isToday ? KEY_TODAY : KEY_LATER);
  let t = toMin(learned && /^\d\d:\d\d$/.test(learned) ? learned : isToday ? "16:00" : "09:00");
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
export function autoRemind(db: DB, tz: string, task: { id: string; title: string; plannedDate: string | null; deadline: string | null }): string | null {
  const now = localNow(tz);
  const day = task.plannedDate;
  if (!day || (day !== now.date && day !== addDays(now.date, 1))) return null;
  if (db.prepare("SELECT 1 FROM reminders WHERE task_id = ? AND status IN ('pending','due')").get(task.id)) return null;
  const when = suggestReminderTime(db, tz, day);
  if (!when) return null;
  try {
    createReminder(db, { title: task.title, taskId: task.id, when, source: "nikki" }, tz);
    return when.time;
  } catch {
    return null;
  }
}
