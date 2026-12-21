import { effectiveItemAreas, isArea, setItemArea } from "./areas.js";
import { createMeeting, getSetting, newId, setSetting, type DB } from "./db.js";
import { addDays } from "./time.js";

/**
 * Meetings that repeat every week on the same days (21 Dec, Pothen: his Mon/Wed/Fri 5 PM class stopped showing after
 * the four sessions Nikki had saved). Nikki keeps the next four weeks of each series on your schedule, so every
 * session gets its 30-minute heads-up like any other meeting.
 *
 * - A series starts when you ask for something "every Monday and Wednesday" and Nikki saves those sessions, and once
 *   for classes already saved that way (the same title and time on 3+ days over at least two weekdays).
 * - A session you cancel stays cancelled: Nikki never adds the same day back.
 * - "Stop repeating <name>" ends a series after today and removes its later sessions.
 * - Only meetings kept in Nikki; a linked calendar repeats its own events.
 */
export interface MeetingSeries {
  id: string;
  title: string;
  weekdays: number[]; // 0 = Sunday … 6 = Saturday
  start: string;
  end: string;
  from: string;
  until: string | null;
  area: string | null;
}

const KEY = "meeting_series";
const AHEAD_DAYS = 28;
const norm = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
const DAY_WORDS: [RegExp, number][] = [
  [/\bsun(?:day)?s?\b/i, 0],
  [/\bmon(?:day)?s?\b/i, 1],
  [/\btue(?:s|sday)?s?\b/i, 2],
  [/\bwed(?:nesday)?s?\b/i, 3],
  [/\bthu(?:r|rs|rsday)?s?\b/i, 4],
  [/\bfri(?:day)?s?\b/i, 5],
  [/\bsat(?:urday)?s?\b/i, 6],
];

export function listSeries(db: DB): MeetingSeries[] {
  try {
    return JSON.parse(getSetting(db, KEY) ?? "[]") as MeetingSeries[];
  } catch {
    return [];
  }
}
function saveSeries(db: DB, list: MeetingSeries[]) {
  setSetting(db, KEY, JSON.stringify(list));
}

function addSeries(db: DB, s: Omit<MeetingSeries, "id">): MeetingSeries | null {
  const list = listSeries(db);
  const same = list.find((x) => !x.until && norm(x.title) === norm(s.title) && x.start === s.start);
  if (same) {
    same.weekdays = [...new Set([...same.weekdays, ...s.weekdays])].sort();
    saveSeries(db, list);
    return same;
  }
  const made = { ...s, id: newId("ser") };
  saveSeries(db, [...list, made]);
  return made;
}

/** After a chat turn saved meetings: "every Mon, Wed and Fri" in your words turns the sessions into a series. */
export function seriesFromWords(db: DB, said: string, saved: { id: string; date: string; title: string; start: string; end: string }[]): MeetingSeries | null {
  if (!/\b(?:every|each)\b|\bweekly\b|\bon (?:mon|tue|wed|thu|fri|sat|sun)[a-z]*s\b/i.test(said) || !saved.length) return null;
  const first = saved[0];
  const same = saved.filter((m) => norm(m.title) === norm(first.title) && m.start === first.start && m.end === first.end);
  const said_days = DAY_WORDS.filter(([re]) => re.test(said)).map(([, d]) => d);
  const days = [...new Set([...same.map((m) => weekday(m.date)), ...said_days])].sort();
  if (!days.length || (same.length < 2 && !said_days.length)) return null;
  const areas = effectiveItemAreas(db);
  const area = areas[`meeting:${first.id}`];
  return addSeries(db, { title: first.title, weekdays: days, start: first.start, end: first.end, from: same.map((m) => m.date).sort()[0], until: null, area: isArea(area) ? area : null });
}

/** Once: classes you already asked Nikki to repeat, saved before series existed. */
function detectOnce(db: DB, today: string) {
  if (getSetting(db, "meeting_series_detect_v1")) return;
  setSetting(db, "meeting_series_detect_v1", "1");
  const rows = db
    .prepare("SELECT id, date, title, start, end FROM meetings WHERE deleted = 0 AND IFNULL(source, 'manual') <> 'calendar' AND feed_id IS NULL AND date >= ? ORDER BY date")
    .all(addDays(today, -35)) as { id: string; date: string; title: string; start: string; end: string }[];
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.start || !r.end) continue;
    const k = `${norm(r.title)}|${r.start}|${r.end}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const areas = effectiveItemAreas(db);
  for (const g of groups.values()) {
    const dates = [...new Set(g.map((r) => r.date))];
    const days = [...new Set(dates.map(weekday))].sort();
    if (dates.length < 3 || days.length < 2) continue;
    const area = g.map((r) => areas[`meeting:${r.id}`]).find(isArea);
    addSeries(db, { title: g[0].title, weekdays: days, start: g[0].start, end: g[0].end, from: dates[0], until: null, area: area ?? null });
  }
}

/** Keeps the next four weeks of every series on the schedule. Returns how many sessions were added. */
export function syncMeetingSeries(db: DB, today: string): number {
  detectOnce(db, today);
  let added = 0;
  for (const s of listSeries(db)) {
    if (s.until && s.until < today) continue;
    for (let i = 0; i < AHEAD_DAYS; i++) {
      const d = addDays(today, i);
      if (d < s.from || (s.until && d > s.until) || !s.weekdays.includes(weekday(d))) continue;
      // Any session that day, kept, moved or cancelled by you, counts: Nikki never puts one back.
      const exists = db.prepare("SELECT 1 FROM meetings WHERE date = ? AND lower(trim(title)) = ?").get(d, norm(s.title));
      if (exists) continue;
      const m = createMeeting(db, { date: d, title: s.title, start: s.start, end: endNow(db, s) });
      if (s.area && isArea(s.area)) setItemArea(db, `meeting:${m.id}`, s.area);
      added++;
    }
  }
  return added;
}

/** The end time you last gave this class ("class ends at 5:45" changes every session, and the next ones too). */
function endNow(db: DB, s: MeetingSeries): string {
  const r = db.prepare("SELECT end FROM meetings WHERE deleted = 0 AND lower(trim(title)) = ? AND start = ? ORDER BY created_at DESC, date DESC LIMIT 1").get(norm(s.title), s.start) as { end: string } | undefined;
  return r?.end && r.end > s.start ? r.end : s.end;
}

/** "Stop repeating the fitness class": ends the series whose title shares the most words, after today. */
export function stopSeries(db: DB, words: string, today: string): MeetingSeries | null {
  const want = norm(words).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !["the", "class", "classes", "meeting", "meetings", "session", "sessions", "repeating"].includes(w));
  const list = listSeries(db);
  const score = (s: MeetingSeries) => want.filter((w) => norm(s.title).includes(w)).length;
  const live = list.filter((s) => !s.until || s.until >= today);
  const best = live.length === 1 && !want.length ? live[0] : live.sort((a, b) => score(b) - score(a))[0];
  if (!best || (want.length && !score(best) && live.length > 1)) return null;
  best.until = today < best.from ? best.from : today;
  saveSeries(db, list);
  // Its later sessions go too; today's and earlier ones stay.
  db.prepare("UPDATE meetings SET deleted = 1 WHERE date > ? AND lower(trim(title)) = ? AND start = ? AND IFNULL(source, 'manual') <> 'calendar' AND feed_id IS NULL").run(today, norm(best.title), best.start);
  return best;
}
