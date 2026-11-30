import type { DB } from "./db.js";
import { addDays, localNow } from "./time.js";

/**
 * "Did you add it?", answered from Nikki's own records, never from the conversation.
 *
 * The AI only says WHAT the user is asking about ("dinner invite from Nivedita"). This code then looks through what
 * really exists: Nikki commitments, Google Calendar and iCal events Nikki has read, tasks, reminders, plan
 * suggestions waiting for a Confirm, approval-based actions and email drafts. The answer states each item's real
 * state, and says plainly when something is only suggested, or when Nikki cannot do it at all (Google Calendar is
 * read-only).
 */

const STOP = new Set(
  "the a an to of in on at for my me our your you it this that these those is was be been did do does have has had add added put set saved save calendar calendars reminder reminders task tasks list plan schedule diary nikki please can could would will into from with about and or any yet already invite invitation event events".split(" "),
);

/** The words worth matching ("dinner invite from Nivedita" -> ["dinner", "nivedita"]). */
export function keywords(subject: string): string[] {
  return [...new Set(subject.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w)))].slice(0, 6);
}

const matches = (title: string, words: string[]) => {
  const t = title.toLowerCase();
  return words.length > 0 && words.some((w) => t.includes(w));
};

export interface StatusItem {
  kind: "nikki_commitment" | "google_event" | "ical_event" | "task" | "reminder" | "suggestion" | "action" | "draft";
  title: string;
  state: string;
  when?: string;
}

const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const fmtTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

/** Everything in Nikki's records that matches the subject, with its real state. */
export function findStatus(db: DB, subject: string, tz: string): StatusItem[] {
  const words = keywords(subject);
  if (!words.length) return [];
  const today = localNow(tz).date;
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const out: StatusItem[] = [];

  // Commitments in Nikki's calendar (made by Nikki) and events read from Google or iCal, in the next 60 days.
  const meetings = db
    .prepare(
      `SELECT m.id, m.date, m.title, m.start, m.end, m.source, g.account_id AS gAccount
       FROM meetings m LEFT JOIN google_events g ON g.meeting_id = m.id
       WHERE m.deleted = 0 AND m.date >= ? AND m.date <= ? ORDER BY m.date, m.start`,
    )
    .all(addDays(today, -7), addDays(today, 60)) as { id: string; date: string; title: string; start: string; end: string; source: string | null; gAccount: string | null }[];
  for (const m of meetings) {
    if (!matches(m.title, words)) continue;
    const when = `${fmtDay(m.date)}, ${fmtTime(m.start)}`;
    if (m.gAccount) out.push({ kind: "google_event", title: m.title, state: "in your Google Calendar", when });
    else if (m.source === "calendar") out.push({ kind: "ical_event", title: m.title, state: "in a calendar Nikki reads", when });
    else out.push({ kind: "nikki_commitment", title: m.title, state: "saved in Nikki's calendar (not Google Calendar)", when });
  }

  const tasks = db.prepare("SELECT title, status, created_at FROM tasks WHERE deleted = 0 AND (created_at >= ? OR status != 'done') ORDER BY created_at DESC LIMIT 400").all(since) as { title: string; status: string }[];
  for (const t of tasks) if (matches(t.title, words)) out.push({ kind: "task", title: t.title, state: t.status === "done" ? "a task, marked done" : "saved as a task" });

  const rems = db.prepare("SELECT title, status, remind_at FROM reminders WHERE created_at >= ? OR status = 'pending' ORDER BY remind_at DESC LIMIT 200").all(since) as { title: string; status: string; remind_at: string }[];
  for (const r of rems) {
    if (!matches(r.title, words)) continue;
    const at = new Date(r.remind_at);
    const when = Number.isNaN(at.getTime()) ? undefined : new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(at);
    const state = r.status === "pending" ? "a reminder is set" : r.status === "fired" ? "a reminder, already shown" : `a reminder (${r.status})`;
    out.push({ kind: "reminder", title: r.title, state, when });
  }

  // Suggestions still waiting for Confirm, or declined: never described as done.
  const props = db.prepare("SELECT status, data FROM proposals WHERE created_at >= ? AND status IN ('pending', 'discarded') ORDER BY created_at DESC LIMIT 30").all(since) as { status: string; data: string }[];
  for (const p of props) {
    const titles: string[] = [];
    try {
      const d = JSON.parse(p.data) as { plan?: { blocks?: { title?: string }[] } | null; taskChanges?: { title?: string | null }[]; projectPlan?: { title?: string } | null };
      for (const b of d.plan?.blocks ?? []) if (b.title) titles.push(b.title);
      for (const c of d.taskChanges ?? []) if (c.title) titles.push(c.title);
      if (d.projectPlan?.title) titles.push(d.projectPlan.title);
    } catch {
      /* an unreadable proposal is skipped */
    }
    const hit = titles.find((t) => matches(t, words));
    if (hit) out.push({ kind: "suggestion", title: hit, state: p.status === "pending" ? "suggested, waiting for you to confirm, so not saved yet" : "suggested, but you didn't confirm it" });
  }

  const actions = db.prepare("SELECT title, status FROM actions WHERE created_at >= ? ORDER BY created_at DESC LIMIT 100").all(since) as { title: string; status: string }[];
  const ACTION_STATE: Record<string, string> = {
    pending: "waiting for your approval",
    approved: "approved, not done yet",
    scheduled: "approved and scheduled",
    executing: "being done now",
    succeeded: "done",
    failed: "tried, but it failed",
    uncertain: "tried, but Nikki couldn't confirm it happened",
    rejected: "you declined it",
    expired: "the approval expired, so it wasn't done",
    cancelled: "cancelled",
  };
  for (const a of actions) if (matches(a.title, words)) out.push({ kind: "action", title: a.title, state: ACTION_STATE[a.status] ?? a.status });

  const drafts = db.prepare("SELECT subject, status, reply_to_sender FROM email_drafts WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 50").all(since) as { subject: string; status: string; reply_to_sender: string | null }[];
  for (const d of drafts) if (matches(`${d.subject} ${d.reply_to_sender ?? ""}`, words)) out.push({ kind: "draft", title: d.subject || "(no subject)", state: d.status === "done" ? "a draft you marked as sent" : "a draft in Email → Drafts, not sent" });

  return out.slice(0, 8);
}

const describe = (i: StatusItem) => `${i.title}${i.when ? ` (${i.when})` : ""}: ${i.state}.`;

/** The reply to "did you add/save/set …?". */
export function statusAnswer(db: DB, subject: string, tz: string, aboutCalendar: boolean): { text: string; meta: Record<string, unknown> } {
  const items = findStatus(db, subject, tz);
  const what = subject.trim() || "that";
  const calNote = "I can't add events to Google Calendar yet; I can save it in Nikki's calendar, or as a reminder.";
  const madeByNikki = items.filter((i) => i.kind !== "google_event" && i.kind !== "ical_event");
  let text: string;
  if (!items.length) {
    text = `No, I haven't added anything about "${what}". ${aboutCalendar ? calNote : "Tell me what you'd like and I'll do it."}`;
  } else {
    const lines = items.map((i) => `• ${describe(i)}`).join("\n");
    const head = madeByNikki.some((i) => i.state.startsWith("saved") || i.state.includes("is set") || i.state === "done")
      ? "Here's what I found in your records:"
      : items.some((i) => i.kind === "google_event")
        ? "I didn't add it, but it's already in your calendar:"
        : "Here's what I found. Nothing has been saved by me yet:";
    const tail = aboutCalendar && !items.some((i) => i.kind === "google_event") ? `\n\n${calNote}` : "";
    text = `${head}\n${lines}${tail}`;
  }
  const quickReplies = !items.length && aboutCalendar ? ["Save it in Nikki's calendar", "Set a reminder instead"] : [];
  return { text, meta: { google: { kind: "status" }, status: { subject: what, items }, ...(quickReplies.length ? { quickReplies } : {}) } };
}
