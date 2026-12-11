import { getSetting, setSetting, type DB } from "./db.js";
import { openCommitments } from "./commitments.js";
import { currentInstant } from "./time.js";

/**
 * Your six areas. Every task, reminder, promise, meeting and email decision can belong to one of them, or to none yet
 * ("No area yet"). Nothing is guessed: you set an area with one tap and Nikki remembers it, or your own words name it
 * ("Sutherland KT meeting"; see areaInWords). A task made from an
 * email starts in that email's area, and later email from the same sender starts there too.
 */
import { AREAS, areaInWords, isArea, type AreaId } from "../shared/areas.js";
export { AREAS, areaInWords, isArea };
export type { AreaId };

const ITEMS = "item_areas";
const SENDERS = "sender_areas";
const read = (db: DB, key: string): Record<string, string> => {
  try {
    return JSON.parse(getSetting(db, key) ?? "{}");
  } catch {
    return {};
  }
};

export const itemAreas = (db: DB) => read(db, ITEMS);

/** Your taps, plus open tasks and reminders whose own title names an area. What Today's area chips filter by. */
export function effectiveItemAreas(db: DB): Record<string, string> {
  const map = read(db, ITEMS);
  const out: Record<string, string> = {};
  for (const t of db.prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND status = 'open'").all() as { id: string; title: string }[]) {
    const a = areaInWords(t.title);
    if (a) out[`task:${t.id}`] = a;
  }
  for (const r of db.prepare("SELECT id, title FROM reminders WHERE status IN ('pending','due')").all() as { id: string; title: string }[]) {
    const a = areaInWords(r.title);
    if (a) out[`reminder:${r.id}`] = a;
  }
  const named = read(db, MEETINGS);
  const since = new Date(currentInstant().getTime() - 2 * 864e5).toISOString().slice(0, 10);
  for (const m of db.prepare("SELECT id, date, title FROM meetings WHERE deleted = 0 AND date >= ?").all(since) as { id: string; date: string; title: string }[]) {
    const a = meetingArea(db, m.date, m.title, named) ?? areaInWords(m.title);
    if (a) out[`meeting:${m.id}`] = a;
  }
  return { ...out, ...map };
}

/** An item's area: the one you set; for an email, else the one you gave that sender before. */
export function areaOf(db: DB, id: string, sender?: string | null, map = read(db, ITEMS), title?: string | null): AreaId | null {
  const own = map[id];
  if (isArea(own)) return own;
  if (own === "none") return null; // you said "No area"
  if (!id.startsWith("email:") && title) {
    const named = areaInWords(title);
    if (named) return named;
  }
  if (id.startsWith("email:") && sender) {
    const s = read(db, SENDERS)[sender.toLowerCase()];
    if (isArea(s)) return s;
  }
  return null;
}

export function setItemArea(db: DB, id: string, area: string | null, sender?: string | null) {
  const map = read(db, ITEMS);
  if (area && isArea(area)) map[id] = area;
  else if (!id.startsWith("email:") && titleNamesArea(db, id)) map[id] = "none";
  else delete map[id];
  setSetting(db, ITEMS, JSON.stringify(map));
  if (id.startsWith("email:") && sender) {
    const s = read(db, SENDERS);
    if (area && isArea(area)) s[sender.toLowerCase()] = area;
    else delete s[sender.toLowerCase()];
    setSetting(db, SENDERS, JSON.stringify(s));
  }
}

function titleNamesArea(db: DB, id: string): boolean {
  const [kind, key] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
  const row = kind === "task" ? db.prepare("SELECT title FROM tasks WHERE id = ?").get(key) : kind === "reminder" ? db.prepare("SELECT title FROM reminders WHERE id = ?").get(key) : kind === "meeting" ? db.prepare("SELECT title FROM meetings WHERE id = ?").get(key) : undefined;
  return !!areaInWords((row as { title?: string } | undefined)?.title);
}

/** The AI's guess for an email thread (account|thread). Shown as "Suggested: Revivo"; it counts only once you confirm. */
const SUGGESTED = "suggested_areas";
export function rememberSuggestedArea(db: DB, key: string, area: string) {
  if (!isArea(area)) return;
  const map = read(db, SUGGESTED);
  map[key] = area;
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete map[k];
  setSetting(db, SUGGESTED, JSON.stringify(map));
}
export function suggestedArea(db: DB, id: string, map = read(db, SUGGESTED)): AreaId | null {
  const a = id.startsWith("email:") ? map[id.slice(6)] : null;
  return isArea(a) ? a : null;
}

export interface AreaSummary {
  id: string;
  name: string;
  short: string;
  tasks: number;
  dueToday: number;
  reminders: number;
  owed: number;
  emails: number;
  /** Meetings in this area over the next 7 days (counted on the Home button). */
  meetingsWeek: number;
  /** Reminders of their own (not a task's, not a meeting's heads-up) due in the next 7 days, or already due (counted on the Home button). */
  remindersWeek: number;
  line: string;
  alert: boolean;
}
export interface AreaRow {
  id: string;
  kind: "task" | "reminder" | "commitment" | "meeting";
  title: string;
  detail: string;
  area: string | null;
}

const localDate = (iso: string, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type TRow = { id: string; title: string; deadline: string | null; planned_date: string | null };
type RRow = { id: string; title: string; remind_at: string; task_id: string | null };
type MRow = { id: string; date: string; title: string; start: string; end: string };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};
// Same wording as the rest of the app ("Today", "Tomorrow", "December 3").
const dayLabel = (d: string, today: string) => (d === today ? "Today" : d === addDays(today, 1) ? "Tomorrow" : new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }));

function gather(db: DB, tz: string, today: string) {
  const map = read(db, ITEMS);
  const tasks = (db.prepare("SELECT id, title, deadline, planned_date FROM tasks WHERE deleted = 0 AND status = 'open' AND type = 'action' ORDER BY COALESCE(deadline, planned_date, '9999'), title").all() as TRow[]).map((t) => ({ t, area: areaOf(db, `task:${t.id}`, null, map, t.title) }));
  // A task's reminder is in its task's area (however the task got it); any other reminder in its own.
  const taskArea = new Map(tasks.map((x) => [x.t.id, x.area]));
  const rems = (db.prepare("SELECT id, title, remind_at, task_id FROM reminders WHERE status IN ('pending','due') ORDER BY remind_at").all() as RRow[])
    .map((r) => ({ r, area: r.task_id && taskArea.has(r.task_id) ? taskArea.get(r.task_id)! : areaOf(db, r.task_id ? `task:${r.task_id}` : `reminder:${r.id}`, null, map, r.title) }));
  const owed = openCommitments(db)
    .filter((c) => c.direction === "theirs")
    .map((c) => ({ c, area: areaOf(db, c.taskId ? `task:${c.taskId}` : `commitment:${c.id}`, null, map) }));
  const named = read(db, MEETINGS);
  // Meetings from today as far ahead as Nikki copies your calendar (about a month), in the area their title names (or the one you tapped).
  const meetings = (db.prepare("SELECT id, date, title, start, end FROM meetings WHERE deleted = 0 AND date >= ? AND date <= ? ORDER BY date, start").all(today, addDays(today, 31)) as MRow[]).map((m) => ({ m, area: map[`meeting:${m.id}`] === "none" ? null : isArea(map[`meeting:${m.id}`]) ? (map[`meeting:${m.id}`] as AreaId) : meetingArea(db, m.date, m.title, named) ?? areaOf(db, `meeting:${m.id}`, null, map, m.title) }));
  return { tasks, rems, owed, meetings };
}

/** The six areas with their open counts, and how many items have no area yet. `emails` are Home's email decisions. */
export function areaSummaries(db: DB, tz: string, today: string, emails: { area?: string | null }[]): { areas: AreaSummary[]; none: number } {
  const g = gather(db, tz, today);
  // A meeting's 30-minute heads-up counts with its meeting, not again as a reminder.
  let meetingRem = new Set<string>();
  try {
    meetingRem = new Set(Object.values(JSON.parse(getSetting(db, "schedule_reminders") ?? "{}") as Record<string, string>));
  } catch {
    /* none */
  }
  const areas = AREAS.map((a) => {
    const tasks = g.tasks.filter((x) => x.area === a.id);
    const dueToday = tasks.filter((x) => !!x.t.deadline && x.t.deadline <= today).length;
    const reminders = g.rems.filter((x) => x.area === a.id).length;
    const owed = g.owed.filter((x) => x.area === a.id).length;
    const mail = emails.filter((e) => e.area === a.id).length;
    const meetings = g.meetings.filter((x) => x.area === a.id).length;
    const parts = [tasks.length ? plural(tasks.length, "task") : "", meetings ? plural(meetings, "meeting") : "", reminders ? plural(reminders, "reminder") : "", owed ? `${owed} owed to you` : "", mail ? plural(mail, "email") : ""].filter(Boolean);
    return { id: a.id, name: a.name, short: a.short, tasks: tasks.length, dueToday, reminders, owed, emails: mail, remindersWeek: g.rems.filter((x) => x.area === a.id && !x.r.task_id && !meetingRem.has(x.r.id) && localDate(x.r.remind_at, tz) <= addDays(today, 6)).length, meetingsWeek: g.meetings.filter((x) => x.area === a.id && x.m.date <= addDays(today, 6)).length, line: parts.join(" · ") || "All clear", alert: dueToday > 0 };
  });
  const none = g.tasks.filter((x) => !x.area).length + g.owed.filter((x) => !x.area).length + emails.filter((e) => !e.area).length;
  return { areas, none };
}

const dayText = (d: string, today: string) => (d === today ? "today" : d < today ? `was ${dayLabel(d, today)}` : d === addDays(today, 1) ? "tomorrow" : dayLabel(d, today));

/** Everything open for one area (or for "none": what has no area yet). Emails are added by the caller (they live on Home). */
export function areaRows(db: DB, tz: string, today: string, area: string): AreaRow[] {
  const want = area === "none" ? null : area;
  const g = gather(db, tz, today);
  const rows: AreaRow[] = [];
  for (const { t, area: a } of g.tasks) {
    if (a !== want) continue;
    rows.push({ id: `task:${t.id}`, kind: "task", title: t.title, detail: t.deadline ? `Due ${dayText(t.deadline, today)}` : t.planned_date ? `Planned ${dayText(t.planned_date, today)}` : "No day yet", area: a });
  }
  for (const { r, area: a } of g.rems) {
    if (a !== want) continue; // a task's reminder shows here too, as it does on Today
    const when = new Date(r.remind_at);
    const d = localDate(r.remind_at, tz);
    const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(when);
    rows.push({ id: `reminder:${r.id}`, kind: "reminder", title: r.title, detail: `${d < today ? "Was due " : ""}${dayLabel(d, today)}, ${time}`, area: a });
  }
  for (const { m, area: a } of g.meetings) {
    if (a !== want || want === null) continue; // meetings with no area aren't listed under "No area yet"
    rows.push({ id: `meeting:${m.id}`, kind: "meeting", title: m.title, detail: `${dayLabel(m.date, today)}, ${h12(m.start)}–${h12(m.end)}`, area: a });
  }
  for (const { c, area: a } of g.owed) {
    if (a !== want) continue;
    rows.push({ id: `commitment:${c.id}`, kind: "commitment", title: `${c.who || "Someone"}: ${c.what}`, detail: c.due ? `Owed ${dayText(c.due, today)}` : "No date", area: a });
  }
  return rows;
}

/**
 * Once (11 Dec): tasks added in chat before Nikki saved areas for them ("… this is for Sutherland. Save it as a task")
 * get the area that message named. Only when the message named exactly one area and made exactly one open task, and
 * the task has no area yet.
 */
export function backfillChatTaskAreas(db: DB) {
  if (getSetting(db, "chat_task_areas_v1")) return;
  setSetting(db, "chat_task_areas_v1", "1");
  const map = read(db, ITEMS);
  const since = new Date(currentInstant().getTime() - 14 * 864e5).toISOString();
  const msgs = db.prepare("SELECT text, created_at FROM messages WHERE role = 'user' AND created_at >= ? ORDER BY seq").all(since) as { text: string; created_at: string }[];
  let changed = false;
  for (let i = 0; i < msgs.length; i++) {
    const area = areaInWords(msgs[i].text);
    if (!area) continue;
    const until = msgs[i + 1]?.created_at ?? new Date(Date.parse(msgs[i].created_at) + 5 * 60_000).toISOString();
    const made = db.prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND status = 'open' AND created_at >= ? AND created_at <= ?").all(msgs[i].created_at, until) as { id: string; title: string }[];
    if (made.length !== 1 || map[`task:${made[0].id}`] || areaInWords(made[0].title)) continue;
    map[`task:${made[0].id}`] = area;
    changed = true;
  }
  if (changed) setSetting(db, ITEMS, JSON.stringify(map));
}

/**
 * Areas for calendar meetings, kept by day and title ("2026-12-14|call with venkatesh" -> "sutherland"). Google gives a
 * meeting a new id in Nikki on each read, so the area you named when adding it is kept by what it is, not by id.
 */
const MEETINGS = "meeting_areas";
const meetingKey = (date: string, title: string) => `${date}|${title.trim().toLowerCase().replace(/\s+/g, " ")}`;
export function setMeetingArea(db: DB, date: string, title: string, area: string | null) {
  const m = read(db, MEETINGS);
  if (area && isArea(area)) m[meetingKey(date, title)] = area;
  else delete m[meetingKey(date, title)];
  setSetting(db, MEETINGS, JSON.stringify(m));
}
export function meetingArea(db: DB, date: string, title: string, map = read(db, MEETINGS)): AreaId | null {
  const a = map[meetingKey(date, title)];
  return isArea(a) ? a : null;
}
