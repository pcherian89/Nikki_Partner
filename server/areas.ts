import { getSetting, setSetting, type DB } from "./db.js";
import { openCommitments } from "./commitments.js";

/**
 * Your six areas. Every task, reminder, promise and email decision can belong to one of them, or to none yet ("No area
 * yet"). Nothing is guessed from keywords: you set an area with one tap, and Nikki remembers it. A task made from an
 * email starts in that email's area, and later email from the same sender starts there too.
 */
import { AREAS, isArea, type AreaId } from "../shared/areas.js";
export { AREAS, isArea };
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

/** An item's area: the one you set; for an email, else the one you gave that sender before. */
export function areaOf(db: DB, id: string, sender?: string | null, map = read(db, ITEMS)): AreaId | null {
  const own = map[id];
  if (isArea(own)) return own;
  if (id.startsWith("email:") && sender) {
    const s = read(db, SENDERS)[sender.toLowerCase()];
    if (isArea(s)) return s;
  }
  return null;
}

export function setItemArea(db: DB, id: string, area: string | null, sender?: string | null) {
  const map = read(db, ITEMS);
  if (area && isArea(area)) map[id] = area;
  else delete map[id];
  setSetting(db, ITEMS, JSON.stringify(map));
  if (id.startsWith("email:") && sender) {
    const s = read(db, SENDERS);
    if (area && isArea(area)) s[sender.toLowerCase()] = area;
    else delete s[sender.toLowerCase()];
    setSetting(db, SENDERS, JSON.stringify(s));
  }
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
  line: string;
  alert: boolean;
}
export interface AreaRow {
  id: string;
  kind: "task" | "reminder" | "commitment";
  title: string;
  detail: string;
  area: string | null;
}

const localDate = (iso: string, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type TRow = { id: string; title: string; deadline: string | null; planned_date: string | null };
type RRow = { id: string; title: string; remind_at: string; task_id: string | null };

function gather(db: DB, tz: string, today: string) {
  const map = read(db, ITEMS);
  const tasks = (db.prepare("SELECT id, title, deadline, planned_date FROM tasks WHERE deleted = 0 AND status = 'open' AND type = 'action' ORDER BY COALESCE(deadline, planned_date, '9999'), title").all() as TRow[]).map((t) => ({ t, area: areaOf(db, `task:${t.id}`, null, map) }));
  const rems = (db.prepare("SELECT id, title, remind_at, task_id FROM reminders WHERE status IN ('pending','due') ORDER BY remind_at").all() as RRow[])
    .filter((r) => localDate(r.remind_at, tz) <= today)
    .map((r) => ({ r, area: areaOf(db, r.task_id ? `task:${r.task_id}` : `reminder:${r.id}`, null, map) }));
  const owed = openCommitments(db)
    .filter((c) => c.direction === "theirs")
    .map((c) => ({ c, area: areaOf(db, c.taskId ? `task:${c.taskId}` : `commitment:${c.id}`, null, map) }));
  return { tasks, rems, owed };
}

/** The six areas with their open counts, and how many items have no area yet. `emails` are Home's email decisions. */
export function areaSummaries(db: DB, tz: string, today: string, emails: { area?: string | null }[]): { areas: AreaSummary[]; none: number } {
  const g = gather(db, tz, today);
  const areas = AREAS.map((a) => {
    const tasks = g.tasks.filter((x) => x.area === a.id);
    const dueToday = tasks.filter((x) => !!x.t.deadline && x.t.deadline <= today).length;
    const reminders = g.rems.filter((x) => x.area === a.id).length;
    const owed = g.owed.filter((x) => x.area === a.id).length;
    const mail = emails.filter((e) => e.area === a.id).length;
    const parts = [tasks.length ? plural(tasks.length, "task") : "", reminders ? plural(reminders, "reminder") : "", owed ? `${owed} owed to you` : "", mail ? plural(mail, "email") : ""].filter(Boolean);
    return { id: a.id, name: a.name, short: a.short, tasks: tasks.length, dueToday, reminders, owed, emails: mail, line: parts.join(" · ") || "All clear", alert: dueToday > 0 };
  });
  const none = g.tasks.filter((x) => !x.area).length + g.owed.filter((x) => !x.area).length + emails.filter((e) => !e.area).length;
  return { areas, none };
}

const dayText = (d: string, today: string) => (d === today ? "today" : d < today ? `was ${d}` : d);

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
    if (a !== want || r.task_id) continue; // a task's reminder is shown with the task
    rows.push({ id: `reminder:${r.id}`, kind: "reminder", title: r.title, detail: "Reminder", area: a });
  }
  for (const { c, area: a } of g.owed) {
    if (a !== want) continue;
    rows.push({ id: `commitment:${c.id}`, kind: "commitment", title: `${c.who || "Someone"}: ${c.what}`, detail: c.due ? `Owed ${dayText(c.due, today)}` : "No date", area: a });
  }
  return rows;
}
