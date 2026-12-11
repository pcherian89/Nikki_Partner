import { calendarChangeStatus, editableAccounts } from "./google/calendarWrite.js";
import { emailSendStatus } from "./google/emailSend.js";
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

/** Nikki's records say she added this meeting to Google Calendar (same name, day and start). */
function addedToGoogle(db: DB, m: { date: string; title: string; start: string }): boolean {
  const rows = db.prepare("SELECT params FROM actions WHERE kind IN ('google.calendar_change','google.calendar_invite') AND status = 'succeeded'").all() as { params: string }[];
  return rows.some((r) => {
    try {
      const p = JSON.parse(r.params);
      return p.op !== "delete" && p.date === m.date && p.start === m.start && String(p.summary).toLowerCase() === m.title.toLowerCase();
    } catch {
      return false;
    }
  });
}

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
      `SELECT m.id, m.date, m.title, m.start, m.end, m.source, IFNULL(g.account_id, CASE WHEN m.feed_id LIKE 'google:%' THEN m.feed_id END) AS gAccount
       FROM meetings m LEFT JOIN google_events g ON g.meeting_id = m.id
       WHERE m.deleted = 0 AND m.date >= ? AND m.date <= ? ORDER BY m.date, m.start`,
    )
    .all(addDays(today, -7), addDays(today, 60)) as { id: string; date: string; title: string; start: string; end: string; source: string | null; gAccount: string | null }[];
  for (const m of meetings) {
    if (!matches(m.title, words)) continue;
    const when = `${fmtDay(m.date)}, ${fmtTime(m.start)}`;
    // Nikki's own copy of a meeting she added to Google (kept while Google won't let her read that day) is in Google.
    if (m.gAccount || addedToGoogle(db, m)) out.push({ kind: "google_event", title: m.title, state: "in your Google Calendar", when });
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
    const state = r.status === "pending" ? "a reminder is set" : r.status === "fired" ? "a reminder, already shown" : r.status === "done" ? "a reminder, marked done" : `a reminder (${r.status})`;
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

  // Drafts say where they are: only in Nikki, or also in Gmail's Drafts (and whether that copy is up to date).
  const drafts = db
    .prepare(
      `SELECT d.subject, d.status, d.reply_to_sender, d.gmail_saved_at, a.email AS email
       FROM email_drafts d LEFT JOIN connected_accounts a ON a.id = d.account_id WHERE d.updated_at >= ? ORDER BY d.updated_at DESC LIMIT 50`,
    )
    .all(since) as { subject: string; status: string; reply_to_sender: string | null; gmail_saved_at: string | null; email: string | null }[];
  for (const d of drafts) {
    if (!matches(`${d.subject} ${d.reply_to_sender ?? ""}`, words)) continue;
    const where = d.email ? ` in ${d.email}` : "";
    const state =
      d.status === "done"
        ? "a draft you marked as sent"
        : d.gmail_saved_at
          ? `saved in Gmail Drafts${where}, not sent (you send it from Gmail)`
          : `a draft in Nikki only (Email → Drafts), not yet in Gmail and not sent. Tap Save to Gmail Drafts on it to put it in Gmail${where}`;
    out.push({ kind: "draft", title: d.subject || "(no subject)", state });
  }

  return out.slice(0, 8);
}

const describe = (i: StatusItem) => `${i.title}${i.when ? ` (${i.when})` : ""}: ${i.state}.`;

/** The reply to "did you add/save/set …?". */
export function statusAnswer(db: DB, subject: string, tz: string, aboutCalendar: boolean): { text: string; meta: Record<string, unknown> } {
  // Release 3: a Google Calendar change Nikki proposed or made is answered from its action record first.
  // An email Nikki was asked to send: from its send record (and Sent mail), never from the conversation.
  if (!aboutCalendar && /\b(send|sent|email|mail|reply|replied)\b/i.test(subject)) {
    const sent = emailSendStatus(db, subject);
    if (sent) return { text: sent, meta: { google: { kind: "status" }, status: { subject: subject.trim() || "that", items: [] } } };
  }
  if (aboutCalendar) {
    const done = calendarChangeStatus(db, subject);
    if (done) return { text: done, meta: { google: { kind: "status" }, status: { subject: subject.trim() || "that", items: [] } } };
  }
  const items = findStatus(db, subject, tz);
  const what = subject.trim() || "that";
  const canEdit = editableAccounts(db).length > 0;
  const calNote = canEdit ? "Want me to add it to Google Calendar? Tell me the day and time." : "I can't add events to Google Calendar until you allow calendar changes (Context → Accounts); I can save it in Nikki's calendar, or as a reminder.";
  const madeByNikki = items.filter((i) => i.kind !== "google_event" && i.kind !== "ical_event");
  let text: string;
  if (!items.length) {
    text = `No, I haven't added anything about "${what}". ${aboutCalendar ? calNote : "Tell me what you'd like and I'll do it."}`;
  } else {
    // Answer the question first: when it's about Gmail or a draft, the draft's state leads.
    const aboutDraft = /\b(gmail|draft|email|mail|reply)\b/i.test(subject);
    const ordered = aboutDraft ? [...items.filter((i) => i.kind === "draft"), ...items.filter((i) => i.kind !== "draft")] : items;
    const lines = ordered.map((i) => `• ${describe(i)}`).join("\n");
    const firstDraft = ordered.find((i) => i.kind === "draft");
    const head =
      aboutDraft && firstDraft
        ? firstDraft.state.startsWith("saved in Gmail")
          ? "Yes, it's saved in your Gmail Drafts. It hasn't been sent:"
          : firstDraft.state.includes("not yet in Gmail")
            ? "Not yet. The draft is only in Nikki, not in Gmail:"
            : "Here's where it stands:"
        : madeByNikki.some((i) => i.state.startsWith("saved") || i.state.includes("is set") || i.state === "done")
          ? "Here's what I found in your records:"
          : items.some((i) => i.kind === "google_event")
            ? "I didn't add it, but it's already in your calendar:"
            : madeByNikki.some((i) => i.kind === "suggestion" || i.kind === "action")
              ? "Not yet. Here's where it stands:"
              : "Here's what I found:";
    const tail = aboutCalendar && !items.some((i) => i.kind === "google_event") ? `\n\n${calNote}` : "";
    text = `${head}\n${lines}${tail}`;
  }
  const quickReplies = !items.length && aboutCalendar && !canEdit ? ["Save it in Nikki's calendar", "Set a reminder instead"] : [];
  return { text, meta: { google: { kind: "status" }, status: { subject: what, items }, ...(quickReplies.length ? { quickReplies } : {}) } };
}
