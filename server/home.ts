import { clockIso, createTask, deleteTask, getSetting, newId, setSetting, getTask, type DB } from "./db.js";
import { UserFacingError } from "./errors.js";
import { addDays, localNow } from "./time.js";
import { eventsBetween } from "./google/calendarSync.js";
import { usableAccounts } from "./google/accounts.js";
import { senderName } from "./google/chat.js";
import { listDrafts } from "./google/drafts.js";
import { getCommitment, openCommitments, setCommitmentStatus, type Commitment } from "./commitments.js";
import { emailFacts } from "./briefing.js";
import { addPreference, listPreferences, normalisePrefValue, removePreference } from "./google/preferences.js";
import { AreaSummary, areaOf, areaSummaries, itemAreas, setItemArea, suggestedArea } from "./areas.js";
import { onHomeChange } from "./homeEvents.js";
import { alignPlannedReminders, alignTaskReminders } from "./autoRemind.js";
import { cancelForDeletedTask } from "./reminders.js";
import { promisesAsTasksOnce } from "./handling.js";
import { setTaskFields } from "./commands.js";
import type { EmailSummary } from "./google/gmail.js";
import { ownEmails } from "./google/triage.js";

/**
 * Home: one calm summary of the whole app.
 *
 * - Your next priority: ONE thing from what you've already decided to do (tasks, reminders, your promises). Never a
 *   raw email: an email that needs doing becomes a task (by the inbox review, or your "Add to tasks"), and the task
 *   can then be your priority. Low-priority tasks never fill the card; with nothing pressing it stays calm.
 * - Your day: four tiles (Tasks, Schedule, Reminders, Owed to you), counted from the same records as Today.
 * - Needs your attention: the single list of incoming things and open decisions: important emails that are not
 *   already a task, drafts, approvals, what others owe you that's late, promises with no date, calendar clashes.
 * - No AI is spent here: email uses the judgement already stored by the inbox reviews and email sorting.
 * - Lifecycle: "handled" (you dealt with it), "hidden" (off Home; the task stays), "later" (back on the day you
 *   picked), "not important" (that sender stays off Home). A handled email comes back only when SOMEONE ELSE writes
 *   again and the AI judged that new message as needing you: your own reply never brings it back, and a new message
 *   nobody has judged yet (or a plain "thanks", judged routine) doesn't either.
 * - Nothing outside Nikki is changed: Gmail is never marked, moved or archived.
 */

export type HomeAction = "done" | "move" | "handled" | "hide" | "open" | "prepare" | "not_important" | "received" | "task" | "later";
export type HomeItem = {
  /** "task:<id>", "email:<account>|<thread>", "commitment:<id>", "meeting:<id>", "reminder:<id>", "drafts", "approvals". */
  id: string;
  kind: "task" | "email" | "commitment" | "meeting" | "reminder" | "drafts" | "approvals";
  /** Same words everywhere in Nikki. */
  tag: string;
  title: string;
  detail: string;
  urgent: boolean;
  actions: HomeAction[];
  /** What tapping it opens. */
  target?: { type: "email"; accountId: string; threadId: string } | { type: "task"; id: string } | { type: "commitment"; id: string } | { type: "today" } | { type: "drafts" } | { type: "approvals" } | { type: "reminders" };
  link?: string | null;
  /** Ranking only. */
  score: number;
  /** For moving: the task's planned day and deadline, a commitment's date, a reminder's day and time. */
  dates?: { planned?: string | null; deadline?: string | null; due?: string | null; at?: string | null; time?: string | null; direction?: "mine" | "theirs" };
  /** What it looked like (message count, dates): cleared items come back only when this changes. */
  sig?: string;
  /** An email's sender address, for "not important". */
  sender?: string | null;
  /** Which of your areas it belongs to, if you set one (an email: or the one you gave that sender). */
  area?: string | null;
  /** The AI's guess for an email with no area yet; counts only once you confirm it. */
  suggestedArea?: string | null;
};

export interface Dashboard {
  summary: string;
  next: HomeItem | null;
  tiles: {
    tasks: { count: number; line: string; alert: boolean };
    schedule: { count: number; line: string; alert: boolean };
    reminders: { count: number; line: string; alert: boolean };
    commitments: { count: number; line: string; alert: boolean };
  };
  attention: HomeItem[];
  /** Your six areas, with what is open in each; and how many items have no area yet. */
  areas: AreaSummary[];
  noArea: number;
  /** What you finished today: tasks, reminders and promises (newest first). */
  done: { kind: "task" | "reminder" | "commitment"; title: string; at: string }[];
  more: number;
  /** Other things on today's list after the priority (they're on Today). */
  moreToday: number;
  /** Simpler Home (preview): ONE list ranked by importance, whatever the source, each responsibility once. */
  focus: HomeItem[];
  /** Simpler Home (preview): the plain-language briefing sentence after the greeting. */
  briefing: string;
  /** Planned for today but not pressing: counted, shown on Today. */
  plannedOnToday: number;
  /** Emails from the last two days the reviews haven't judged yet (never guessed). */
  unsorted: number;
  notes: string[];
  gmail: number;
  cleared: number;
  at: string;
}

const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
const dayWord = (d: string, today: string) =>
  d === today ? "today" : d === addDays(today, 1) ? "tomorrow" : d < today ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- what you cleared ----------

type ClearedRow = { item: string; mode: string; sig: string };
const cleared = (db: DB) => new Map((db.prepare("SELECT item, mode, sig FROM home_cleared").all() as ClearedRow[]).map((r) => [r.item, r]));

/** The day Home is built for: "Later" items come back on their day. */
let clearToday = "";
/**
 * Still cleared? An email comes back with a new message; a task or commitment when its dates change; anything you
 * put off with "Later" on the day you chose.
 */
function stillCleared(map: Map<string, ClearedRow>, id: string, sig: string, email = false): boolean {
  const r = map.get(id);
  if (!r) return false;
  if (r.mode.startsWith("later:") && clearToday && r.mode.slice(6) <= clearToday) return false;
  // "Not important" is remembered: a new message in the same conversation doesn't bring it back.
  if (email && r.mode === "not_important") return true;
  return email ? Number(sig) <= Number(r.sig) : r.sig === sig;
}

/** What a conversation looked like when you cleared it: its newest message's time and sender. */
export const emailSig = (t: Pick<EmailSummary, "date" | "senderEmail">) => `${t.date ?? ""}|${(t.senderEmail ?? "").toLowerCase()}`;

/**
 * Is this cleared email still off Home? "hidden" stays off; "reopened" means it's back because of a meaningful new
 * message. Rules: unchanged → off. Newer message from you (your reply, a draft) → off. Newer message from someone else
 * → back only once the AI has judged that new message as needing you; until then, and for a "thanks" judged routine
 * (which never reaches this list), it stays off.
 */
export function emailCleared(r: ClearedRow | undefined, t: EmailSummary, judgedByAi: boolean, own: Set<string>): { hidden: boolean; reopened: boolean } {
  if (!r) return { hidden: false, reopened: false };
  if (r.mode === "not_important" || r.mode === "task") return { hidden: true, reopened: false };
  if (r.mode.startsWith("later:") && clearToday && r.mode.slice(6) <= clearToday) return { hidden: false, reopened: false };
  let newer: boolean;
  if (r.sig.includes("|")) {
    const was = Date.parse(r.sig.slice(0, r.sig.indexOf("|"))) || 0;
    newer = (Date.parse(t.date ?? "") || 0) > was;
  } else newer = t.messageCount > Number(r.sig || 0); // cleared before message times were kept
  if (!newer) return { hidden: true, reopened: false };
  const from = (t.senderEmail ?? "").toLowerCase();
  if (from && (own.has(from) || from === (t.accountEmail ?? "").toLowerCase())) return { hidden: true, reopened: false };
  return judgedByAi ? { hidden: false, reopened: true } : { hidden: true, reopened: false };
}

export function clearFromHome(db: DB, id: string, mode: string, sig: string, label: string) {
  db.prepare("INSERT OR REPLACE INTO home_cleared (item, mode, sig, label, created_at) VALUES (?, ?, ?, ?, ?)").run(id, mode, sig, label.slice(0, 200), clockIso());
}
export function restoreToHome(db: DB, id: string) {
  db.prepare("DELETE FROM home_cleared WHERE item = ?").run(id);
}

// ---------- building it ----------

const taskSig = (t: { deadline: string | null; planned_date: string | null }) => `${t.deadline ?? ""}|${t.planned_date ?? ""}`;

/**
 * Email is read from Gmail at most every 3 minutes for Home (the judgement itself is stored, so no AI is used); your
 * tasks, commitments, reminders and calendar are read fresh every time, so Home is never behind what you just did.
 */
let mailCache: { at: number; value: Awaited<ReturnType<typeof emailFacts>> } | null = null;
/** The last items built, kept for chat ("I've checked the security alerts") to find what you mean. */
let lastItems: HomeItem[] = [];
export const forgetDashboard = () => {
  mailCache = null;
};
export const lastHomeItems = () => lastItems;
onHomeChange(forgetDashboard);

export async function homeDashboard(db: DB, tz: string, o: { fresh?: boolean } = {}): Promise<Dashboard> {
  if (o.fresh) mailCache = null;
  return (await buildDashboard(db, tz)).value;
}

/** Tests only: stand-in email facts (the same shape the stored judgement gives), so journeys can be checked end to end. */
let mailForTests: null | ((today: string) => Promise<Awaited<ReturnType<typeof emailFacts>>>) = null;
export function setMailForTests(f: typeof mailForTests) {
  mailForTests = f;
  mailCache = null;
}

async function mail(db: DB, today: string) {
  if (mailForTests) return mailForTests(today);
  if (mailCache && Date.now() - mailCache.at < 3 * 60_000) return mailCache.value;
  const value = await emailFacts(db, today, undefined, false);
  mailCache = { at: Date.now(), value };
  return value;
}

async function buildDashboard(db: DB, tz: string): Promise<{ value: Dashboard; items: HomeItem[] }> {
  try {
    promisesAsTasksOnce(db);
    alignPlannedReminders(db, tz);
  } catch {
    // A reminder that can't be placed never stops Home from opening.
  }
  const now = localNow(tz);
  const today = now.date;
  clearToday = today;
  const off = cleared(db);
  const notes: string[] = [];

  // ---------- your priorities: what you've already decided to do ----------
  // Tasks, your own promises and reminders. Ranked; the top one is "Your next priority", the rest are on Today.
  const prio: HomeItem[] = [];
  type TRow = { id: string; title: string; deadline: string | null; deadline_time: string | null; planned_date: string | null; priority: string; notes: string };
  const open = db.prepare("SELECT id, title, deadline, deadline_time, planned_date, priority, notes FROM tasks WHERE deleted = 0 AND status = 'open' AND type = 'action'").all() as TRow[];
  const openIds = new Set(open.map((t) => t.id));
  const forToday = open.filter((t) => (t.planned_date && t.planned_date <= today) || (t.deadline && t.deadline <= today));
  const overdue = open.filter((t) => t.deadline && t.deadline < today);
  const dueToday = open.filter((t) => t.deadline === today);
  // Which tasks came from an email (one responsibility: the task stands for the email).
  const fromEmail = new Map(
    (db.prepare("SELECT task_id, account_id, thread_id, link FROM inbox_findings WHERE task_id IS NOT NULL AND status != 'dismissed'").all() as { task_id: string; account_id: string; thread_id: string; link: string | null }[]).map((r) => [r.task_id, r]),
  );
  // A task's reminder is shown on the task itself (one responsibility), never as a second item.
  type RRow = { id: string; title: string; remind_at: string; status: string; task_id: string | null };
  const rems = db.prepare("SELECT id, title, remind_at, status, task_id FROM reminders WHERE status IN ('pending','due') ORDER BY remind_at").all() as RRow[];
  const fmtT = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)).toUpperCase().replace(" ", " ");
  const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso));
  const timeOf = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
  const taskRem = new Map<string, string>();
  const remNow = new Set<string>();
  for (const r of rems) {
    if (!r.task_id) continue;
    if (r.status === "due") remNow.add(r.task_id);
    if (taskRem.has(r.task_id)) continue;
    const d = dayOf(r.remind_at);
    taskRem.set(r.task_id, `Reminder ${d === today ? "" : `${dayWord(d, today)}, `}${fmtT(r.remind_at)}`);
  }
  for (const t of open) {
    const isOverdue = !!t.deadline && t.deadline < today;
    const isDue = t.deadline === today;
    const ringing = remNow.has(t.id);
    const decision = /^decide:/i.test(t.title) && t.planned_date !== null && t.planned_date <= today;
    const planned = !!t.planned_date && t.planned_date <= today;
    // A low-priority task never fills the card on its own: only a date, a reminder or a decision brings it here.
    if (!isOverdue && !isDue && !ringing && !decision && !(planned && t.priority !== "low")) continue;
    const id = `task:${t.id}`;
    if (stillCleared(off, id, taskSig(t))) continue;
    const mail = fromEmail.get(t.id);
    prio.push({
      id,
      kind: "task",
      tag: isOverdue ? "Overdue" : ringing ? "Reminder now" : isDue ? "Due today" : decision ? "Decision" : "Planned for today",
      title: t.title,
      detail: [isOverdue ? `Was due ${dayWord(t.deadline!, today)}` : isDue && t.deadline_time ? `Due by ${h12(t.deadline_time)}` : t.deadline && !isDue ? `Due ${dayWord(t.deadline, today)}` : "", taskRem.get(t.id) ?? "", mail ? "From email" : ""].filter(Boolean).join(" · "),
      urgent: isOverdue,
      actions: ["done", "move"],
      target: { type: "task", id: t.id },
      link: mail?.link ?? null,
      score: (isOverdue ? 90 : ringing ? 85 : isDue ? 70 : decision ? 60 : t.priority === "high" ? 55 : 40) + (t.priority === "high" ? 3 : 0),
      dates: { planned: t.planned_date, deadline: t.deadline },
      sig: taskSig(t),
    });
  }
  // A reminder of its own (not a task's) whose time has come; a task's reminder rings on the task above.
  for (const r of rems.filter((r) => r.status === "due" && !(r.task_id && openIds.has(r.task_id)))) {
    const id = `reminder:${r.id}`;
    if (stillCleared(off, id, r.remind_at)) continue;
    prio.push({ id, kind: "reminder", tag: "Reminder now", title: r.title, detail: `Was ${fmtT(r.remind_at)}`, urgent: false, actions: ["done", "move"], target: { type: "reminders" }, score: 68, dates: { at: dayOf(r.remind_at), time: timeOf(r.remind_at) }, sig: r.remind_at });
  }

  // ---------- needs your attention: incoming things and open decisions ----------
  const items: HomeItem[] = [];
  const commits = openCommitments(db);
  for (const c of commits) {
    // A promise with no date, a few days old: a decision for you (when is it due?).
    if (!c.due && c.createdAt <= new Date(Date.parse(clockIso()) - 3 * 864e5).toISOString()) {
      const id = `commitment:${c.id}`;
      if (stillCleared(off, id, "")) continue;
      items.push({
        id,
        kind: "commitment",
        tag: c.direction === "mine" ? "Promise needs a date" : "Owed to you · no date",
        title: c.direction === "mine" ? (c.taskId ? open.find((t) => t.id === c.taskId)?.title : null) ?? cap(`${clip(c.what, 80)} for ${c.who || "someone"}`) : `${c.who || "Someone"}: ${clip(c.what, 80)}`,
        detail: c.direction === "mine" ? `You promised this to ${c.who || "someone"} with no date. When is it due?` : "When do you expect it?",
        urgent: false,
        actions: ["move", "later"],
        target: { type: "commitment", id: c.id },
        link: c.link,
        score: 30,
        dates: { due: null, direction: c.direction },
        sig: "",
      });
      continue;
    }
    if (!c.due || c.due > today) continue;
    if (c.taskId && openIds.has(c.taskId)) continue; // your promise is its task, ranked above
    const id = `commitment:${c.id}`;
    if (stillCleared(off, id, c.due ?? "")) continue;
    const late = c.due < today;
    const item: HomeItem = {
      id,
      kind: "commitment",
      tag: c.direction === "mine" ? (late ? "Overdue" : "Due today") : late ? "Late" : "Expected today",
      title: c.direction === "mine" ? cap(`${clip(c.what, 80)} for ${c.who || "someone"}`) : `${c.who || "Someone"}: ${clip(c.what, 80)}`,
      detail: c.direction === "mine" ? `You promised it ${late ? `for ${dayWord(c.due, today)}` : "for today"}` : late ? `They said ${dayWord(c.due, today)}; not received yet` : "Expected today",
      urgent: late && c.direction === "mine",
      actions: c.direction === "mine" ? ["done", "move"] : ["received", "move"],
      target: { type: "commitment", id: c.id },
      link: c.link,
      score: c.direction === "mine" ? (late ? 88 : 65) : late ? 50 : 35,
      dates: { due: c.due, direction: c.direction },
      sig: c.due ?? "",
    };
    // Your own promise is something you decided to do: a priority. What others owe you needs your attention.
    (c.direction === "mine" ? prio : items).push(item);
  }

  // Email, judged once by the reviews and email sorting (stored; never guessed here, no AI spent).
  const gmail = mailForTests ? 1 : usableAccounts(db, "gmail").length;
  let unsorted = 0;
  if (gmail) {
    // Conversations that already are a task or a promise: the task stands for the email, so it isn't shown twice.
    // A new development in them reaches you through the inbox review (a changed date, a new request).
    const linked = new Set(
      (db.prepare("SELECT f.account_id || '|' || f.thread_id AS k FROM inbox_findings f LEFT JOIN tasks t ON t.id = f.task_id LEFT JOIN commitments c ON c.id = f.commitment_id WHERE f.status != 'dismissed' AND ((f.task_id IS NOT NULL AND t.deleted = 0) OR (f.commitment_id IS NOT NULL AND c.status = 'open'))").all() as { k: string }[]).map((r) => r.k),
    );
    const own = ownEmails(db);
    try {
      const e = await mail(db, today);
      notes.push(...e.notes);
      unsorted = e.counts.unsorted;
      const add = (list: { t: EmailSummary; tr: { urgent: boolean; reason: string; byAi: boolean; unsorted?: boolean } }[], tag: string, base: number, why: string) => {
        for (const { t, tr } of list) {
          // Not judged yet: never guessed onto Home (it's counted, and the next review sorts it).
          if (tr.unsorted) {
            unsorted++;
            continue;
          }
          const key = `${t.accountId}|${t.threadId}`;
          if (linked.has(key)) continue;
          const id = `email:${key}`;
          const st = emailCleared(off.get(id), t, tr.byAi, own);
          if (st.hidden) continue;
          const who = senderName(t.sender, t.senderEmail);
          const what = tr.byAi && tr.reason ? tr.reason : t.subject && t.subject !== "(no subject)" ? t.subject : "(no subject)";
          items.push({
            id,
            kind: "email",
            tag: st.reopened ? "New message" : tag,
            title: `${who}: ${clip(what.charAt(0).toUpperCase() + what.slice(1), 110)}`,
            detail: [tr.byAi ? `Why: ${why}` : `Why: ${tr.reason}`, e.multi && t.accountEmail ? t.accountEmail : ""].filter(Boolean).join(" · "),
            urgent: tr.urgent,
            actions: ["task", "handled", "later", "not_important"],
            target: { type: "email", accountId: t.accountId, threadId: t.threadId },
            link: t.link,
            score: (tr.urgent ? 30 : 0) + base,
            sig: emailSig(t),
            sender: t.senderEmail,
          });
        }
      };
      add(e.needs, "Needs reply", 62, "it looks like it needs your reply");
      add(e.todo, "Needs action", 60, "it asks you to do something");
      add(e.important, "Important", 40, "it looks important");
    } catch (err) {
      notes.push(`Couldn't check email just now (${(err as Error).message.slice(0, 80)}).`);
    }
  }

  // Waiting on you inside Nikki.
  const drafts = listDrafts(db).filter((d) => d.status === "draft").length;
  if (drafts && !stillCleared(off, "drafts", String(drafts))) items.push({ id: "drafts", kind: "drafts", tag: "Not sent", title: `${plural(drafts, "email draft")} not sent yet`, detail: "Waiting for you to review and send.", urgent: false, actions: ["open", "later"], target: { type: "drafts" }, score: 20, sig: String(drafts) });
  const approvals = (db.prepare("SELECT COUNT(*) AS n FROM actions WHERE status = 'pending'").get() as { n: number }).n;
  if (approvals && !stillCleared(off, "approvals", String(approvals))) items.push({ id: "approvals", kind: "approvals", tag: "Needs your yes", title: `${plural(approvals, "action")} waiting for your approval`, detail: "", urgent: false, actions: ["open"], target: { type: "approvals" }, score: 58 });

  // The schedule.
  const { timed, allDay } = eventsBetween(db, today, today);
  const left = timed.filter((m) => m.end > now.time);
  const nowMin = Number(now.time.slice(0, 2)) * 60 + Number(now.time.slice(3, 5));
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const clash = timed.find((a, i) => timed.some((b, j) => j > i && b.start < a.end && a.start < b.end && a.end > now.time));
  if (clash) {
    const other = timed.find((b) => b !== clash && b.start < clash.end && clash.start < b.end)!;
    items.push({ id: `clash:${clash.id}`, kind: "meeting", tag: "Clash", title: `${clash.title} and ${other.title} overlap`, detail: `At ${h12(other.start > clash.start ? other.start : clash.start)}`, urgent: true, actions: ["open"], target: { type: "today" }, link: clash.link, score: 80 });
  }

  // ---------- your next priority ----------
  prio.sort((a, b) => b.score - a.score);
  items.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.score - a.score);
  const next = prio[0] ?? null;

  // ---------- the tiles ----------
  const tasksLine = forToday.length
    ? [overdue.length ? `${overdue.length} overdue` : "", dueToday.length ? `${dueToday.length} due today` : "", !overdue.length && !dueToday.length ? clip(forToday[0].title, 40) : ""].filter(Boolean).join(" · ")
    : open.length
      ? `${open.length} open, none for today`
      : "Nothing on your list";
  const schedLine = left.length ? `Next: ${clip(left[0].title, 26)} at ${h12(left[0].start)}` : timed.length ? "No more meetings today" : allDay.length ? clip(allDay[0].title, 36) : "No meetings today";
  const remToday = rems.filter((r) => r.status === "due" || dayOf(r.remind_at) === today);
  const dueRems = rems.filter((r) => r.status === "due").length;
  const nextRem = rems.find((r) => r.status === "pending");
  const remLine = dueRems ? `${dueRems} due now` : nextRem ? `${remToday.length ? "" : "None today · "}Next: ${dayOf(nextRem.remind_at) === today ? "" : `${dayWord(dayOf(nextRem.remind_at), today)}, `}${fmtT(nextRem.remind_at)}` : "None set";
  // "Owed to you": what other people owe you. Your own promises are tasks (for someone), counted under Tasks.
  const theirs = commits.filter((c) => c.direction === "theirs");
  const lateTheirs = theirs.filter((c) => c.due && c.due < today);
  const nextTheirs = theirs.filter((c) => c.due && c.due >= today).sort((a, b) => a.due!.localeCompare(b.due!))[0];
  const comLine = !theirs.length ? "Nothing owed to you" : lateTheirs.length ? `${lateTheirs.length} late` : nextTheirs ? `Next: ${clip(nextTheirs.who || nextTheirs.what, 22)}, ${dayWord(nextTheirs.due!, today)}` : `${theirs.length} with no date`;

  // ---------- done today: so you can see what's finished ----------
  const since = new Date(Date.parse(clockIso()) - 36 * 3600_000).toISOString();
  const onToday = (iso: string | null) => !!iso && new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(iso)) === today;
  const done: Dashboard["done"] = [
    ...(db.prepare("SELECT title, completed_at AS at FROM tasks WHERE deleted = 0 AND status = 'done' AND completed_at >= ?").all(since) as { title: string; at: string }[]).map((r) => ({ kind: "task" as const, ...r })),
    ...(db.prepare("SELECT title, done_at AS at FROM reminders WHERE status = 'done' AND task_id IS NULL AND done_at >= ?").all(since) as { title: string; at: string }[]).map((r) => ({ kind: "reminder" as const, ...r })),
    ...(db.prepare("SELECT direction, what, who, done_at AS at FROM commitments WHERE status = 'done' AND done_at >= ? AND (direction = 'theirs' OR task_id IS NULL)").all(since) as { direction: string; what: string; who: string; at: string }[]).map((r) => ({
      kind: "commitment" as const,
      title: r.direction === "mine" ? `${clip(r.what, 80)}${r.who ? ` for ${r.who}` : ""}` : `${r.who || "Someone"}: ${clip(r.what, 80)} (received)`,
      at: r.at,
    })),
  ]
    .filter((d) => onToday(d.at))
    .sort((a, b) => b.at.localeCompare(a.at));

  const doneTasks = done.filter((d) => d.kind === "task").length;
  const shown = items.slice(0, 12);
  const soon = left.find((m) => mins(m.start) - nowMin <= 45);
  const meetingLine = soon
    ? soon.start <= now.time
      ? `${soon.title} is on now, until ${h12(soon.end)}.`
      : `${soon.title} starts in ${mins(soon.start) - nowMin} min.`
    : left[0]
      ? `Your next meeting is at ${h12(left[0].start)}.`
      : "";
  const asks = items.length;
  const summary = [
    next ? (prio.length === 1 ? "One thing to do next" : `${prio.length} things on today's list`) : "",
    asks ? `${asks === 1 ? "one thing needs" : `${asks} things need`} your attention` : "",
  ]
    .filter(Boolean)
    .map((x, i) => (i === 0 ? cap(x) : x))
    .join(", ");
  const summaryText = [summary ? `${summary}.` : meetingLine ? "Nothing pressing." : "Nothing pressing. Your day is clear.", meetingLine].filter(Boolean).join(" ");
  // Simpler Home: Home is where you DECIDE; Today is where you DO. The list holds only what hasn't been decided yet
  // (incoming email, drafts, approvals, open promises, clashes). Tasks and reminders are counted in the briefing and
  // live on Today, so nothing is shown twice.
  const focus = items.slice(0, 12);
  const plannedOnToday = forToday.length;
  const nf = items.length;
  const ringing = rems.filter((r) => r.status === "due").length;
  const briefing = [
    forToday.length
      ? `You have ${plural(forToday.length, "task")} today${overdue.length ? `, ${overdue.length} overdue` : ""}${ringing ? `, and ${plural(ringing, "reminder")} ringing` : ""}.`
      : overdue.length
        ? `${plural(overdue.length, "task")} overdue.`
        : "No tasks planned for today.",
    meetingLine,
    nf ? `${nf === 1 ? "One thing below needs" : `${nf} things below need`} your decision.` : "Nothing is waiting for a decision.",
    done.length ? `You've finished ${done.length === 1 ? "one thing" : `${done.length} things`} today.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  lastItems = [...prio, ...items];
  const amap = itemAreas(db);
  for (const i of lastItems) {
    i.area = areaOf(db, i.id, i.sender, amap, i.title);
    if (!i.area && i.kind === "email") i.suggestedArea = suggestedArea(db, i.id);
  }
  const sums = areaSummaries(db, tz, today, items.filter((i) => i.kind === "email"));
  return {
    items: lastItems,
    value: {
      summary: summaryText,
      next,
      tiles: {
        tasks: { count: forToday.length, line: [forToday.length || !doneTasks ? tasksLine : "All done for today", doneTasks ? `${doneTasks} done` : ""].filter(Boolean).join(" · "), alert: overdue.length > 0 },
        schedule: { count: left.length, line: schedLine, alert: !!clash },
        reminders: { count: remToday.length, line: remLine, alert: dueRems > 0 },
        commitments: { count: theirs.length, line: comLine, alert: lateTheirs.length > 0 },
      },
      attention: shown,
      areas: sums.areas,
      noArea: sums.none,
      done,
      more: Math.max(0, items.length - shown.length),
      moreToday: Math.max(0, prio.length - 1),
      focus,
      briefing,
      plannedOnToday,
      unsorted,
      notes,
      gmail,
      cleared: off.size,
      at: new Date().toISOString(),
    },
  };
}

// ---------- acting on an item ----------

/**
 * One action from Home or chat. "handled": you dealt with it (an email; it stays off Home until a new message);
 * "hide": off Home only, nothing else changes; "done": completes the task or your promise (and what goes with it);
 * "received": something you were waiting for arrived; "not_important": off Home, and after three from the same
 * sender Nikki offers to ignore them (never on her own).
 */
export type HomeUndo = { kind: "restore" | "reopen_task" | "reopen_commitment" | "remove_task" | "unignore"; id: string };
export function actOnHome(db: DB, tz: string, item: Pick<HomeItem, "id"> & Partial<HomeItem>, action: "handled" | "hide" | "done" | "received" | "not_important" | "task" | "later", date?: string | null): { text: string; undo?: HomeUndo; offer?: { sender: string; count: number } } {
  const id = item.id;
  const [kind, ref = ""] = id.includes(":") ? [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)] : [id, ""];
  const label = item.title || id;
  const sigNow = (): string => {
    if (item.sig !== undefined) return item.sig;
    if (kind === "task") {
      const t = db.prepare("SELECT deadline, planned_date FROM tasks WHERE id = ?").get(ref) as { deadline: string | null; planned_date: string | null } | undefined;
      return t ? taskSig(t) : "";
    }
    if (kind === "commitment") return getCommitment(db, ref)?.due ?? "";
    if (kind === "email") return `${clockIso()}|`; // everything up to now counts as seen
    if (kind === "reminder") return (db.prepare("SELECT remind_at FROM reminders WHERE id = ?").get(ref) as { remind_at: string } | undefined)?.remind_at ?? "";
    if (kind === "drafts") return String(listDrafts(db).filter((d) => d.status === "draft").length);
    return "";
  };
  const today = localNow(tz).date;
  const dayText = (d: string) => (d === today ? "today" : d === addDays(today, 1) ? "tomorrow" : dayWord(d, today));
  if (action === "later") {
    // Off Home until the day you pick (sooner if a new email arrives in that conversation). Nothing else changes.
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= today) throw new UserFacingError("Pick a day after today.", 400, "invalid");
    clearFromHome(db, id, `later:${date}`, sigNow(), label);
    return { text: `I'll show it again ${dayText(date)}: ${clip(label, 60)}.${kind === "email" ? " Nothing changed in Gmail." : ""}`, undo: { kind: "restore", id } };
  }
  if (action === "task") {
    // An email becomes a task on the day you pick (or with no day). The email leaves Home: the task stands for it.
    if (kind !== "email") throw new UserFacingError("That can't be made into a task.", 400, "invalid");
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today)) throw new UserFacingError("Pick today or a later day.", 400, "invalid");
    const title = clip(item.tag === "Needs reply" ? `Reply to ${label}` : label, 160);
    const t = createTask(db, { title, type: "action", status: "open", plannedDate: date ?? null, notes: item.link ? `From email: ${item.link}` : "From email.", source: "nikki" } as never);
    // The task starts in the email's area (the one you set, or the one you gave that sender).
    const fromArea = areaOf(db, id, item.sender);
    if (fromArea) setItemArea(db, `task:${t.id}`, fromArea);
    alignTaskReminders(db, tz, t.id);
    // Linked like the tasks the inbox review makes: the email page, Today and Home all know this task is that email.
    const tg = item.target as { accountId?: string; threadId?: string } | undefined;
    if (tg?.accountId && tg.threadId) {
      const at = clockIso();
      db.prepare(
        "INSERT INTO inbox_findings (id, account_id, thread_id, kind, what, who, due, due_firm, confidence, why, evidence, subject, sender, sender_email, link, fingerprint, important, status, task_id, commitment_id, change_note, created_at, updated_at) VALUES (?, ?, ?, 'action', ?, '', NULL, 0, 'high', 'You added it to your tasks from Home', '', ?, ?, ?, ?, ?, 0, 'kept', ?, NULL, NULL, ?, ?)",
      ).run(newId("f"), tg.accountId, tg.threadId, title, clip(label, 200), clip(label.split(":")[0] ?? "", 120), item.sender ?? null, item.link ?? null, `home:${t.id}`, t.id, at, at);
    }
    clearFromHome(db, id, "task", sigNow(), label);
    return { text: `Added to your tasks${date ? ` for ${dayText(date)}` : " (no day yet)"}: ${clip(title, 60)}. Nothing changed in Gmail.`, undo: { kind: "remove_task", id: `${t.id}|${id}` } };
  }
  if (action === "handled" || action === "hide" || action === "not_important") {
    clearFromHome(db, id, action === "hide" ? "hidden" : action, sigNow(), label);
    let offer: { sender: string; count: number } | undefined;
    let ignored: string | null = null;
    if (action === "not_important" && kind === "email") {
      // Remembered: this sender is left out of Home, briefings and alerts from now on (Email → Senders, with Undo).
      const sender = (item.sender ?? "").toLowerCase();
      if (sender && !listPreferences(db).some((p) => p.kind === "ignore" && p.value === normalisePrefValue(sender))) {
        addPreference(db, "ignore", sender, "Added when you marked an email from them not important");
        ignored = sender;
      }
    }
    const what = action === "handled" ? "Marked as handled" : action === "hide" ? "Removed from Home" : "Marked not important";
    const keep = action === "hide" && (kind === "task" || kind === "commitment") ? ` It's still in your ${kind === "task" ? "tasks" : "commitments"}.` : kind === "email" ? " Nothing changed in Gmail." : "";
    const remembered = ignored ? ` I'll stop showing emails from ${ignored}. You can change this under Email → Senders.` : "";
    return { text: `${what}: ${clip(label, 60)}.${keep}${remembered}`, undo: ignored ? { kind: "unignore", id: `${id}|${ignored}` } : { kind: "restore", id }, offer };
  }
  if (action === "done" && kind === "task") {
    const t = getTask(db, ref);
    if (!t) throw new UserFacingError("That task no longer exists.", 404, "not_found");
    if (t.status !== "done") setTaskFields(db, ref, { status: "done" }, { tz, viewer: { clientId: null, prevSeenAt: null } });
    return { text: `Done: ${clip(t.title, 60)}.`, undo: { kind: "reopen_task", id: ref } };
  }
  if ((action === "done" || action === "received") && kind === "commitment") {
    const c = getCommitment(db, ref);
    if (!c) throw new UserFacingError("That commitment no longer exists.", 404, "not_found");
    if (c.taskId && action === "done" && getTask(db, c.taskId)?.status === "open") setTaskFields(db, c.taskId, { status: "done" }, { tz, viewer: { clientId: null, prevSeenAt: null } });
    if (getCommitment(db, ref)?.status === "open") setCommitmentStatus(db, ref, "done");
    return { text: action === "received" ? `Marked received: ${clip(c.what, 60)}.` : `Done: ${clip(c.what, 60)}.`, undo: { kind: "reopen_commitment", id: ref } };
  }
  if (action === "done" && kind === "reminder") {
    db.prepare("UPDATE reminders SET status = 'done', done_at = ? WHERE id = ? AND status IN ('pending','due')").run(clockIso(), ref);
    return { text: `Done: ${clip(label, 60)}.` };
  }
  throw new UserFacingError("That can't be done for this item.", 400, "invalid");
}

export function undoHome(db: DB, tz: string, u: HomeUndo) {
  if (u.kind === "restore") restoreToHome(db, u.id);
  else if (u.kind === "unignore") {
    const cut = u.id.lastIndexOf("|");
    restoreToHome(db, u.id.slice(0, cut));
    const value = normalisePrefValue(u.id.slice(cut + 1));
    const pref = listPreferences(db).find((p) => p.kind === "ignore" && p.value === value);
    if (pref) removePreference(db, pref.id);
  } else if (u.kind === "remove_task") {
    const [taskId, itemId] = [u.id.slice(0, u.id.indexOf("|")), u.id.slice(u.id.indexOf("|") + 1)];
    deleteTask(db, taskId);
    cancelForDeletedTask(db, taskId);
    restoreToHome(db, itemId);
  }
  else if (u.kind === "reopen_task") setTaskFields(db, u.id, { status: "open" }, { tz, viewer: { clientId: null, prevSeenAt: null } });
  else setCommitmentStatus(db, u.id, "open");
}

/** For chat: Home's current items, short, so "I've checked the security alerts" can be matched to them. */
export function homeFacts(): { id: string; what: string; tag: string }[] {
  return lastItems.slice(0, 20).map((i) => ({ id: i.id, what: i.title, tag: i.tag }));
}

export type { Commitment };
