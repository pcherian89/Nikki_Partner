import { addMessage, clockIso, createTask, getProfile, getSetting, getTask, newId, recentMessages, setSetting, updateTask, type DB } from "./db.js";
import { createReminder, reanchorForTask } from "./reminders.js";
import { UserFacingError } from "./errors.js";
import { addDays, currentInstant, localNow, weekdayOf } from "./time.js";
import { logActivity } from "./system/activity.js";
import { controls } from "./system/controls.js";
import { BACKGROUND_AGENT, BudgetError, releaseReservation, reserve, runAsBackground } from "./system/budget.js";
import { getPrefs, notify, notifyTz, savePrefs } from "./system/notifications.js";
import { registerJobHandler, upsertJob } from "./system/jobs.js";
import { dayBriefingAnswer, meetingPrepAnswer } from "./briefing.js";
import { addCommitment, commitmentLine, findSameCommitment, listCommitments, setCommitmentStatus, type Commitment, type Direction } from "./commitments.js";
import { accountName, listGoogleAccounts, usableAccounts } from "./google/accounts.js";
import { eventsBetween } from "./google/calendarSync.js";
import { searchEmail } from "./google/gmail.js";
import { ask } from "./google/understand.js";
import { shownEmails } from "./google/chat.js";
import { REVIEW_ESTIMATE_USD, reviewInbox, reviewSummary, type Finding } from "./inbox.js";
import { renameOldFixTimeTasks } from "./fixTime.js";
import { AREAS, areaInWords, isArea, setItemArea } from "./areas.js";
import { backfillChatTaskAreas } from "./areas.js";

/**
 * What Nikki is handling for you (Release 2). One assistant, a few kinds of ongoing work, each set up in
 * conversation and started only after you confirm:
 * - "briefing": a briefing on the days and at the time you choose (on-demand briefings always work too);
 * - "follow_up": tell you when someone replies, or remind you if you haven't replied by a date;
 * - "meeting_prep": prepare you shortly before meetings that have other guests.
 * Plus commitments both ways (commitments.ts) and notification rules ("no routine notifications on Sundays").
 *
 * Safety: nothing runs while "Stop all" is on; nothing is ever sent, changed or deleted in Gmail or Calendar (all
 * look-ups are read-only); background AI goes through the same budget reservation as agents, so it stops at the
 * $0.25 daily background limit and the monthly budget. Checks for replies are plain Gmail searches (no AI, no cost).
 */

export type Kind = "briefing" | "follow_up" | "meeting_prep" | "inbox_review";
/**
 * "inbox_review" (final release): read what's new in Gmail at set times and organise it (inbox.ts). Off until you say
 * yes. "notify": "important" sends one notification per review only when something important came in; "none" never
 * notifies (it waits for Home and your briefing). "focus": "important" (for a while, e.g. a weekend) organises only
 * what the AI marks important.
 */
export interface InboxReviewConfig {
  times: string[];
  days: number[];
  notify: "important" | "none";
  focus?: "all" | "important";
  focusUntil?: string | null;
}
export interface BriefingConfig {
  time: string;
  days: number[];
}
export interface FollowUpConfig {
  mode: "their_reply" | "my_reply";
  person: string;
  email?: string | null;
  accountId?: string | null;
  threadId?: string | null;
  subject?: string | null;
  by?: string | null;
  since: string;
}
export interface PrepConfig {
  minutesBefore: number;
}
export interface Responsibility {
  id: string;
  kind: Kind;
  title: string;
  config: BriefingConfig | FollowUpConfig | PrepConfig | InboxReviewConfig;
  status: "active" | "paused" | "done";
  until: string | null;
  createdAt: string;
  lastRunAt: string | null;
  lastResult: string | null;
  runs: number;
  doneAt: string | null;
}

type Row = { id: string; kind: Kind; title: string; config: string; status: Responsibility["status"]; until: string | null; created_at: string; last_run_at: string | null; last_result: string | null; runs: number; done_at: string | null };
const toR = (r: Row): Responsibility => ({ id: r.id, kind: r.kind, title: r.title, config: JSON.parse(r.config), status: r.status, until: r.until, createdAt: r.created_at, lastRunAt: r.last_run_at, lastResult: r.last_result, runs: r.runs, doneAt: r.done_at });

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** Rough AI cost of one background briefing or meeting prep (Opus, cached instructions), held before the call. */
export const BACKGROUND_ESTIMATE_USD = 0.08;

export const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
};
export function daysText(days: number[]): string {
  const d = [...new Set(days)].sort();
  if (d.length === 7) return "every day";
  if (d.join() === "1,2,3,4,5") return "every weekday";
  if (d.join() === "0,6") return "at weekends";
  return `every ${d.map((x) => DAY_NAMES[x]).join(", ").replace(/, ([^,]*)$/, " and $1")}`;
}
export const timesText = (times: string[]) => [...times].sort().map(h12).join(", ").replace(/, ([^,]*)$/, " and $1");
const dayLabel = (d: string, today: string) => (d === today ? "today" : d === addDays(today, 1) ? "tomorrow" : `${weekdayOf(d)} ${Number(d.slice(8))}`);

// ---------- storage ----------

export function listResponsibilities(db: DB, o: { includeDone?: boolean } = {}): Responsibility[] {
  const rows = db.prepare(`SELECT * FROM responsibilities ${o.includeDone ? "" : "WHERE status != 'done'"} ORDER BY status = 'paused', created_at`).all() as Row[];
  return rows.map(toR);
}
export const getResponsibility = (db: DB, id: string) => {
  const r = db.prepare("SELECT * FROM responsibilities WHERE id = ?").get(id) as Row | undefined;
  return r ? toR(r) : null;
};

export function addResponsibility(db: DB, r: { kind: Kind; title: string; config: Responsibility["config"]; until?: string | null }): Responsibility {
  validateConfig(r.kind, r.config);
  if (r.kind !== "follow_up") {
    // One scheduled briefing per time, one meeting-prep setting, one inbox review: a second one replaces the first.
    const same = listResponsibilities(db).filter((x) => x.kind === r.kind && (r.kind === "meeting_prep" || r.kind === "inbox_review" || (x.config as BriefingConfig).time === (r.config as BriefingConfig).time));
    for (const x of same) db.prepare("UPDATE responsibilities SET status = 'done', done_at = ?, last_result = 'Replaced by a newer setting', updated_at = ? WHERE id = ?").run(clockIso(), clockIso(), x.id);
  }
  const id = newId("rsp");
  const now = clockIso();
  db.prepare("INSERT INTO responsibilities (id, kind, title, config, status, until, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)").run(id, r.kind, r.title.slice(0, 160), JSON.stringify(r.config), r.until && ISO.test(r.until) ? r.until : null, now, now);
  logActivity(db, "user", "responsibility.started", id, { kind: r.kind });
  return getResponsibility(db, id)!;
}

function validateConfig(kind: Kind, c: Responsibility["config"]) {
  if (kind === "briefing") {
    const b = c as BriefingConfig;
    if (!HM.test(b.time) || !Array.isArray(b.days) || !b.days.length || b.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new UserFacingError("A scheduled briefing needs a time and at least one day.", 400, "handling_invalid");
  } else if (kind === "follow_up") {
    const f = c as FollowUpConfig;
    if (!f.person?.trim() && !f.email) throw new UserFacingError("Say whose reply to watch for.", 400, "handling_invalid");
    if (f.mode === "my_reply" && !(f.by && ISO.test(f.by))) throw new UserFacingError("Say by when you want to have replied.", 400, "handling_invalid");
  } else if (kind === "inbox_review") {
    const v = c as InboxReviewConfig;
    if (!Array.isArray(v.times) || !v.times.length || v.times.length > 6 || v.times.some((t) => !HM.test(t)) || !Array.isArray(v.days) || !v.days.length || v.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new UserFacingError("An inbox review needs one to six times and at least one day.", 400, "handling_invalid");
    if (!["important", "none"].includes(v.notify)) throw new UserFacingError("Say whether to notify you about important emails.", 400, "handling_invalid");
  } else if (kind === "meeting_prep") {
    const p = c as PrepConfig;
    if (!(p.minutesBefore >= 10 && p.minutesBefore <= 240)) throw new UserFacingError("Meeting prep can run between 10 minutes and 4 hours before.", 400, "handling_invalid");
  }
}

export function changeResponsibility(db: DB, id: string, action: "pause" | "resume" | "remove"): Responsibility {
  const r = getResponsibility(db, id);
  if (!r) throw new UserFacingError("That no longer exists.", 404, "handling_missing");
  const status = action === "pause" ? "paused" : action === "resume" ? "active" : "done";
  db.prepare("UPDATE responsibilities SET status = ?, done_at = ?, last_result = COALESCE(?, last_result), updated_at = ? WHERE id = ?").run(status, status === "done" ? clockIso() : null, action === "remove" ? "Stopped by you" : null, clockIso(), id);
  logActivity(db, "user", `responsibility.${action === "remove" ? "stopped" : action === "pause" ? "paused" : "resumed"}`, id, {});
  return getResponsibility(db, id)!;
}

function finish(db: DB, id: string, result: string) {
  db.prepare("UPDATE responsibilities SET status = 'done', done_at = ?, last_result = ?, updated_at = ? WHERE id = ?").run(clockIso(), result.slice(0, 200), clockIso(), id);
}
function ran(db: DB, id: string, result: string) {
  db.prepare("UPDATE responsibilities SET last_run_at = ?, last_result = ?, runs = runs + 1, updated_at = ? WHERE id = ?").run(clockIso(), result.slice(0, 200), clockIso(), id);
}

/** A plain description: "A briefing every weekday at 8 AM" / "Tell you when Asha replies". */
export function describe(kind: Kind, c: Responsibility["config"], until: string | null, today: string): string {
  let s: string;
  if (kind === "briefing") s = `A briefing ${daysText((c as BriefingConfig).days)} at ${h12((c as BriefingConfig).time)}, sent to your phone`;
  else if (kind === "inbox_review") {
    const v = c as InboxReviewConfig;
    s = `Review new email ${daysText(v.days)} at ${timesText(v.times)}${v.notify === "important" ? ", and notify you only when something important comes in" : ", without notifications (results wait on Home)"}${v.focus === "important" ? `, organising only important emails${v.focusUntil ? ` until ${dayLabel(v.focusUntil, today)}` : ""}` : ""}`;
  }
  else if (kind === "meeting_prep") s = `Prepare you ${(c as PrepConfig).minutesBefore} minutes before meetings that have other guests`;
  else {
    const f = c as FollowUpConfig;
    s =
      f.mode === "their_reply"
        ? `Tell you when ${f.person || f.email} replies${f.subject ? ` about “${f.subject}”` : ""}${f.by ? `, and if there's no reply by ${dayLabel(f.by, today)}` : ""}`
        : `Remind you on ${dayLabel(f.by!, today)} if you haven't replied to ${f.person || f.email}${f.subject ? ` about “${f.subject}”` : ""}`;
  }
  return until ? `${s}, until ${dayLabel(until, today)}` : s;
}

// ---------- understanding a request in chat ----------

/** Messages that set up, change or ask about ongoing work. Checked before anything else in chat. */
export const HANDLING =
  /\b(?:every|each)\s+(?:day|morning|evening|weekday|week ?day|working day|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri)\b|\bon weekdays\b|\b(?:daily|weekday|scheduled)\s+briefings?\b|\b(?:tell|let) me know (?:when|if|once)\b|\btell me when\b|\bnotify me (?:when|if|once|immediately|right away|straight away|about)\b|\balert me (?:when|if)\b|\bremind me if\b|\bif i (?:haven'?t|have not|don'?t) (?:replied|responded|answered)\b|\bowes? me\b|\bi (?:promised|owe|committed)\b|\b(?:promised|agreed|said (?:he|she|they)(?:'d| would| will))\s+(?:to\s+)?(?:send|share|get|give|deliver|forward|email|return|pay)\s+(?:me|us)\b|\bpromised me\b|\b(?:i['’]?m|i am|we['’]?re|still) waiting (?:for|on)\b|\b(?:no|don'?t send(?: me)?|stop|pause|mute)\s+(?:any\s+)?(?:routine\s+)?(?:notifications|alerts|pings)\b|\bleave me alone on\b|\b(?:pause|resume|restart|stop|cancel|remove|turn off|switch off|delete)\s+(?:the |my |that |watching )?[\w\s'.:-]{0,30}?(?:briefing|watch|follow.?up|prep|commitment|rule)s?\b|\b(?:change|move|make|switch|shift|reschedule|update|push|bring)\s+(?:the |my |that |this )?[\w\s'.:-]{0,30}?briefings?\b|\bstop watching\b|\bwhat (?:are|is) (?:you|nikki) (?:handling|watching|tracking|keeping an eye on|doing for me)\b|\b(?:before|ahead of) (?:each|every|my) meetings?\b|\b(?:review|check|go through|look (?:at|through)|read)\s+(?:my\s+|the\s+)?(?:e-?mails?|inbox|gmail|mail)\s+(?:at|every|each|twice|three times|daily|on weekdays|in the)\b|\breview (?:at|every)\b|\b(?:e-?mail|inbox|mail) reviews?\b|\b(?:stop|pause|cancel|remove|drop|skip|turn off)\s+(?:the\s+|my\s+)?(?:morning|midday|lunchtime|afternoon|evening|\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s+(?:e-?mail\s+|inbox\s+)?(?:review|check)\b|\bonly (?:important|urgent)(?: work)? (?:e-?mails?|correspondence|mail)\b/i;
const LIST = /\bwhat (?:are|is) (?:you|nikki) (?:handling|watching|tracking|keeping an eye on|doing for me)\b|\b(?:show|list) (?:me )?(?:what you'?re handling|my (?:responsibilities|commitments|follow.?ups))\b/i;

export type Proposal =
  | { type: "responsibility"; kind: Kind; config: Responsibility["config"]; until: string | null; text: string; replaces?: string }
  | { type: "commitment"; direction: Direction; what: string; who: string; due: string | null; text: string; remind?: { date: string; time: string } | null; area?: string | null }
  | { type: "rule"; rule: "quiet_day" | "important_now"; day?: number; until: string | null; text: string };

export type HandlingReply =
  | { kind: "propose"; proposal: Proposal; question: string }
  | { kind: "done"; text: string }
  | { kind: "none" };

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["intent", "time", "days", "person", "what", "due", "until", "minutesBefore", "target", "useLastEmail", "times", "notify", "remind"],
  properties: {
    intent: { type: "string", enum: ["inbox_review_schedule", "inbox_review_change", "inbox_focus", "briefing_schedule", "watch_reply", "reply_reminder", "meeting_prep", "commitment_mine", "commitment_theirs", "quiet_day", "important_now", "briefing_change", "pause", "resume", "remove", "list", "other"] },
    time: { type: "string" },
    days: { type: "array", items: { type: "integer" } },
    person: { type: "string" },
    what: { type: "string" },
    due: { type: "string" },
    until: { type: "string" },
    minutesBefore: { type: "integer" },
    target: { type: "string" },
    useLastEmail: { type: "boolean" },
    times: { type: "array", items: { type: "string" } },
    remind: { type: "string" },
    notify: { type: "string", enum: ["important", "none", ""] },
  },
};

/** What one review costs and does, said before you turn it on or change it. */
export const REVIEW_TERMS = "Each review reads only new email (read-only), sets aside noise without AI, and costs about $0.02–0.05 of AI, within your $0.25 daily limit for background work (three a day is roughly $2–4 a month). From what it reads, Nikki adds suggested tasks, your promises, what others owe you and changed dates, each labelled as from email, linked to it, and easy to undo. Nothing is sent, nothing in Gmail is changed, and your calendar isn't touched.";

/** Works out what the user wants set up or changed. The AI reads the words; code checks every value. */
export async function understandHandling(db: DB, text: string, tz: string): Promise<HandlingReply> {
  const now = localNow(tz);
  if (LIST.test(text)) return { kind: "done", text: handlingSummary(db, now.date) };
  const items = listResponsibilities(db);
  const commits = listCommitments(db);
  const shown = shownEmails(db).slice(0, 3);
  const name = getProfile(db).name || "the user";
  const system = `You set up ongoing help for ${name}. Today is ${weekdayOf(now.date)} ${now.date}, ${now.time}. Return one item:
"intent":
- "briefing_schedule": a briefing at a time on certain days ("brief me every weekday at 8"). "time" HH:MM 24h; "days" 0=Sunday..6=Saturday (weekdays = [1,2,3,4,5], every day = [0..6]).
- "briefing_change": change a scheduled briefing already set up ("change my briefing to 7:30", "make the briefing weekdays only", "move my morning briefing to 9"). "time" = the new time or "" if unchanged; "days" = the new days or [] if unchanged; "target" = the words naming which briefing.
- "watch_reply": tell ${name} when someone replies ("tell me when Asha replies"). "person" = their name or email; "due" = YYYY-MM-DD if they also want to know if there's no reply by then, else "".
- "reply_reminder": remind ${name} if ${name} hasn't replied to an email by a date ("remind me if I haven't replied to this by Friday"). "due" = YYYY-MM-DD; "person" = whose email; "useLastEmail" = true if it refers to "this"/"that email".
- "meeting_prep": prepare ${name} before meetings ("prepare me 30 minutes before each meeting"). "minutesBefore" (default 30).
- "commitment_mine": ${name} owes someone something ("I promised Asha the headcount by Thursday"). "person" = who, "what" = the thing (short, no name, no date), "due" YYYY-MM-DD or "".
- "commitment_theirs": someone owes ${name} something ("Ravi owes me the deck by Friday", "Ravi promised to send me the revised budget", "I'm waiting for the revised budget": person may be "" when no one is named). Same fields.
With a commitment, if ${name} also asks to be reminded at a time ("remind me Thursday at 4"), "remind" = "YYYY-MM-DD HH:MM" (24h; 09:00 if no time), else "".
- "quiet_day": no routine notifications on a day ("no routine notifications on Sundays"). "days" = that day.
- "important_now": important things should notify straight away, even in quiet hours.
- "pause" / "resume" / "remove": change something already set up; "target" = the words naming it.
- "list": asks what Nikki is handling.
- "inbox_review_schedule": review new email at set times ("review my emails at 7, 1 and 6", "check my inbox three times a day"). "times" = HH:MM 24h list (three times a day with no times given = ["07:00","13:00","18:00"]); "days" (default every day); "notify" = "none" if they don't want notifications, else "important".
- "inbox_review_change": change the email review already set up ("review at 8, 1, 7", "weekdays only", "stop the evening review", "don't notify me about reviews"). "times" = the FULL new list of times after the change (e.g. stopping the evening one of 07:00, 13:00, 18:00 gives ["07:00","13:00"]), or [] if unchanged; "days" = new days or [] if unchanged; "notify" = new setting or "".
- "inbox_focus": for a while, only important (work) email should be organised ("only important work correspondence this weekend"). "until" = the last day.
- "other": anything else (a one-off reminder like "remind me tomorrow at 9" is "other"; "check my emails now" is "other").
"until" = YYYY-MM-DD if it's temporary ("this week", "until Friday"), else "". Resolve relative dates from today. Unused fields: "" or 0 or [] or false.`;
  const user = `Already set up:\n${items.map((r) => `- ${r.title}${r.status === "paused" ? " (paused)" : ""}`).join("\n") || "- nothing"}\nOpen commitments:\n${commits.map((c) => `- ${commitmentLine(c, now.date)}`).join("\n") || "- none"}\n\nMessage: ${text.slice(0, 400)}`;
  let o: Record<string, unknown>;
  try {
    o = await ask(db, "handling", system, user, SCHEMA);
  } catch (e) {
    return { kind: "done", text: `I couldn't set that up just now: ${e instanceof UserFacingError ? e.message : "the AI didn't answer"}. You can try again, or ask me for a reminder instead.` };
  }
  const str = (v: unknown, n = 120) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const date = (v: unknown) => (typeof v === "string" && ISO.test(v) && v >= now.date ? v : null);
  const until = date(o.until);
  const days = Array.isArray(o.days) ? [...new Set(o.days.filter((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6) as number[])] : [];
  const person = str(o.person, 80);
  const intent = String(o.intent);

  const times = Array.isArray(o.times) ? [...new Set((o.times as unknown[]).map((t) => str(t, 5).replace(/^(\d):/, "0$1:")).filter((t) => HM.test(t)))].sort().slice(0, 6) : [];
  const notifyWord = o.notify === "none" ? "none" : o.notify === "important" ? "important" : null;
  const review = items.find((r) => r.kind === "inbox_review");
  if (intent === "inbox_review_schedule" || (intent === "inbox_review_change" && !review)) {
    const config: InboxReviewConfig = { times: times.length ? times : ["07:00", "13:00", "18:00"], days: days.length ? days : [0, 1, 2, 3, 4, 5, 6], notify: notifyWord ?? "important", focus: "all" };
    const text2 = describe("inbox_review", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "inbox_review", config, until, text: text2, replaces: review?.id }, question: `${review ? "Replace your current review with this: " : "Turn on inbox reviews? "}${text2}. ${REVIEW_TERMS}` };
  }
  if (intent === "inbox_focus" && !review) return { kind: "done", text: "Email reviews aren't on yet, so there's nothing to narrow. Say “review my emails at 7, 1 and 6” to turn them on first." };
  if (intent === "inbox_review_change" || intent === "inbox_focus") {
    const old = review!.config as InboxReviewConfig;
    if (intent === "inbox_review_change" && !times.length && !days.length && !notifyWord) return { kind: "done", text: `Your email review is set like this: ${review!.title.charAt(0).toLowerCase() + review!.title.slice(1)}. What would you like to change: the times, the days or notifications?` };
    const config: InboxReviewConfig =
      intent === "inbox_focus"
        ? { ...old, focus: "important", focusUntil: until ?? addDays(now.date, 2) }
        : { ...old, times: times.length ? times : old.times, days: days.length ? days : old.days, notify: notifyWord ?? old.notify };
    const text2 = describe("inbox_review", config, null, now.date);
    // "Only work email" can't be applied reliably: say so, and ask before using the nearest thing Nikki can do.
    if (intent === "inbox_focus" && /\b(work|office|business|professional|personal|family|private|client)\b/i.test(text)) {
      return {
        kind: "propose",
        proposal: { type: "responsibility", kind: "inbox_review", config, until: review!.until, text: text2, replaces: review!.id },
        question: `I can't reliably tell work email from personal email: both accounts mix them, and nothing in an email says which it is. What I can do${config.focusUntil ? ` until ${dayLabel(config.focusUntil, now.date)}` : ""} is add only what looks important (people waiting on you, senders you marked important, topics you watch, real deadlines). Everything else is still read and listed under “what you filtered out”, and nothing changes in Gmail. Do that instead?`,
      };
    }
    // A change to a review you already turned on: no new permission or cost, so it applies straight away.
    applyProposal(db, { type: "responsibility", kind: "inbox_review", config, until: review!.until, text: text2, replaces: review!.id });
    return { kind: "done", text: `Done. ${text2}.${intent === "inbox_focus" ? " Other email is still read and listed under “what you filtered out”, but I won't add anything from it." : ""}` };
  }
  if (intent === "briefing_schedule") {
    const time = str(o.time, 5);
    if (!HM.test(time)) return { kind: "done", text: "What time would you like the briefing? For example “every weekday at 8 AM”." };
    const config: BriefingConfig = { time, days: days.length ? days : [1, 2, 3, 4, 5] };
    const text2 = describe("briefing", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "briefing", config, until, text: text2 }, question: `${text2}? Each one checks your calendars, tasks, commitments and Gmail (read-only) and costs about $0.04–0.06 of AI, within your $0.25 daily limit for background work. You can still ask for a briefing any time.` };
  }
  if (intent === "briefing_change") {
    const briefs = items.filter((r) => r.kind === "briefing");
    const t = str(o.target, 60).toLowerCase();
    const pick = briefs.length === 1 ? briefs[0] : briefs.find((r) => t && (r.title.toLowerCase().includes(t) || t.includes(h12((r.config as BriefingConfig).time).toLowerCase())));
    if (!briefs.length) return { kind: "done", text: "You don't have a scheduled briefing yet. Say, for example, “brief me every weekday at 8” and I'll set one up." };
    if (!pick) return { kind: "done", text: `Which one do you mean? You have ${briefs.map((r) => r.title.charAt(0).toLowerCase() + r.title.slice(1)).join(" and ")}.` };
    const old = pick.config as BriefingConfig;
    const time = HM.test(str(o.time, 5)) ? str(o.time, 5) : old.time;
    const config: BriefingConfig = { time, days: days.length ? days : old.days };
    if (time === old.time && config.days.join() === old.days.join()) return { kind: "done", text: `That's how it's already set: ${pick.title.charAt(0).toLowerCase() + pick.title.slice(1)}. What would you like to change, the time or the days?` };
    const text2 = describe("briefing", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "briefing", config, until, text: text2, replaces: pick.id }, question: `Change it to: ${text2.charAt(0).toLowerCase() + text2.slice(1)}${pick.status === "paused" ? " (it's paused now; this turns it back on)" : ""}?` };
  }
  if (intent === "watch_reply") {
    if (!person) return { kind: "done", text: "Whose reply should I watch for?" };
    const config: FollowUpConfig = { mode: "their_reply", person, by: date(o.due), since: clockIso() };
    const text2 = describe("follow_up", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "follow_up", config, until, text: text2 }, question: `${text2}? I'll check your Gmail every 30 minutes (read-only, no AI, no cost) and tell you once.` };
  }
  if (intent === "reply_reminder") {
    const by = date(o.due);
    if (!by) return { kind: "done", text: "By when do you want to have replied? For example “by Friday”." };
    const last = o.useLastEmail || !person ? shown[0] : shown.find((e) => (e.sender ?? "").toLowerCase().includes(person.toLowerCase())) ?? null;
    if (!last && !person) return { kind: "done", text: "Which email do you mean? Open it or ask me about it first, then say “remind me if I haven't replied by Friday”." };
    const config: FollowUpConfig = { mode: "my_reply", person: last ? (last.sender ?? "").replace(/<[^>]*>/, "").trim() || person : person, email: last?.senderEmail ?? null, accountId: last?.accountId ?? null, threadId: last?.threadId ?? null, subject: last?.subject ?? null, by, since: clockIso() };
    const text2 = describe("follow_up", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "follow_up", config, until, text: text2 }, question: `${text2}? On that morning I'll check your sent mail (read-only, no cost) and remind you only if you haven't replied.` };
  }
  if (intent === "meeting_prep") {
    const minutes = Math.min(240, Math.max(10, Number(o.minutesBefore) || 30));
    const config: PrepConfig = { minutesBefore: minutes };
    const text2 = describe("meeting_prep", config, until, now.date);
    return { kind: "propose", proposal: { type: "responsibility", kind: "meeting_prep", config, until, text: text2 }, question: `${text2}? Each prep reads the guest list and related email (read-only) and costs about $0.03–0.05 of AI, within your $0.25 daily limit. Meetings with no other guests are skipped.` };
  }
  if (intent === "commitment_mine" || intent === "commitment_theirs") {
    const what = str(o.what, 200);
    if (!what) return { kind: "done", text: "What is the commitment? For example “I promised to send the proposal by Friday”." };
    const direction: Direction = intent === "commitment_mine" ? "mine" : "theirs";
    const due = date(o.due);
    const existing = findSameCommitment(db, direction, what, person);
    if (existing && (!due || due === existing.due)) return { kind: "done", text: `I'm already tracking that: ${commitmentLine(existing, now.date)}.` };
    const line = commitmentLine({ direction, what, who: person, due } as Commitment, now.date);
    // The area your words name ("… for Sutherland") is kept with it; never a guess.
    const area = areaInWords(what) ?? areaInWords(text);
    const rm = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)$/.exec(str(o.remind, 16));
    const remind = rm && rm[1] >= now.date && (rm[1] > now.date || `${rm[2]}:${rm[3]}` > now.time) ? { date: rm[1], time: `${rm[2]}:${rm[3]}` } : null;
    const remindText = remind ? `remind you ${dayLabel(remind.date, now.date)} at ${h12(remind.time)}` : "";
    if (existing) return { kind: "propose", proposal: { type: "commitment", direction, what, who: person, due, text: line, remind, area }, question: `I'm already tracking this, due ${existing.due ? dayLabel(existing.due, now.date) : "with no date"}. Change it to ${dayLabel(due!, now.date)}${remind ? ` and ${remindText}` : ""}?` };
    // Your promise is one responsibility: a task (on Today and in Everything) with the promise and any reminder attached.
    const how =
      direction === "mine"
        ? ` I'll keep it as one task${due ? ` due ${dayLabel(due, now.date)}` : ""}, with your promise${remind ? ` and a reminder ${dayLabel(remind.date, now.date)} at ${h12(remind.time)}` : ""} attached. Finishing the task closes the promise${remind ? " and the reminder" : ""}; changing its date moves them too.`
        : ` I'll keep it under “Owed to you”${due ? ` and tell you once if it's still open after ${dayLabel(due, now.date)}` : ""}${remind ? `, and ${remindText}` : ""}.`;
    const noDate = due ? "" : direction === "mine" ? " You didn't say by when: it goes on your tasks with no date, and Home will ask you for one in a few days." : " You didn't say by when: it stays on Today under “Owed to you”, marked “No date”.";
    return { kind: "propose", proposal: { type: "commitment", direction, what, who: person, due, text: line, remind, area }, question: `Track this? ${line}.${how}${noDate} Nobody else is contacted.` };
  }
  if (intent === "quiet_day") {
    if (days.length !== 1) return { kind: "done", text: "Which day should be quiet? For example “no routine notifications on Sundays”." };
    const text2 = `No routine notifications on ${DAY_NAMES[days[0]]}s${until ? ` until ${dayLabel(until, now.date)}` : ""}`;
    return { kind: "propose", proposal: { type: "rule", rule: "quiet_day", day: days[0], until, text: text2 }, question: `${text2}? Routine items wait until Monday's first briefing or the next morning. Your own reminders, important items and security alerts still come through.` };
  }
  if (intent === "important_now") {
    const text2 = `Important items reach you straight away, even in quiet hours${until ? `, until ${dayLabel(until, now.date)}` : ""}`;
    return { kind: "propose", proposal: { type: "rule", rule: "important_now", until, text: text2 }, question: `${text2}? “Important” means a reply from someone you marked important, an urgent alert, a commitment or deadline that's overdue, or a meeting starting soon. Routine items still wait.` };
  }
  if (intent === "pause" || intent === "resume" || intent === "remove") {
    const target = str(o.target, 80).toLowerCase();
    const words = target.split(/\W+/).filter((w) => w.length > 2 && !["the", "my", "that", "this", "watching", "please"].includes(w));
    // A time in the words ("the 1:15 briefing", "8 am") picks the briefing at that time.
    const tm = target.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=\s|$)/);
    const atTime = (r: Responsibility) => {
      if (!tm || r.kind !== "briefing") return false;
      const [h, m] = (r.config as BriefingConfig).time.split(":").map(Number);
      const th = Number(tm[1]);
      const tmin = Number(tm[2] ?? 0);
      const pm = tm[3] ? /^p/.test(tm[3]) : null;
      return tmin === m && (pm === null ? th % 12 === h % 12 : (th % 12) + (pm ? 12 : 0) === h);
    };
    const score = (t: string) => words.filter((w) => t.toLowerCase().includes(w)).length;
    const pool = items.filter((r) => (intent === "resume" ? r.status === "paused" : r.status === "active" || intent === "remove"));
    const ranked = pool.map((r) => ({ r, n: score(r.title) + (atTime(r) ? 3 : 0) })).sort((a, b) => b.n - a.n);
    const best = ranked[0];
    const tie = ranked.length > 1 && ranked[1].n === best.n;
    const pick = best && ((best.n > 0 && !tie) || pool.length === 1) ? best.r : null;
    if (pick) {
      changeResponsibility(db, pick.id, intent);
      return { kind: "done", text: `${intent === "pause" ? "Paused" : intent === "resume" ? "Resumed" : "Stopped"}: ${pick.title}.${intent === "pause" ? " Say “resume it” when you want it back." : ""} You can see everything under Context → What Nikki is handling.` };
    }
    if (intent === "remove") {
      const c = commits.map((x) => ({ x, n: score(`${x.what} ${x.who}`) })).sort((a, b) => b.n - a.n)[0];
      if (c && c.n > 0) {
        setCommitmentStatus(db, c.x.id, "dropped");
        return { kind: "done", text: `Removed: ${commitmentLine(c.x, now.date)}.` };
      }
      const prefs = getPrefs(db);
      const rule = prefs.rules.find((r) => score(r.text) > 0);
      if (rule) {
        removeRule(db, rule.id);
        return { kind: "done", text: `Removed the rule: ${rule.text}.` };
      }
    }
    return { kind: "done", text: items.length ? `I couldn't tell which one you mean. ${handlingSummary(db, now.date)}` : "There's nothing set up to change yet." };
  }
  if (intent === "list") return { kind: "done", text: handlingSummary(db, now.date) };
  return { kind: "none" };
}

/** Applies a proposal after the user says yes. */
export function applyProposal(db: DB, p: Proposal, tz = notifyTz(db)): string {
  if (p.type === "responsibility") {
    if (p.replaces) {
      const old = getResponsibility(db, p.replaces);
      if (old && old.status !== "done") db.prepare("UPDATE responsibilities SET status = 'done', done_at = ?, last_result = 'Changed by you', updated_at = ? WHERE id = ?").run(clockIso(), clockIso(), old.id);
    }
    const r = addResponsibility(db, { kind: p.kind, title: p.text, config: p.config, until: p.until });
    if (p.replaces) return `Done. Changed to: ${r.title.charAt(0).toLowerCase() + r.title.slice(1)}.`;
    return `Done. ${r.title}. You can pause or stop it any time: just tell me, or use Context → What Nikki is handling.`;
  }
  if (p.type === "commitment") return db.transaction(() => applyCommitment(db, p, tz))();
  const prefs = getPrefs(db);
  if (p.rule === "quiet_day" && p.day !== undefined) {
    prefs.quietDays = [...new Set([...prefs.quietDays, p.day])];
    prefs.rules = [...prefs.rules.filter((r) => r.id !== `quietday-${p.day}`), { id: `quietday-${p.day}`, text: p.text, until: p.until }];
  } else if (p.rule === "important_now") {
    prefs.importantNow = true;
    prefs.rules = [...prefs.rules.filter((r) => r.id !== "important-now"), { id: "important-now", text: p.text, until: p.until }];
  }
  savePrefs(db, prefs);
  logActivity(db, "user", "notifications.rule_added", p.rule, {});
  return `Saved: ${p.text}. You'll find it under Context → Reminders & notifications, where you can remove it.`;
}

/**
 * One responsibility from one sentence. "I promised Asha the revised proposal by Friday, remind me Thursday at 4":
 * a task (reused if you already have it) with the Friday deadline, your promise linked to it, and the reminder linked
 * to it. Something someone owes you is a "waiting for" commitment (no task: it isn't yours to do), with its reminder.
 */
function applyCommitment(db: DB, p: Extract<Proposal, { type: "commitment" }>, tz: string): string {
  let taskId: string | null = null;
  if (p.direction === "mine") {
    const existing = findSameCommitment(db, "mine", p.what, p.who);
    taskId = existing?.taskId ?? sameOpenTask(db, p.what)?.id ?? sameOpenTask(db, promiseTitle(p.what, p.who))?.id ?? null;
    if (taskId) {
      const t = getTask(db, taskId);
      if (t && p.due && t.deadline !== p.due) updateTask(db, taskId, { deadline: p.due });
    } else {
      const title = promiseTitle(p.what, p.who);
      taskId = createTask(db, { title: title.slice(0, 160), deadline: p.due, notes: `Your promise to ${p.who || "someone"}.`, source: "nikki" } as never).id;
    }
    if (taskId) reanchorForTask(db, taskId, tz);
  }
  const c = addCommitment(db, { direction: p.direction, what: p.what, who: p.who, due: p.due, source: "chat", taskId });
  if (p.area && isArea(p.area)) setItemArea(db, taskId ? `task:${taskId}` : `commitment:${c.id}`, p.area);
  const under = p.area && isArea(p.area) ? ` Under ${AREAS.find((a) => a.id === p.area)!.name}.` : "";
  let reminderNote = "";
  if (p.remind) {
    try {
      createReminder(db, { title: p.direction === "mine" ? (taskId ? getTask(db, taskId)?.title : null) ?? promiseTitle(p.what, p.who) : `Check ${p.who || "they"} sent: ${p.what}`, taskId, when: { date: p.remind.date, time: p.remind.time } }, tz);
      reminderNote = ` Reminder set for ${p.remind.date} at ${h12(p.remind.time)}.`;
    } catch (e) {
      reminderNote = ` I couldn't set the reminder: ${e instanceof UserFacingError ? e.message : "please try again"}.`;
    }
  }
  return p.direction === "mine"
    ? `Tracking it as one task: ${commitmentLine(c, localNow(tz).date)}.${under}${reminderNote} You'll see it on Today and in your briefings; finishing the task closes everything linked to it.`
    : `Tracking it: ${commitmentLine(c, localNow(tz).date)}.${under}${reminderNote} You'll see it under “Owed to you” on Today and in your briefings.`;
}

/** "send the revised proposal" for Ravi → "Send the revised proposal to Ravi"; other promises → "… (for Ravi)". */
/**
 * A promise you made is a task "for someone" (one list of things to do). Gives an open promise its task when it has
 * none (reusing a same-named open task), with the promise's date as the deadline. Returns the task id.
 */
export function taskForPromise(db: DB, commitmentId: string): string | null {
  const c = db.prepare("SELECT id, direction, what, who, due, status, task_id FROM commitments WHERE id = ?").get(commitmentId) as { id: string; direction: string; what: string; who: string; due: string | null; status: string; task_id: string | null } | undefined;
  if (!c || c.direction !== "mine" || c.status !== "open") return null;
  if (c.task_id && getTask(db, c.task_id)) return c.task_id;
  const title = promiseTitle(c.what, c.who);
  const taskId = sameOpenTask(db, c.what)?.id ?? sameOpenTask(db, title)?.id ?? createTask(db, { title, deadline: c.due, notes: `Your promise to ${c.who || "someone"}.`, source: "nikki" } as never).id;
  db.prepare("UPDATE commitments SET task_id = ?, updated_at = ? WHERE id = ?").run(taskId, clockIso(), c.id);
  return taskId;
}

/** Once: promises made before they were shown as tasks get their task. */
export function promisesAsTasksOnce(db: DB): void {
  if (getSetting(db, "promises_as_tasks_v1")) return;
  const rows = db.prepare("SELECT id FROM commitments WHERE direction = 'mine' AND status = 'open'").all() as { id: string }[];
  for (const r of rows) taskForPromise(db, r.id);
  setSetting(db, "promises_as_tasks_v1", clockIso());
}

function promiseTitle(what: string, who: string) {
  const w = `${what.charAt(0).toUpperCase()}${what.slice(1)}`;
  if (!who || what.toLowerCase().includes(who.toLowerCase())) return w.slice(0, 160);
  return (/^(send|give|share|deliver|email|submit|return|forward|hand over|pay)\b/i.test(what) ? `${w} to ${who}` : `${w} (for ${who})`).slice(0, 160);
}

const normTitle = (s: string) => s.toLowerCase().replace(/\(for [^)]*\)/g, " ").replace(/\b(the|a|an|my|our|your|to|for|of|and)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
function sameOpenTask(db: DB, what: string) {
  const w = normTitle(what);
  if (w.length < 4) return null;
  const rows = db.prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND status != 'done' ORDER BY updated_at DESC LIMIT 200").all() as { id: string; title: string }[];
  const hit = rows.find((r) => normTitle(r.title) === w);
  return hit ? getTask(db, hit.id) : null;
}

export function removeRule(db: DB, id: string) {
  const prefs = getPrefs(db);
  prefs.rules = prefs.rules.filter((r) => r.id !== id);
  if (id.startsWith("quietday-")) prefs.quietDays = prefs.quietDays.filter((d) => `quietday-${d}` !== id);
  if (id === "important-now") prefs.importantNow = false;
  savePrefs(db, prefs);
  logActivity(db, "user", "notifications.rule_removed", id, {});
}

export function handlingSummary(db: DB, today: string): string {
  const items = listResponsibilities(db);
  const commits = listCommitments(db);
  const rules = getPrefs(db).rules;
  if (!items.length && !commits.length && !rules.length) return "I'm not handling anything in the background yet. You can ask me things like “brief me every weekday at 8”, “tell me when the client replies” or “I’m waiting for the revised budget”.";
  const parts: string[] = [];
  if (items.length) parts.push(`What I'm handling:\n${items.map((r) => `• ${r.title}${r.status === "paused" ? " (paused)" : ""}`).join("\n")}`);
  if (commits.length) parts.push(`Promises and what you're waiting for:\n${commits.slice(0, 8).map((c) => `• ${commitmentLine(c, today)}`).join("\n")}`);
  if (rules.length) parts.push(`Notification rules:\n${rules.map((r) => `• ${r.text}`).join("\n")}`);
  return `${parts.join("\n\n")}\n\nSay “pause the briefing”, “stop the follow-up” or “resume it” to change any of these.`;
}

// ---------- running ----------

const CHAT_LINK = "/?view=today&pane=nikki";

/**
 * Runs a piece of background work at most once, and again if it was interrupted (a restart mid-way): a "claim" is
 * written before it starts and a "done" mark after it finishes. A fresh claim (under 10 minutes) means it is running
 * now, so it isn't started twice; a stale claim without "done" means it was cut short, so it runs again. Notifications
 * also carry a fixed key, so a retry never sends a second one.
 */
async function once(db: DB, key: string, fn: () => Promise<void>): Promise<void> {
  if (getSetting(db, `${key}:done`)) return;
  const claimed = getSetting(db, `${key}:claim`);
  if (claimed && currentInstant().getTime() - Date.parse(claimed) < 10 * 60_000) return;
  setSetting(db, `${key}:claim`, clockIso());
  await fn();
  setSetting(db, `${key}:done`, clockIso());
}

/** Runs background AI within the budget: held first (stops at the daily or monthly limit), then settled. */
async function withBudget<T>(db: DB, workflow: string, fn: () => Promise<T>, estimate = BACKGROUND_ESTIMATE_USD): Promise<T | { budget: string }> {
  let rid: string | null = null;
  try {
    rid = reserve(db, workflow, BACKGROUND_AGENT, estimate);
  } catch (e) {
    if (e instanceof BudgetError) return { budget: e.message };
    throw e;
  }
  try {
    return await runAsBackground(fn);
  } finally {
    releaseReservation(db, rid);
  }
}

async function runBriefing(db: DB, r: Responsibility, tz: string) {
  const c = r.config as BriefingConfig;
  const now = localNow(tz);
  const weekday = new Date(`${now.date}T12:00:00Z`).getUTCDay();
  if (!c.days.includes(weekday) || now.time < c.time) return;
  // Catch up for up to 3 hours (a restart), never a stale morning briefing in the evening.
  const [h, m] = c.time.split(":").map(Number);
  if (h * 60 + m + 180 < Number(now.time.slice(0, 2)) * 60 + Number(now.time.slice(3))) return;
  await once(db, `briefing:${r.id}:${now.date}`, async () => {
    let out = await withBudget(db, "briefing", () => dayBriefingAnswer(db, tz, undefined, { scheduled: h12(c.time) }));
    // Over the background AI limit: still send the briefing, as plain facts (no AI, no cost), and say why.
    if ("budget" in out) out = await dayBriefingAnswer(db, tz, undefined, { scheduled: h12(c.time), noAiReason: `${out.budget.replace(/\.?$/, ".")} No AI was used.` });
    // The chat message is written once per day: a retry after an interruption finds it and doesn't add another.
    const msgKey = `briefing:${r.id}:${now.date}:message`;
    if (!getSetting(db, msgKey)) {
      db.transaction(() => {
        addMessage(db, { role: "assistant", text: out.text, meta: { kind: "chat", ...out.meta, scheduled: r.id } as never });
        setSetting(db, msgKey, clockIso());
      })();
    }
    const first = out.text.split("\n").map((l) => l.trim()).filter((l) => l && !/^Your .* briefing\.$/.test(l))[0] ?? "Your briefing is ready.";
    await notify(db, { category: "briefing", priority: "normal", title: `Your ${h12(c.time)} briefing`, body: first.slice(0, 180), sensitive: true, link: CHAT_LINK, dedupeKey: `briefing-${r.id}-${now.date}` });
    ran(db, r.id, out.usedAi ? "Sent" : "Sent as plain facts (AI unavailable)");
  });
}

/** Every 30 minutes at most: a plain Gmail search, no AI. */
/** True when the last run didn't do its job, so the person should look. */
export const needsAttention = (r: Pick<Responsibility, "lastResult" | "status">) => r.status === "active" && /^(Didn't work|Couldn't|Waiting)|^Skipped[^(]*:/.test(r.lastResult ?? "");

/** What a responsibility uses, in plain words. */
export function usesLine(kind: Kind): string {
  if (kind === "follow_up") return "Uses: Gmail search, read-only. No AI cost. Never sends anything.";
  if (kind === "briefing") return "Uses: your tasks, calendar and email (read-only), plus one AI summary within your daily limit.";
  if (kind === "inbox_review") return "Uses: Gmail (read-only, new email only), plus AI for the emails that aren't noise, within your daily limit. Adds suggested tasks and commitments you can undo. Never sends or changes anything in Gmail.";
  return "Uses: your calendar and related emails (read-only), plus one AI summary per meeting within your daily limit.";
}

const due30 = (r: Responsibility) => !r.lastRunAt || currentInstant().getTime() - Date.parse(r.lastRunAt) >= 29 * 60_000;
const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);

async function runFollowUp(db: DB, r: Responsibility, tz: string) {
  const f = r.config as FollowUpConfig;
  const now = localNow(tz);
  const accounts = usableAccounts(db, "gmail").filter((a) => !f.accountId || a.id === f.accountId);
  if (!accounts.length) {
    ran(db, r.id, "Waiting: Gmail isn't connected");
    return;
  }
  if (f.mode === "their_reply") {
    if (!due30(r)) return;
    const who = f.email || (/[\s"]/.test(f.person) ? `"${f.person}"` : f.person);
    let hit: { subject: string; account: string; link?: string | null } | null = null;
    let failed = 0;
    const missed: string[] = [];
    for (const a of accounts) {
      try {
        const t = (await searchEmail(db, { accountId: a.id, query: `from:(${who}) after:${epoch(f.since)}`, limit: 3, fresh: true })).threads[0];
        if (t) {
          hit = { subject: t.subject, account: accountName(a), link: t.link };
          break;
        }
      } catch {
        failed++; // checked again next time; reported below
        missed.push(accountName(a));
      }
    }
    // Accounts that need signing in again aren't checked at all: say so rather than report "no reply".
    if (!f.accountId) for (const a of listGoogleAccounts(db)) if (a.status === "needs_reconnect" && a.services.includes("gmail") && !accounts.some((x) => x.id === a.id)) missed.push(`${accountName(a)} (needs you to sign in again)`);
    if (!hit && failed === accounts.length) {
      ran(db, r.id, "Couldn't check Gmail this time (Google didn't answer or needs you to reconnect). Trying again in 30 minutes");
      return;
    }
    if (hit) {
      await notify(db, { category: "follow_up", priority: "high", title: `${f.person} replied`, body: `“${hit.subject}” · ${hit.account}`, sensitive: true, link: "/?view=email", dedupeKey: `followup-${r.id}` });
      finish(db, r.id, `${f.person} replied (“${hit.subject.slice(0, 60)}”)`);
      return;
    }
    const partly = missed.length ? ` Couldn't check ${missed.join(" or ")} this time.` : "";
    if (f.by && now.date > f.by) {
      await notify(db, { category: "follow_up", priority: "normal", title: `No reply from ${f.person} yet`, body: `You asked me to watch for it until ${dayLabel(f.by, now.date)}.${partly} Want to send a nudge? Ask me to draft one.`, link: CHAT_LINK, dedupeKey: `followup-late-${r.id}` });
      finish(db, r.id, `No reply by ${f.by}${partly ? ` (${partly.trim()})` : ""}`);
      return;
    }
    ran(db, r.id, missed.length ? `Couldn't check ${missed.join(" or ")} this time; no reply in the others yet` : "No reply yet");
    if (r.until && now.date > r.until) finish(db, r.id, "Ended (it was temporary)");
    return;
  }
  // my_reply: on the date, from 9 AM, check your sent mail once.
  if (!f.by || now.date < f.by || (now.date === f.by && now.time < "09:00")) return;
  let replied = false;
  let failed = 0;
  for (const a of accounts) {
    try {
      const to = f.email ? ` to:${f.email}` : ` "${f.person}"`;
      const t = (await searchEmail(db, { accountId: a.id, query: `in:sent after:${epoch(f.since)}${to}`, limit: 2, fresh: true })).threads;
      if (t.length) replied = true;
    } catch {
      failed++; // treated as not known: reminded, which is the safe side
    }
  }
  if (!replied) await notify(db, { category: "follow_up", priority: "high", title: `You haven't replied to ${f.person} yet`, body: f.subject ? `“${f.subject}”. You wanted to reply by ${dayLabel(f.by, now.date)}.` : `You wanted to reply by ${dayLabel(f.by, now.date)}.`, sensitive: true, link: CHAT_LINK, dedupeKey: `myreply-${r.id}` });
  finish(db, r.id, replied ? "You replied in time" : failed === accounts.length ? "Reminded you (couldn't check your sent mail, so I reminded you to be safe)" : "Reminded you");
}

async function runMeetingPrep(db: DB, r: Responsibility, tz: string) {
  const c = r.config as PrepConfig;
  const now = localNow(tz);
  const nowMin = Number(now.time.slice(0, 2)) * 60 + Number(now.time.slice(3));
  const soon = eventsBetween(db, now.date, now.date).timed.filter((m) => m.accountId && (() => {
    const s = Number(m.start.slice(0, 2)) * 60 + Number(m.start.slice(3));
    return s > nowMin && s - nowMin <= c.minutesBefore;
  })());
  for (const m of soon) {
    await once(db, `prep:${m.id}:${m.date}`, async () => {
      const out = await withBudget(db, "briefing", () => meetingPrepAnswer(db, tz, m.title, m.date, { meetingId: m.id, onlyWithGuests: true }));
      if (out && "budget" in out) {
        ran(db, r.id, `Skipped ${m.title}: ${out.budget}`);
        return;
      }
      if (!out) {
        ran(db, r.id, `Skipped ${m.title} (no other guests)`);
        return;
      }
      const msgKey = `prep:${m.id}:${m.date}:message`;
      if (!getSetting(db, msgKey)) {
        db.transaction(() => {
          addMessage(db, { role: "assistant", text: `Ready for ${m.title} at ${h12(m.start)}.\n\n${out.text}`, meta: { kind: "chat", ...out.meta, scheduled: r.id } as never });
          setSetting(db, msgKey, clockIso());
        })();
      }
      await notify(db, { category: "briefing", priority: "high", title: `Ready for ${m.title}`, body: `Starts at ${h12(m.start)}. Your prep notes are in Nikki.`, sensitive: true, link: CHAT_LINK, dedupeKey: `prep-${m.id}-${m.date}` });
      ran(db, r.id, `Prepared ${m.title}`);
    });
  }
}

/** The latest review time that has passed today (within 3 hours, for a restart), if today is a review day. */
export function dueReviewSlot(c: InboxReviewConfig, date: string, time: string): string | null {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!c.days.includes(weekday)) return null;
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const slot = [...c.times].sort().filter((t) => t <= time).at(-1);
  return slot && mins(slot) + 180 >= mins(time) ? slot : null;
}

async function runInboxReview(db: DB, r: Responsibility, tz: string) {
  const c = r.config as InboxReviewConfig;
  const now = localNow(tz);
  const slot = dueReviewSlot(c, now.date, now.time);
  if (!slot) return;
  await once(db, `inbox:${r.id}:${now.date}:${slot}`, async () => {
    if (!usableAccounts(db, "gmail").length) {
      ran(db, r.id, "Waiting: Gmail isn't connected");
      return;
    }
    const focus = c.focus === "important" && (!c.focusUntil || now.date <= c.focusUntil) ? "important" : "all";
    let out = await withBudget(db, "inbox_review", () => reviewInbox(db, tz, { onlyImportant: focus === "important" }), REVIEW_ESTIMATE_USD);
    // Over the background AI limit: still filter and record what came in (no AI, no cost); the rest waits.
    if ("budget" in out) {
      const budget = out.budget;
      out = await reviewInbox(db, tz, { useAi: false });
      out.aiNote = `${budget.replace(/\.?$/, ".")} The emails worth reading wait for the next review.`;
    }
    const summary = reviewSummary(out);
    const important = out.findings.filter((f) => f.important && f.status !== "dismissed");
    if (c.notify === "important" && important.length) {
      await notify(db, { category: "important", priority: "high", title: important.length === 1 ? reviewHeadline(important[0]) : `${important.length} important things in your email`, body: important.slice(0, 3).map(reviewHeadline).join(" · ").slice(0, 180), sensitive: true, hiddenBody: `${important.length} important ${important.length === 1 ? "email" : "emails"} need${important.length === 1 ? "s" : ""} you. Open Nikki to see who and what.`, link: "/?view=home", dedupeKey: `inbox-${r.id}-${now.date}-${slot}` });
    }
    ran(db, r.id, out.checked.length ? (out.missed.length ? `Incomplete: ${summary}` : summary) : `Couldn't check Gmail: ${summary}`);
  });
}

/** "Asha asked: send the signed contract (by Fri)". */
export function reviewHeadline(f: Pick<Finding, "kind" | "what" | "who" | "due" | "changeNote">): string {
  const due = f.due ? ` (by ${new Date(`${f.due}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })})` : "";
  // "Send the contract" reads as "asked: send the contract"; names, days and months keep their capital.
  const first = f.what.split(/\s+/)[0] ?? "";
  const proper = /^(I|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/.test(first) || /[A-Z].*[A-Z]/.test(first) || first.toLowerCase() === first;
  const what = proper || !/^[A-Z][a-z]+$/.test(first) || f.what === f.who ? f.what : f.what.charAt(0).toLowerCase() + f.what.slice(1);
  switch (f.kind) {
    case "request": return `${f.who} asked: ${what}${due}`;
    case "my_promise": return `You promised ${f.who}: ${what}${due}`;
    case "their_promise": return `${f.who} will ${what}${due}`;
    case "decision": return `Decide: ${what}${due}`;
    case "deadline_change": return f.changeNote ? `${what}: ${f.changeNote.charAt(0).toLowerCase()}${f.changeNote.slice(1)}` : `New date for ${what}`;
    case "delivered": return `${f.who} delivered: ${what}`;
    case "meeting_change": return `Meeting change: ${what}`;
    default: return `${what.charAt(0).toUpperCase()}${what.slice(1)}${due}`;
  }
}

/** Once per commitment: tell you when one passes its date while still open. */
async function remindCommitments(db: DB, tz: string) {
  const today = localNow(tz).date;
  for (const c of listCommitments(db)) {
    if (!c.due || c.due >= today) continue;
    const mine = c.direction === "mine";
    await notify(db, {
      category: mine ? "important" : "follow_up",
      priority: mine ? "high" : "normal",
      title: mine ? `Still open: ${c.what}` : `${c.who || "Someone"} hasn't delivered yet`,
      body: `${commitmentLine(c, today)}. Mark it done on Today, or ask me to draft a ${mine ? "note" : "nudge"}.`,
      sensitive: true,
      link: "/?view=today",
      dedupeKey: `commitment-overdue-${c.id}`,
    });
  }
}

let running = false;
/** The 5-minute check. Does nothing while "Stop all" is on. */
export async function runHandling(db: DB): Promise<void> {
  if (running) return;
  if (controls(db).agentsPaused) return;
  running = true;
  try {
    const tz = notifyTz(db);
    const today = localNow(tz).date;
    for (const r of listResponsibilities(db)) {
      if (r.status !== "active") continue;
      if (r.until && today > r.until) {
        finish(db, r.id, "Ended (it was temporary)");
        continue;
      }
      try {
        if (r.kind === "briefing") await runBriefing(db, r, tz);
        else if (r.kind === "follow_up") await runFollowUp(db, r, tz);
        else if (r.kind === "meeting_prep") await runMeetingPrep(db, r, tz);
        else if (r.kind === "inbox_review") await runInboxReview(db, r, tz);
      } catch (e) {
        ran(db, r.id, `Didn't work this time: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    await remindCommitments(db, tz);
    // Run marks older than two weeks are no longer needed.
    db.prepare("DELETE FROM settings WHERE (key LIKE 'briefing:%' OR key LIKE 'prep:%' OR key LIKE 'inbox:%') AND value < ?").run(new Date(currentInstant().getTime() - 14 * 864e5).toISOString());
  } finally {
    running = false;
  }
}

/**
 * Pothen's decision (10 Dec 2026): the automatic email reviews read mostly junk, so they are paused once. Paused, not
 * removed: "resume my email reviews" turns them back on. "Check my emails" still reviews on request.
 */
export function pauseInboxReviewsOnce(db: DB): void {
  if (getSetting(db, "inbox_reviews_paused_v1")) return;
  for (const r of listResponsibilities(db)) if (r.kind === "inbox_review" && r.status === "active") changeResponsibility(db, r.id, "pause");
  setSetting(db, "inbox_reviews_paused_v1", clockIso());
}

export function registerHandling(db: DB) {
  pauseInboxReviewsOnce(db);
  renameOldFixTimeTasks(db);
  backfillChatTaskAreas(db);
  registerJobHandler("handling.tick", (d) => runHandling(d));
  upsertJob(db, { id: "system.handling", kind: "handling.tick", name: "What Nikki is handling", schedule: { type: "interval", minutes: 5 }, system: true, catchUp: "skip", maxAttempts: 1 });
}

/** The latest Nikki message offered something to set up: "yes" applies it. */
export function pendingProposal(db: DB): Proposal | null {
  const last = recentMessages(db, 2).filter((m) => m.role === "assistant").at(-1);
  return ((last?.meta as { handlingProposal?: Proposal } | undefined)?.handlingProposal ?? null) as Proposal | null;
}
