import { effectiveItemAreas, isArea, setItemArea } from "./areas.js";
import { clockIso, getSetting, setSetting, type DB } from "./db.js";
import { createReminder } from "./reminders.js";
import { addDays, currentInstant, fromMinutes, localNow, localToUtc, toMinutes } from "./time.js";

/**
 * Everything on your schedule with a time gets a Nikki reminder 30 minutes before it starts: meetings kept in Nikki
 * and meetings read from your linked calendars alike (11 Dec, Pothen: "when something is on schedule there should be
 * automatic reminder"). Runs with the reminder clock, for today and the next two days.
 *
 * - Kept by what the meeting is (day, title, start), because a linked calendar gives a meeting a new id on each read.
 * - A meeting that moves gets a new reminder at its new time; one that disappears has its pending reminder cancelled.
 * - A reminder you removed is never put back for the same meeting. Your own reminders are never touched.
 * - The reminder carries the meeting's area.
 */
export const SCHEDULE_REMIND_BEFORE = 30;
const KEY = "schedule_reminders";

const norm = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");
const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};

export function syncScheduleReminders(db: DB, tz: string): number {
  const today = localNow(tz).date;
  const meetings = db
    .prepare("SELECT id, date, title, start, end FROM meetings WHERE deleted = 0 AND date >= ? AND date <= ? ORDER BY date, start")
    .all(today, addDays(today, 2)) as { id: string; date: string; title: string; start: string; end: string }[];
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(getSetting(db, KEY) ?? "{}");
  } catch {
    map = {};
  }
  const now = currentInstant().getTime();
  const seen = new Set<string>();
  let areas: Record<string, string> | null = null;
  let created = 0;
  let changed = false;

  for (const m of meetings) {
    if (!m.start || !m.end || m.start >= m.end) continue;
    const key = `${m.date}|${norm(m.title)}|${m.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (map[key]) {
      // A heads-up is only useful before the meeting. Once it has started, the reminder closes by itself, so you are
      // never asked to tick off a class or meeting that is over (21 Dec, Pothen).
      if (localToUtc(m.date, m.start, tz).getTime() <= now) closeHeadsUp(db, map[key]);
      continue; // already has one, or you removed it
    }
    const mins = toMinutes(m.start) - SCHEDULE_REMIND_BEFORE;
    const when = mins >= 0 ? { date: m.date, time: fromMinutes(mins) } : { date: addDays(m.date, -1), time: fromMinutes(mins + 24 * 60) };
    if (localToUtc(when.date, when.time, tz).getTime() <= now) continue; // too late for a heads-up
    try {
      const r = createReminder(db, { title: `${m.title} at ${h12(m.start)}`, when, source: "nikki" }, tz);
      map[key] = r.reminder.id;
      changed = true;
      if (r.created) {
        created++;
        areas ??= effectiveItemAreas(db);
        const a = areas[`meeting:${m.id}`];
        if (isArea(a)) setItemArea(db, `reminder:${r.reminder.id}`, a);
      }
    } catch {
      /* a bad time on one meeting never stops the others */
    }
  }

  // Meetings that moved, were cancelled or are over: drop their record, and cancel a reminder that hasn't fired.
  for (const [key, rid] of Object.entries(map)) {
    if (seen.has(key)) continue;
    const date = key.slice(0, 10);
    if (date >= today && date <= addDays(today, 2))
      db.prepare("UPDATE reminders SET status = 'cancelled', done_at = ? WHERE id = ? AND source = 'nikki' AND status = 'pending'").run(clockIso(), rid);
    else if (date < today) closeHeadsUp(db, rid);
    delete map[key];
    changed = true;
  }
  if (changed) setSetting(db, KEY, JSON.stringify(map));
  closeOldHeadsUps(db, tz);
  return created;
}

/** Closes a meeting heads-up that is still open (it fired, or never fired), without touching any other reminder. */
function closeHeadsUp(db: DB, id: string) {
  db.prepare("UPDATE reminders SET status = 'cancelled', done_at = ? WHERE id = ? AND source = 'nikki' AND task_id IS NULL AND status IN ('pending','due')").run(clockIso(), id);
}

/**
 * Once: heads-ups for meetings that were already over before the rule above existed. Matched exactly (same title
 * "<meeting> at <time>" and same time, 30 minutes before the meeting), so no reminder you set yourself is touched.
 */
function closeOldHeadsUps(db: DB, tz: string) {
  if (getSetting(db, "schedule_reminders_closed_v1")) return;
  const today = localNow(tz).date;
  const now = currentInstant().getTime();
  const past = db
    .prepare("SELECT date, title, start FROM meetings WHERE date >= ? AND date <= ? AND start IS NOT NULL AND start <> ''")
    .all(addDays(today, -45), today) as { date: string; title: string; start: string }[];
  for (const m of past) {
    if (localToUtc(m.date, m.start, tz).getTime() > now) continue;
    const mins = toMinutes(m.start) - SCHEDULE_REMIND_BEFORE;
    const when = mins >= 0 ? { date: m.date, time: fromMinutes(mins) } : { date: addDays(m.date, -1), time: fromMinutes(mins + 24 * 60) };
    db.prepare(
      "UPDATE reminders SET status = 'cancelled', done_at = ? WHERE source = 'nikki' AND task_id IS NULL AND status IN ('pending','due') AND lower(title) = lower(?) AND remind_at = ?",
    ).run(clockIso(), `${m.title} at ${h12(m.start)}`, localToUtc(when.date, when.time, tz).toISOString());
  }
  setSetting(db, "schedule_reminders_closed_v1", "1");
}
