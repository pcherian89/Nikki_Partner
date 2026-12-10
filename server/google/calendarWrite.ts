import { createHash } from "node:crypto";
import { z } from "zod";
import { clockIso, getSetting, setSetting, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { addDays, currentInstant, fromMinutes, localNow, localToUtc, toMinutes, weekdayOf } from "../time.js";
import { AwaitingProvider, DefiniteFailure, proposeAction, registerActionHandler, type Action } from "../system/actions.js";
import { logActivity } from "../system/activity.js";

import { accessToken, accountName, googleAccount, markNeedsReconnect, usableAccounts, type GoogleAccount } from "./accounts.js";
import { eventsBetween, isRestricted, syncGoogleCalendar } from "./calendarSync.js";
import { rebuildPlanMeetings } from "../planOps.js";
import { fixTimeDone } from "../fixTime.js";
import { arr, callReadTool, callWriteTool, GoogleError } from "./mcp.js";

/**
 * Release 3: adding, moving, changing and cancelling Google Calendar events.
 *
 * - Only in an account where you allowed calendar changes (service "calendar_edit", Google's calendar.events scope).
 * - Every change is an action (actions.ts): you see exactly what will change, in which calendar of which account,
 *   with any clash, and nothing happens until you tap. The approval is bound to those exact details.
 * - Before adding, Nikki checks the calendar for the same event at the same time, so a repeat never makes a second one.
 * - After a change, Nikki reads the event back from Google to confirm it really happened ("verified"), then refreshes
 *   its copy of the calendar. "Did you add it?" is answered from that record, never from memory.
 * - Changes with guests (invitations go out) need the stronger "consequential" approval; your own events one tap.
 * - Times are in your time zone (Nikki's), sent to Google with that zone so they land where you meant.
 */

export type CalOp = "create" | "update" | "delete";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

export const ChangeSchema = z
  .object({
    op: z.enum(["create", "update", "delete"]),
    accountId: z.string().min(1).max(60),
    calendarId: z.string().min(1).max(300),
    eventId: z.string().max(300).nullable(),
    summary: z.string().trim().min(1).max(200),
    date: z.string().regex(ISO),
    start: z.string().regex(HM).nullable(),
    end: z.string().regex(HM).nullable(),
    allDay: z.boolean(),
    /** RFC 5545 RRULE line ("RRULE:FREQ=WEEKLY;BYDAY=MO"), only for a new event. */
    recurrence: z.string().regex(/^RRULE:[A-Z0-9=;,:-]{3,200}$/).nullable(),
    location: z.string().max(200).nullable(),
    attendees: z.array(z.string().regex(EMAIL).max(160)).max(20),
    tz: z.string().min(1).max(60),
    /** What the event was before (moves and changes), shown on the card and used to check the result. */
    before: z.object({ summary: z.string().max(200), date: z.string().regex(ISO), start: z.string().regex(HM).nullable(), end: z.string().regex(HM).nullable() }).nullable(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (!c.allDay && (!c.start || !c.end)) ctx.addIssue({ code: "custom", message: "A timed event needs a start and an end." });
    if (!c.allDay && c.start && c.end && c.end <= c.start) ctx.addIssue({ code: "custom", message: "The end must be after the start." });
    if (c.op !== "create" && !c.eventId) ctx.addIssue({ code: "custom", message: "Which event?" });
  });
export type CalChange = z.infer<typeof ChangeSchema>;

const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};
const dayText = (date: string, today: string) =>
  date === today ? "today" : date === addDays(today, 1) ? "tomorrow" : `${weekdayOf(date).slice(0, 3)} ${Number(date.slice(8))} ${new Date(`${date}T12:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
const whenText = (c: { date: string; start: string | null; end: string | null; allDay?: boolean }, today: string) =>
  `${dayText(c.date, today)}${c.allDay || !c.start ? ", all day" : `, ${h12(c.start)}–${h12(c.end!)}`}`;

/** Accounts whose calendar Nikki may change (you allowed it). */
export const editableAccounts = (db: DB) => usableAccounts(db, "calendar").filter((a) => a.services.includes("calendar_edit"));

/** One plain line for the card and for chat: what will happen, where. */
export function describeChange(db: DB, c: CalChange): string {
  const acc = googleAccount(db, c.accountId);
  const where = acc ? accountName(acc) : "your calendar";
  const today = localNow(c.tz).date;
  const guests = c.attendees.length ? ` with ${c.attendees.join(", ")} (Google emails them an invitation)` : "";
  const repeat = c.recurrence ? `, repeating ${plainRule(c.recurrence)}` : "";
  if (c.op === "create") return `Add “${c.summary}” to Google Calendar (${where}): ${whenText(c, today)}${repeat}${guests}.`;
  if (c.op === "delete") return `Cancel “${c.summary}” (${whenText(c.before ?? c, today)}) in Google Calendar (${where}). It's removed from your calendar${c.attendees.length ? " and the guests are told" : ""}.`;
  const b = c.before;
  const moved = b && (b.date !== c.date || b.start !== c.start || b.end !== c.end);
  const renamed = b && b.summary !== c.summary;
  const parts = [moved ? `move it from ${whenText(b!, today)} to ${whenText(c, today)}` : "", renamed ? `rename it to “${c.summary}”` : "", c.location ? `set the place to ${c.location}` : ""].filter(Boolean);
  return `Change “${b?.summary ?? c.summary}” in Google Calendar (${where}): ${parts.join(", ") || "update it"}${guests}.`;
}

/** Readable time-zone name, e.g. "India Standard Time". */
export function tzName(tz: string): string {
  try {
    const part = new Intl.DateTimeFormat("en-GB", { timeZone: tz, timeZoneName: "long" }).formatToParts(new Date()).find((x) => x.type === "timeZoneName")?.value;
    return part ? `${part} (${tz})` : tz;
  } catch {
    return tz;
  }
}
const longDate = (date: string, today: string) => {
  const d = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return date === today ? `${d} (today)` : date === addDays(today, 1) ? `${d} (tomorrow)` : d;
};
const lengthText = (start: string, end: string) => {
  const m = toMinutes(end) - toMinutes(start);
  const hrs = Math.floor(m / 60);
  const min = m % 60;
  return [hrs ? `${hrs} hour${hrs === 1 ? "" : "s"}` : "", min ? `${min} minutes` : ""].filter(Boolean).join(" ");
};

/**
 * Every detail of a calendar change, one per line, for the message you approve: the event, which calendar, the date,
 * the time with its time zone, how long, repeats, place, guests and whether Google emails anyone.
 */
export function changeDetails(db: DB, c: CalChange): string {
  const acc = googleAccount(db, c.accountId);
  const today = localNow(c.tz).date;
  const main = !c.calendarId || c.calendarId === "primary" || c.calendarId === acc?.email;
  const lines: string[] = [];
  lines.push(`Event: ${c.op === "update" && c.before && c.before.summary !== c.summary ? `${c.before.summary} → ${c.summary}` : c.summary}`);
  lines.push(`Calendar: ${acc ? accountName(acc) : "your calendar"}${acc?.email && acc.email !== accountName(acc) ? ` (${acc.email})` : ""}, ${main ? "main calendar" : c.calendarId}`);
  const slot = (x: { date: string; start: string | null; end: string | null }, allDay: boolean) =>
    allDay || !x.start || !x.end ? `${longDate(x.date, today)}, all day` : `${longDate(x.date, today)}, ${h12(x.start)}–${h12(x.end)}`;
  const b = c.before;
  const moved = c.op === "update" && b && (b.date !== c.date || b.start !== c.start || b.end !== c.end);
  if (c.op === "delete") lines.push(`When: ${slot(b ?? c, c.allDay)}`);
  else if (moved) {
    lines.push(`Was: ${slot(b!, !b!.start)}`);
    lines.push(`Now: ${slot(c, c.allDay)}`);
  } else lines.push(`When: ${slot(c, c.allDay)}`);
  if (!c.allDay && c.start && c.end && c.op !== "delete") {
    lines.push(`Time zone: ${tzName(c.tz)}`);
    lines.push(`Length: ${lengthText(c.start, c.end)}`);
  }
  if (c.recurrence) lines.push(`Repeats: ${plainRule(c.recurrence)}`);
  if (c.location) lines.push(`Place: ${c.location}`);
  if (c.op !== "delete") lines.push(`Guests: ${c.attendees.length ? c.attendees.join(", ") + (c.op === "update" ? " (added)" : "") : c.op === "update" ? "unchanged" : "none"}`);
  lines.push(
    c.attendees.length
      ? `Emails: Google emails ${c.op === "update" ? "the event's guests" : "an invitation to " + c.attendees.join(", ")}.`
      : `Emails: none. Google won't email anyone about this${c.op === "create" ? "" : ", including any guests already on the event"}.`,
  );
  return lines.join("\n");
}

export function plainRule(rule: string): string {
  const f = /FREQ=(\w+)/.exec(rule)?.[1];
  const days = /BYDAY=([\w,]+)/.exec(rule)?.[1];
  const names: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };
  const count = /COUNT=(\d+)/.exec(rule)?.[1];
  const base = f === "DAILY" ? "every day" : f === "WEEKLY" ? `every ${days ? days.split(",").map((d) => names[d] ?? d).join(" and ") : "week"}` : f === "MONTHLY" ? "every month" : f === "YEARLY" ? "every year" : "regularly";
  return count ? `${base}, ${count} times` : base;
}

/** Timed events that overlap the change (its own event excluded). */
export function clashes(db: DB, c: Pick<CalChange, "date" | "start" | "end" | "allDay" | "eventId">): { title: string; start: string; end: string }[] {
  if (c.allDay || !c.start || !c.end) return [];
  const s = toMinutes(c.start);
  const e = toMinutes(c.end);
  const own = c.eventId ? new Set((db.prepare("SELECT meeting_id FROM google_events WHERE event_id = ?").all(c.eventId) as { meeting_id: string }[]).map((r) => r.meeting_id)) : new Set<string>();
  return eventsBetween(db, c.date, c.date)
    .timed.filter((m) => !own.has(m.id) && toMinutes(m.start) < e && toMinutes(m.end) > s)
    .map((m) => ({ title: m.title, start: m.start, end: m.end }));
}

/** An event already in the calendar with the same title at the same time (so adding it again would duplicate it). */
export function sameEventExists(db: DB, c: Pick<CalChange, "date" | "start" | "summary" | "allDay">): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const ev = eventsBetween(db, c.date, c.date);
  if (c.allDay) return ev.allDay.some((m) => norm(m.title) === norm(c.summary));
  return ev.timed.some((m) => m.start === c.start && norm(m.title) === norm(c.summary));
}

/** Free gaps of at least `minutes` on a day, between `from` and `to` (local HH:MM), not in the past. */
export function freeSlots(db: DB, tz: string, date: string, minutes: number, from = "09:00", to = "18:00"): { start: string; end: string }[] {
  const now = localNow(tz);
  let cursor = toMinutes(from);
  if (date === now.date) cursor = Math.max(cursor, Math.ceil((toMinutes(now.time) + 10) / 15) * 15);
  const endOfWindow = toMinutes(to);
  const busy = eventsBetween(db, date, date)
    .timed.map((m) => [toMinutes(m.start), toMinutes(m.end)] as const)
    .sort((a, b) => a[0] - b[0]);
  const slots: { start: string; end: string }[] = [];
  for (const [bs, be] of busy) {
    if (bs - cursor >= minutes && cursor + minutes <= endOfWindow) slots.push({ start: fromMinutes(cursor), end: fromMinutes(Math.min(bs, endOfWindow)) });
    cursor = Math.max(cursor, be);
  }
  if (endOfWindow - cursor >= minutes) slots.push({ start: fromMinutes(cursor), end: fromMinutes(endOfWindow) });
  return slots;
}

/** The account to use for a new event: the one you named, the one you used last time, or the only one allowed. */
export function pickAccount(db: DB, named?: string): { account: GoogleAccount } | { ask: GoogleAccount[] } | { none: true } {
  const list = editableAccounts(db);
  if (!list.length) return { none: true };
  if (named) {
    const n = named.toLowerCase();
    const hit = list.filter((a) => (a.email ?? "").toLowerCase().includes(n) || a.label.toLowerCase().includes(n) || n.includes((a.email ?? "").toLowerCase()));
    if (hit.length === 1) return { account: hit[0] };
  }
  if (list.length === 1) return { account: list[0] };
  const last = getSetting(db, "calendar_default_account");
  const remembered = list.find((a) => a.id === last);
  return remembered ? { account: remembered } : { ask: list };
}

export const rememberAccount = (db: DB, accountId: string) => setSetting(db, "calendar_default_account", accountId);

/** Proposes the change as an action (nothing happens until you approve it). The same change asked twice is one action. */
export function proposeCalendarChange(db: DB, c: CalChange): { action: Action; text: string; clash: { title: string; start: string; end: string }[] } {
  const parsed = ChangeSchema.safeParse(c);
  if (!parsed.success) throw new UserFacingError(parsed.error.issues[0]?.message ?? "Those event details aren't valid.", 400, "invalid_event");
  const acc = googleAccount(db, c.accountId);
  if (!acc || !acc.services.includes("calendar_edit") || acc.status !== "connected") throw new UserFacingError("Nikki isn't allowed to change that calendar.", 403, "calendar_edit_not_allowed");
  const text = describeChange(db, c);
  const clash = c.op === "delete" ? [] : clashes(db, c);
  const bucket = Math.floor(Date.now() / (10 * 60_000));
  let key = "cal:" + createHash("sha256").update(JSON.stringify({ ...c, tz: undefined })).digest("hex").slice(0, 32) + `:${bucket}`;
  // The same change asked again after a "No", a failure or a success is a new request, not the old closed one (after a
  // success, Google is checked first, so nothing is added twice).
  const prior = db.prepare("SELECT status FROM actions WHERE idempotency_key = ?").get(key) as { status: string } | undefined;
  if (prior && ["rejected", "failed", "expired", "cancelled", "succeeded"].includes(prior.status)) key += `:${Date.now()}`;
  const action = proposeAction(db, {
    kind: c.attendees.length ? "google.calendar_invite" : "google.calendar_change",
    title: text.replace(/\.$/, ""),
    spaceId: acc.spaceId,
    params: c as unknown as Record<string, unknown>,
    idempotencyKey: key,
  });
  return { action, text, clash };
}

// ---------- doing it ----------

const callRead = (db: DB, acc: GoogleAccount, tool: string, args: Record<string, unknown>) =>
  callReadTool({ db, accountId: acc.id, product: "calendar", tool, args, token: (force) => accessToken(db, acc.id, force) });

function toArgs(c: CalChange): { tool: "create_event" | "update_event" | "delete_event"; args: Record<string, unknown> } {
  const level = c.attendees.length ? "ALL" : "NONE";
  const times = c.allDay
    ? { startTime: c.date, endTime: addDays(c.date, 1), allDay: true }
    : { startTime: `${c.date}T${c.start}:00`, endTime: `${c.date}T${c.end}:00`, timeZone: c.tz };
  if (c.op === "delete") return { tool: "delete_event", args: { calendarId: c.calendarId, eventId: c.eventId, notificationLevel: level } };
  if (c.op === "update") {
    const args: Record<string, unknown> = { calendarId: c.calendarId, eventId: c.eventId, summary: c.summary, notificationLevel: level, ...times };
    if (c.location) args.location = c.location;
    if (c.attendees.length) args.addedAttendees = c.attendees.map((email) => ({ email }));
    return { tool: "update_event", args };
  }
  const args: Record<string, unknown> = { calendarId: c.calendarId, summary: c.summary, notificationLevel: level, ...times };
  if (c.location) args.location = c.location;
  if (c.recurrence) args.recurrenceData = [c.recurrence];
  if (c.attendees.length) args.attendees = c.attendees.map((email) => ({ email }));
  return { tool: "create_event", args };
}

const eventOf = (r: Record<string, any> | null) => (r && typeof r.event === "object" && r.event ? r.event : r) as Record<string, any> | null;
const startOf = (e: Record<string, any>) => String(e?.start?.dateTime ?? e?.start?.date ?? e?.startTime ?? "");

/** Does Google's event start where the change says? Times with an offset are compared as instants. */
function sameStart(e: Record<string, any>, c: CalChange): boolean {
  const s = startOf(e);
  if (!s) return false;
  if (c.allDay) return s.slice(0, 10) === c.date;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) return Math.abs(Date.parse(s) - localToUtc(c.date, c.start!, c.tz).getTime()) < 60_000;
  return s.slice(0, 16) === `${c.date}T${c.start}`;
}

/** Looks for the event in Google at that time (used to avoid duplicates and to reconcile an interrupted add). */
async function findInGoogle(db: DB, acc: GoogleAccount, c: CalChange): Promise<Record<string, any> | null> {
  const from = c.allDay ? `${c.date}T00:00:00` : `${c.date}T${c.start}:00`;
  const to = c.allDay ? `${addDays(c.date, 1)}T00:00:00` : `${c.date}T${c.end}:00`;
  const r = await callRead(db, acc, "list_events", { calendarId: c.calendarId, startTime: from, endTime: to, timeZone: c.tz });
  const norm = (t: unknown) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return arr<Record<string, any>>(r.events ?? r.items).find((e) => norm(e.summary) === norm(c.summary) && sameStart(e, c) && e.status !== "cancelled") ?? null;
}

async function verify(db: DB, acc: GoogleAccount, c: CalChange, eventId: string | null): Promise<{ verified: boolean; link: string | null; note?: string }> {
  try {
    if (c.op === "delete") {
      const r = await callRead(db, acc, "get_event", { calendarId: c.calendarId, eventId: c.eventId }).catch((e) => {
        if (e instanceof GoogleError && /not ?found|404|deleted|gone/i.test(e.message)) return null;
        throw e;
      });
      const e = eventOf(r);
      return { verified: !e || e.status === "cancelled", link: null };
    }
    const id = eventId ?? c.eventId;
    const e = id ? eventOf(await callRead(db, acc, "get_event", { calendarId: c.calendarId, eventId: id })) : await findInGoogle(db, acc, c);
    if (!e) return { verified: false, link: null, note: "Google didn't show the event when Nikki checked." };
    const ok = String(e.summary ?? "").trim().toLowerCase() === c.summary.trim().toLowerCase() && sameStart(e, c);
    const link = typeof e.htmlLink === "string" && /^https:\/\/(www\.)?google\.com\/calendar\//.test(e.htmlLink) ? e.htmlLink : null;
    return { verified: ok, link, ...(ok ? {} : { note: "Google has the event, but its details don't match exactly. Please check it in Google Calendar." }) };
  } catch {
    return { verified: false, link: null, note: "Nikki couldn't read the event back from Google to confirm." };
  }
}

async function finish(db: DB, acc: GoogleAccount, c: CalChange, providerResult: Record<string, any> | null) {
  const e = eventOf(providerResult);
  const eventId = c.op === "create" ? (typeof e?.id === "string" ? e.id : typeof providerResult?.eventId === "string" ? providerResult.eventId : null) : c.eventId;
  const check = await verify(db, acc, c, eventId);
  if (c.op !== "create" || check.verified) rememberAccount(db, acc.id);
  // Refresh Nikki's copy so Today, the planner and briefings see the change straight away.
  await syncGoogleCalendar(db, acc.id, c.tz).catch(() => undefined);
  if (c.op === "create") {
    keepOwnCopy(db, acc, c, eventId);
    fixTimeDone(db, c.date, c.summary);
  }
  const reminder = await meetingReminder(db, acc, c, eventId).catch(() => null);
  logActivity(db, "user", `calendar.${c.op}`, acc.id, { verified: check.verified }, acc.spaceId);
  return { eventId, verified: check.verified, link: check.link, ...(check.note ? { note: check.note } : {}), ...(reminder ? { reminder } : {}) };
}

/** An event Nikki already added (and didn't later move or cancel) with this name and time, from her own records. */
function addedBefore(db: DB, accountId: string, c: CalChange): { id: string } | null {
  const rows = db.prepare("SELECT params, result FROM actions WHERE kind IN ('google.calendar_change','google.calendar_invite') AND status = 'succeeded' ORDER BY created_at").all() as { params: string; result: string | null }[];
  const latest = new Map<string, Record<string, any> | null>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.params);
      const res = r.result ? JSON.parse(r.result) : {};
      const ev = p.op === "create" ? res.eventId : p.eventId;
      if (p.accountId === accountId && ev) latest.set(ev, p.op === "delete" ? null : p);
    } catch {
      /* skip */
    }
  }
  for (const [ev, p] of latest) if (p && p.date === c.date && p.start === c.start && String(p.summary).toLowerCase() === c.summary.toLowerCase()) return { id: ev };
  return null;
}

/**
 * A meeting Nikki added is on Nikki's own lists even if reading the calendar back failed (a blocked calendar, Google
 * slow): Nikki keeps her own copy until the next good read replaces it with Google's.
 */
function keepOwnCopy(db: DB, acc: GoogleAccount, c: CalChange, eventId: string | null) {
  if (c.allDay || !c.start || !c.end) return;
  const there = db.prepare("SELECT 1 FROM meetings WHERE deleted = 0 AND date = ? AND start = ? AND lower(title) = lower(?)").get(c.date, c.start, c.summary);
  if (there) return;
  const id = `gown:${createHash("sha256").update(`${acc.id}|${c.calendarId}|${eventId ?? c.summary}|${c.date}T${c.start}`).digest("hex").slice(0, 24)}`;
  const stamp = clockIso();
  db.prepare("INSERT OR REPLACE INTO meetings (id, date, title, start, end, created_at, deleted, source, feed_id) VALUES (?, ?, ?, ?, ?, ?, 0, 'calendar', ?)").run(id, c.date, c.summary, c.start, c.end, stamp, `google:${acc.id}:${c.calendarId}`);
  if (eventId)
    db.prepare("INSERT OR REPLACE INTO google_events (meeting_id, account_id, calendar_id, calendar_name, event_id, date, title, html_link, location, all_day, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?)").run(id, acc.id, c.calendarId, accountName(acc), eventId, c.date, c.summary, c.location ?? null, stamp);
  const today = localNow(c.tz).date;
  if (c.date === today || c.date === addDays(today, 1)) rebuildPlanMeetings(db, c.date, today);
}

/**
 * Once: meetings Nikki added before reminders came in (10 Dec) get their 30-minute reminder too, if still ahead and
 * not moved or cancelled since. Reads Nikki's own records only; nothing is asked of Google.
 */
export async function backfillMeetingReminders(db: DB, tz: string) {
  if (getSetting(db, "meeting_reminders_backfill_v1")) return;
  setSetting(db, "meeting_reminders_backfill_v1", "1");
  const rows = db.prepare("SELECT params, result FROM actions WHERE kind IN ('google.calendar_change','google.calendar_invite') AND status = 'succeeded' ORDER BY created_at").all() as { params: string; result: string | null }[];
  const latest = new Map<string, CalChange | null>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.params) as CalChange;
      const res = r.result ? JSON.parse(r.result) : {};
      const ev = p.op === "create" ? res.eventId : p.eventId;
      if (ev) latest.set(`${p.accountId}|${ev}`, p.op === "delete" ? null : p);
    } catch {
      /* skip */
    }
  }
  for (const [key, c] of latest) {
    if (!c || c.allDay || !c.start) continue;
    const [accId, ev] = key.split("|");
    if (getSetting(db, `meeting_reminder:${accId}:${ev}`)) continue;
    const acc = googleAccount(db, accId);
    if (!acc) continue;
    await meetingReminder(db, acc, { ...c, op: "create", tz }, ev).catch(() => null);
  }
}

const REMIND_BEFORE = 30;
/**
 * A meeting Nikki adds gets a Nikki reminder 30 minutes before it starts (shown under Reminders, in the meeting's area
 * when its name says one). Moving the meeting here moves the reminder; cancelling it cancels the reminder. Your own
 * reminders are never touched. Returns the reminder's time ("3:00 PM") when one was set.
 */
async function meetingReminder(db: DB, acc: GoogleAccount, c: CalChange, eventId: string | null): Promise<string | null> {
  const id = eventId ?? c.eventId;
  if (!id) return null;
  const key = `meeting_reminder:${acc.id}:${id}`;
  const existing = getSetting(db, key);
  const when = (date: string, start: string) => {
    const m = toMinutes(start) - REMIND_BEFORE;
    return m >= 0 ? { date, time: fromMinutes(m) } : { date: addDays(date, -1), time: fromMinutes(m + 24 * 60) };
  };
  const h12 = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
  };
  if (c.op === "delete") {
    if (existing) db.prepare("UPDATE reminders SET status = 'cancelled', done_at = ? WHERE id = ? AND source = 'nikki' AND status IN ('pending','due')").run(clockIso(), existing);
    return null;
  }
  if (c.allDay || !c.start) return null;
  const w = when(c.date, c.start);
  const at = localToUtc(w.date, w.time, c.tz);
  if (at.getTime() <= currentInstant().getTime()) return null; // too late for a heads-up
  const title = `${c.summary} at ${h12(c.start)}`;
  if (c.op === "update") {
    if (!existing) return null;
    const r = db.prepare("UPDATE reminders SET title = ?, remind_at = ?, status = 'pending', fired_at = NULL WHERE id = ? AND source = 'nikki' AND status IN ('pending','due')").run(title, at.toISOString(), existing);
    return r.changes ? h12(w.time) : null;
  }
  const { createReminder } = await import("../reminders.js");
  const r = createReminder(db, { title, when: w, source: "nikki" }, c.tz);
  setSetting(db, key, r.reminder.id);
  return h12(w.time);
}

async function execute(db: DB, p: CalChange) {
  const acc = googleAccount(db, p.accountId);
  if (!acc || acc.status !== "connected") throw new DefiniteFailure("This calendar's account isn't connected now, so nothing was changed.");
  if (!acc.services.includes("calendar_edit")) throw new DefiniteFailure(`Nikki isn't allowed to change ${accountName(acc)}'s calendar, so nothing was changed.`);
  // Never twice: if the same event is already there (a repeat, or an earlier try that did work), it isn't added again.
  if (p.op === "create") {
    // If Google won't show that time (something restricted there), Nikki's own record of adding it decides.
    const existing = await findInGoogle(db, acc, p).catch((e) => (isRestricted(e) ? addedBefore(db, acc.id, p) : null));
    if (existing) {
      keepOwnCopy(db, acc, p, existing.id ?? null); // asked again because Nikki's lists didn't show it: they do now
      return { eventId: existing.id ?? null, verified: true, already: true, link: null };
    }
  }
  const { tool, args } = toArgs(p);
  let r: Record<string, any>;
  try {
    r = await callWriteTool({ db, accountId: acc.id, product: "calendar", tool, args, token: (force) => accessToken(db, acc.id, force) });
  } catch (e) {
    if (e instanceof GoogleError && e.code === "approval_needed" && e.approval) throw new AwaitingProvider(e.message, e.approval as unknown as Record<string, unknown>);
    if (e instanceof GoogleError && e.code === "auth") {
      await markNeedsReconnect(db, acc.id, e.message);
      throw new DefiniteFailure(`${accountName(acc)} needs you to sign in again, so nothing was changed.`);
    }
    // Google refused outright (a clear error answer): nothing happened. A network failure stays uncertain.
    if (e instanceof GoogleError && ["forbidden", "server", "not_allowed", "quota", "limit"].includes(e.code)) throw new DefiniteFailure(e.message);
    throw e;
  }
  return finish(db, acc, p, r);
}

const common = {
  external: true,
  schema: ChangeSchema as unknown as z.ZodType<CalChange>,
  execute: (db: DB, p: CalChange) => execute(db, p),
  afterProviderApproval: async (db: DB, p: CalChange, result: Record<string, unknown> | null) => {
    const acc = googleAccount(db, p.accountId);
    if (!acc) throw new DefiniteFailure("The account is gone.");
    return finish(db, acc, p, result as Record<string, any> | null);
  },
  /** After a restart mid-way: look in Google. Found (or gone, for a cancel) = it happened; otherwise it didn't. */
  reconcile: async (db: DB, a: Action): Promise<"succeeded" | "failed" | "unknown"> => {
    const p = a.params as unknown as CalChange;
    const acc = googleAccount(db, p.accountId);
    if (!acc || acc.status !== "connected") return "unknown";
    if (p.op === "create") return (await findInGoogle(db, acc, p)) ? "succeeded" : "failed";
    const v = await verify(db, acc, p, p.eventId);
    return v.verified ? "succeeded" : "unknown";
  },
};

registerActionHandler<CalChange>({
  ...common,
  kind: "google.calendar_change",
  label: "Change your Google Calendar",
  noun: "Calendar",
  approveLabel: "Yes, do it",
  consequence: "Changes only this event in your Google Calendar. Nobody else is emailed.",
  details: (db, c) => changeDetails(db, c),
  level: "change",
});

registerActionHandler<CalChange>({
  ...common,
  kind: "google.calendar_invite",
  label: "Change your Google Calendar and invite guests",
  noun: "Calendar invitation",
  approveLabel: "Yes, send the invitation",
  consequence: "Changes this event in your Google Calendar, and Google emails the guests listed.",
  details: (db, c) => changeDetails(db, c),
  level: "consequential",
});

/** "Did you add it?": the latest calendar change about this subject, as a plain answer. */
export function calendarChangeStatus(db: DB, subject: string): string | null {
  const words = subject.toLowerCase().split(/\W+/).filter((w) => w.length > 2 && !["the", "did", "you", "add", "added", "calendar", "google", "my", "it", "that", "this", "event", "move", "moved"].includes(w));
  const rows = db.prepare("SELECT * FROM actions WHERE kind IN ('google.calendar_change', 'google.calendar_invite') ORDER BY created_at DESC LIMIT 20").all() as { id: string; title: string; status: string; result: string | null; error: string | null; params: string }[];
  const pick = rows.find((r) => !words.length || words.some((w) => r.title.toLowerCase().includes(w))) ?? (words.length ? null : rows[0]);
  if (!pick) return null;
  const res = pick.result ? (JSON.parse(pick.result) as Record<string, unknown>) : {};
  const what = pick.title.replace(/\.$/, "");
  const done = pastTense(what);
  switch (pick.status) {
    case "succeeded":
      return res.verified ? `Yes. ${done}, and I checked it in Google Calendar.` : `It went to Google, but I couldn't confirm it afterwards. ${done}? ${res.note ?? "Please check Google Calendar."}`;
    case "pending":
      return `Not yet. It's waiting for your yes. ${what}.`;
    case "waiting":
      return `Not yet. Google asked you a question first; answer it on the card and it's done. ${what}.`;
    case "rejected":
    case "cancelled":
      return `No. You said no, so nothing changed. ${what}.`;
    case "expired":
      return `No. It wasn't confirmed in time, so nothing changed. ${what}.`;
    case "failed":
      return `No, it didn't happen: ${pick.error ?? "Google refused"}. Nothing changed.`;
    case "uncertain":
      return `I'm not sure. It was interrupted and I couldn't confirm it. ${what}. Please check Google Calendar and tell me.`;
    default:
      return `It's in progress. ${what}.`;
  }
}

/** "Add “Dinner” to …" → "Added “Dinner” to …": the card's wording, told as done. */
export function pastTense(title: string): string {
  return title.replace(/^Add /, "Added ").replace(/^Change /, "Changed ").replace(/^Cancel /, "Cancelled ").replace(/\.$/, "");
}



/** Stops calendar changes for one account straight away (Google access stays until you remove it in Google). */
export function stopCalendarEdit(db: DB, accountId: string) {
  const acc = googleAccount(db, accountId);
  if (!acc) throw new UserFacingError("That account doesn't exist.", 404, "not_found");
  db.prepare("UPDATE connected_accounts SET services = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(acc.services.filter((x) => x !== "calendar_edit")), clockIso(), accountId);
  db.prepare("DELETE FROM settings WHERE key = 'calendar_default_account' AND value = ?").run(accountId);
  logActivity(db, "user", "account.calendar_edit_stopped", accountId, {}, acc.spaceId);
}
