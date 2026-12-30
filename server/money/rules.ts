import { clockIso, createTask, deleteTask, getSetting, newId, setSetting, type DB } from "../db.js";
import { setItemArea } from "../areas.js";
import { logActivity } from "../system/activity.js";
import type { GoalStatusView, MoneySuggestion, NextPlanDraft, WeekReview } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { addDaysIso, monthActuals, reconciledCash, type SafeResult } from "./calc.js";
import { bankAnsweredOn, getLivingMonthly, getMoratorium, listCards, listAccounts, listEntries, listOccurrences, listSnapshots, nextMonth } from "./ledger.js";
import { getPlanMeta, syncPlanWindow, type PlanMeta } from "./plan.js";
import { monthEnd } from "./health.js";

/**
 * When something changes, Nikki adds the plan's next steps to your task list herself, in the right area (owner
 * decision, 21 Dec 2026: no accept step). Remove any you don't want, like any task. Each event adds its steps once,
 * and a step that is still open on your list is never added again. Nikki never acts outside the app on her own. Lines in a rule that are Nikki's own work ("reforecast",
 * "keep ... out of cash") are done by the calculator, not handed to you as tasks.
 *
 * Also here: the weekly review (Sundays), closing a month (actuals vs the locked baseline), and the draft of the next
 * 30 days once the current plan has two weeks left.
 */

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

/**
 * Plain wording for each rule's next steps (owner request, 21 Dec 2026: the plan file's shorthand, like "Track missing
 * papers", wasn't clear). A rule without wording here uses the plan file's own lines.
 */
const PLAIN: Record<string, string[]> = {
  "BANK-APPROVED": ["Write down the relief's start and end dates, the interest and the next EMI date", "Set a reminder a month before the EMI starts again"],
  "BANK-PENDING": ["Call the bank about the EMI relief and ask for their answer in writing", "Ask the bank which papers they still need from you, and send them"],
  "BANK-DENIED": ["Talk to the bank (and an adviser) urgently about paying the EMI", "Pause any spending that can wait, and rethink the timing of the move"],
  "CARD-REGISTER": ["Set a reminder for each card's minimum payment", "Before paying extra on any card, compare their interest rates"],
  "CASH-SHORTFALL": ["Decide which spending can wait until your next income", "If a bill can't be covered, call that lender before it's due"],
  "JOB-INTERVIEW": ["Prepare for the interview", "Research the company and the role"],
  "JOB-OFFER": ["Compare the offer: take-home pay, costs and joining date"],
  "COACH-CHANGE": ["Decide the next step with this client, and check you still have the hours"],
  "PROPERTY-OFFER": ["Check the buyer can pay and that your ownership papers are in order", "Get an estimate of what you'd receive after the loan is paid off"],
  "MOVE-GAP": ["Recheck how much of the move fund is ready after other bills", "Talk through the move timing with your family"],
  "PROPERTY-REVIEW": ["Review the property sale plan and the backup plan for repaying the loan"],
};
const NIKKI_DOES = /^(reforecast|retain|keep|recalculate readiness|surface)/i;

const AREA_FOR_GOAL: Record<string, string> = { COACH: "fitness", AVAGAMA: "avagama" };
const areaFor = (goalId: string | null) => (goalId ? AREA_FOR_GOAL[goalId.split("-").pop() ?? ""] ?? "personal" : "personal");

function ruleOf(meta: PlanMeta | null, ruleId: string): { goalId: string | null; propose: string[] } {
  const r = (meta?.rules ?? []).find((x) => x.rule_id === ruleId) as { goal_id?: string | null; propose?: string[] } | undefined;
  const propose = (PLAIN[ruleId] ?? (r?.propose ?? []).filter((p) => !NIKKI_DOES.test(p.trim()))).slice(0, 3);
  return { goalId: r?.goal_id ?? null, propose };
}

/** Records an event once and proposes its rule's next steps. Returns how many new suggestions were made. */
export function raiseEvent(db: DB, ruleId: string, eventKey: string, today: string, why: string, when?: string): number {
  const key = `${ruleId}:${eventKey}`;
  const fresh = db.prepare("INSERT OR IGNORE INTO fin_events (id, rule_id, event_key, note, date, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(newId("fev"), ruleId, key, why.slice(0, 300), today, clockIso()).changes;
  if (!fresh) return 0;
  const meta = getPlanMeta(db);
  const { goalId, propose } = ruleOf(meta, ruleId);
  let n = 0;
  propose.forEach((title, i) => {
    // Already on your list and not done? Don't add it twice.
    const open = db.prepare("SELECT 1 FROM fin_suggestions s JOIN tasks t ON t.id = s.task_id WHERE s.title = ? AND s.status = 'added' AND t.deleted = 0 AND t.status != 'done'").get(title);
    if (open) return;
    const id = newId("fsg");
    const added = db
      .prepare("INSERT OR IGNORE INTO fin_suggestions (id, rule_id, dedupe_key, title, why, area, goal_id, planned_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)")
      .run(id, ruleId, `${key}:${i}`, title.slice(0, 200), why.slice(0, 300), areaFor(goalId), goalId, when ?? today, clockIso()).changes;
    if (added && acceptSuggestion(db, id, today)) n++;
  });
  logActivity(db, "system", "money.event", null, { rule: ruleId });
  return n;
}

/** What Nikki added to your list in the last 7 days because something changed (shown on the Money page). */
export function listSuggestions(db: DB, today?: string): MoneySuggestion[] {
  const since = today ? addDaysIso(today, -7) : "0000";
  return (db.prepare("SELECT s.*, t.status AS tstatus, t.deleted AS tdel, t.planned_date AS tday FROM fin_suggestions s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.status = 'added' AND substr(s.created_at, 1, 10) >= ? ORDER BY s.created_at DESC, s.dedupe_key").all(since) as { id: string; rule_id: string; title: string; why: string; area: string | null; goal_id: string | null; planned_date: string | null; task_id: string | null; tstatus: string | null; tdel: number | null; tday: string | null }[])
    .filter((r) => r.task_id && !r.tdel)
    .map((r) => ({ id: r.id, rule: r.rule_id, title: r.title, why: r.why, area: r.area, goalId: r.goal_id, date: r.tday ?? r.planned_date, taskId: r.task_id, done: r.tstatus === "done" }));
}

/** Makes the step an ordinary task on its day, in its area. */
export function acceptSuggestion(db: DB, id: string, today: string, date?: string) {
  const s = db.prepare("SELECT * FROM fin_suggestions WHERE id = ? AND status = 'proposed'").get(id) as { id: string; title: string; why: string; area: string | null; goal_id: string | null; planned_date: string | null } | undefined;
  if (!s) return null;
  const meta = getPlanMeta(db);
  const goal = s.goal_id ? (db.prepare("SELECT name FROM fin_goals WHERE id = ?").get(s.goal_id) as { name: string } | undefined)?.name : null;
  const task = createTask(db, {
    title: s.title,
    notes: [`Why: ${s.why}`, goal ? `Goal: ${goal}` : "", "Added by Nikki from your plan's follow-up rules. Remove it if you don't need it."].filter(Boolean).join("\n"),
    priority: "high",
    plannedDate: date ?? (s.planned_date && s.planned_date > today ? s.planned_date : today),
    projectId: meta ? `pj_${meta.planId.toLowerCase()}` : null,
    source: "nikki",
  });
  if (s.area) setItemArea(db, `task:${task.id}`, s.area);
  db.prepare("UPDATE fin_suggestions SET status = 'added', task_id = ?, decided_at = ? WHERE id = ?").run(task.id, clockIso(), id);
  return task;
}

export function dismissSuggestion(db: DB, id: string) {
  return db.prepare("UPDATE fin_suggestions SET status = 'dismissed', decided_at = ? WHERE id = ? AND status = 'proposed'").run(clockIso(), id).changes > 0;
}

/** You didn't want a step Nikki added: its task goes (like deleting any task) and it isn't added again for that event. */
export function removeAdded(db: DB, id: string) {
  const s = db.prepare("SELECT task_id FROM fin_suggestions WHERE id = ? AND status = 'added'").get(id) as { task_id: string | null } | undefined;
  if (!s) return false;
  if (s.task_id) deleteTask(db, s.task_id);
  db.prepare("UPDATE fin_suggestions SET status = 'removed', decided_at = ? WHERE id = ?").run(clockIso(), id);
  return true;
}

/** Things you mention in chat that the plan has a rule for. Returns the rule, or null. */
export function chatEvent(text: string): { rule: string; why: string } | null {
  const t = text.toLowerCase();
  if (/\b(remind me|add (a )?task|todo)\b/.test(t)) return null;
  if (/\b(got|have|received|scheduled|invited (to|for))\b.{0,30}\binterview\b|\binterview (on|at|with|tomorrow|next)\b/.test(t)) return { rule: "JOB-INTERVIEW", why: "You mentioned an interview." };
  if (/\b(job|employment) offer\b|\boffer letter\b|\b(got|received) (an|the|a) offer\b(?!.{0,20}(property|flat|house|plot))/.test(t)) return { rule: "JOB-OFFER", why: "You mentioned a job offer." };
  if (/\b(buyer|offer)\b.{0,40}\b(property|flat|house|plot|land)\b|\b(property|flat|house|plot|land)\b.{0,40}\b(buyer|offer)\b/.test(t)) return { rule: "PROPERTY-OFFER", why: "You mentioned a property offer or buyer." };
  if (/\b(new|another|lost|losing|cancell?ed|renew(ed|al)?|stopp?ed)\b.{0,20}\b(client|student|trainee)s?\b|\b(client|student)s?\b.{0,20}\b(left|quit|cancell?ed|renewed|joined|signed up)\b/.test(t)) return { rule: "COACH-CHANGE", why: "You mentioned a change with a coaching client." };
  if (/\b(move|relocation|moving)\b.{0,40}\b(cost|costs|deposit|rent|advance|budget)\b/.test(t)) return { rule: "MOVE-GAP", why: "You mentioned the move's costs." };
  return null;
}

// ---------- weekly review ----------

export const weekStart = (d: string) => addDaysIso(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Shown from Sunday (and until you mark it done): cash change this week, bills in the next 7 days, goals, 3 priorities. */
/**
 * A goal with no evidence yet: name its next step in the plan instead of a vague "needs an update" (owner's review,
 * 27 Dec: "what does this mean?").
 */
function goalNextStep(db: DB, goalId: string, name: string): string {
  const row = db.prepare("SELECT title, planned_date FROM plan_items WHERE status IN ('planned', 'scheduled') AND goal_ids LIKE ? ORDER BY planned_date LIMIT 1").get(`%"${goalId}"%`) as { title: string; planned_date: string | null } | undefined;
  if (!row) return `${name} (a goal in your plan): no progress recorded yet.`;
  const when = row.planned_date ? ` (${new Date(`${row.planned_date}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })})` : "";
  return `${name} (a goal in your plan): no progress yet. Next step: “${row.title.replace(/\.$/, "")}”${when}. Ticking it in Tasks counts as progress.`;
}

export function weekReview(db: DB, today: string, goals: GoalStatusView[]): WeekReview | null {
  const meta = getPlanMeta(db);
  if (!meta) return null;
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  const sunday = dow === 0 ? today : addDaysIso(weekStart(today), -1);
  if (addDaysIso(sunday, 2) < today) return null; // Sunday to Tuesday
  if (getSetting(db, "fin_week_reviewed") === sunday) return null;
  const accounts = listAccounts(db);
  const snaps = listSnapshots(db);
  const entries = listEntries(db);
  const now = reconciledCash(accounts, snaps, entries, today);
  const before = reconciledCash(accounts, snaps.filter((s) => s.asOfDate <= addDaysIso(sunday, -7)), entries.filter((e) => e.date <= addDaysIso(sunday, -7)), addDaysIso(sunday, -7));
  const bills = listOccurrences(db)
    .filter((d) => d.status === "open" && d.direction === "out" && d.dueDate && d.dueDate >= today && d.dueDate <= addDaysIso(today, 7))
    .map((d) => ({ title: d.title, amount: (d.amount ?? 0) - d.paid, date: d.dueDate! }));
  const bad = goals.filter((g) => ["off_track", "at_risk", "unknown", "blocked"].includes(g.status));
  const order = ["off_track", "blocked", "at_risk", "unknown"];
  bad.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  return {
    sunday,
    cashNow: now.amount,
    // Only a real comparison: a week-ago figure from a balance more than 3 days older than that day says nothing.
    cashWeekAgo: before.ageDays !== null && before.ageDays <= 3 ? before.amount : null,
    bills,
    goals: goals.map((g) => ({ name: g.name, status: g.status })),
    vsPlan: vsPlan(db, today, entries),
    priorities: bad.slice(0, 3).map((g) => (g.line.trim() ? `${g.name}: ${g.line}` : goalNextStep(db, g.id, g.name))),
  };
}

/**
 * The weekly review against the plan (27 Dec, Pothen: "does the weekly review show if I am on par with the plan and if
 * we can take an extra step to achieve it earlier or save more"). Everyday spending so far this month against the
 * plan's allowance for the same number of days; when under, the saving and where it would help most.
 */
function vsPlan(db: DB, today: string, entries: { kind: string; date: string; amount: number; category: string; dueId?: string | null }[]): string[] {
  const monthly = getLivingMonthly(db);
  if (!monthly) return [];
  const month = today.slice(0, 7);
  const dayNo = Number(today.slice(8, 10));
  const [y, m] = month.split("-").map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const allowed = Math.round((monthly * dayNo) / days);
  const spent = entries.filter((e) => e.kind === "expense" && e.category !== "subscriptions" && !e.dueId && e.date.startsWith(month) && e.date <= today).reduce((a, e) => a + e.amount, 0);
  const r = (p: number) => `₹${Math.round(p / 100).toLocaleString("en-IN")}`;
  if (spent > allowed) return [`Everyday spending this month: ${r(spent)}, which is ${r(spent - allowed)} more than your plan allows by today (${r(allowed)}). Holding back the rest of the month keeps the plan on track.`];
  const under = allowed - spent;
  const lines = [`Everyday spending this month: ${r(spent)}, within your plan's ${r(allowed)} for these ${dayNo} days. You're on track.`];
  if (under >= 100000) {
    const card = listCards(db).filter((c) => (c.owed ?? 0) > 0).sort((a, b) => (b.apr ?? -1) - (a.apr ?? -1) || (a.owed ?? 0) - (b.owed ?? 0))[0];
    lines.push(`Extra step: you're ${r(under)} under. Paying that${card ? ` towards ${card.name}` : " into savings"} now gets you ahead of the plan instead of spending it later.`);
  }
  if (spent === 0) return ["No everyday spending told to Nikki this month yet, so she can't compare it with your plan. Tell her each spend as you go."];
  return lines;
}

export function markWeekReviewed(db: DB, sunday: string) {
  setSetting(db, "fin_week_reviewed", sunday);
}

// ---------- month close ----------

/** The month that should be closed now (the last month, if the plan covers it and it isn't closed yet). */
export function monthToClose(db: DB, today: string): string | null {
  const meta = getPlanMeta(db);
  if (!meta) return null;
  const last = addDaysIso(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
  if (last < meta.start.slice(0, 7)) return null;
  if (db.prepare("SELECT 1 FROM fin_month_close WHERE month = ?").get(last)) return null;
  return last;
}

/** Closes a month: income, spending and debt paid from your entries; closing cash from your balance at month end. */
export function closeMonth(db: DB, month: string, closingPaise?: number) {
  const end = monthEnd(month);
  const entries = listEntries(db).filter((e) => e.date <= end);
  const a = monthActuals(entries, month);
  let closing = closingPaise;
  let source = "you";
  if (closing === undefined) {
    const c = reconciledCash(listAccounts(db), listSnapshots(db).filter((s) => s.asOfDate <= end), entries, end);
    if (c.amount === null) return null;
    closing = c.amount;
    source = `balance of ${c.asOfDate}`;
  }
  db.prepare(
    "INSERT INTO fin_month_close (month, income_paise, spend_paise, debt_paid_paise, closing_paise, closing_source, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(month) DO UPDATE SET income_paise = excluded.income_paise, spend_paise = excluded.spend_paise, debt_paid_paise = excluded.debt_paid_paise, closing_paise = excluded.closing_paise, closing_source = excluded.closing_source, closed_at = excluded.closed_at",
  ).run(month, a.income, a.spend, a.debtPaid, closing, source, clockIso());
  logActivity(db, "user", "money.month_closed", null, { month });
  return { month, income: a.income, spend: a.spend, debtPaid: a.debtPaid, closing };
}

export function listClosedMonths(db: DB) {
  return (db.prepare("SELECT * FROM fin_month_close ORDER BY month").all() as { month: string; income_paise: number; spend_paise: number; debt_paid_paise: number; closing_paise: number }[]).map((r) => ({
    month: r.month,
    income: r.income_paise,
    spend: r.spend_paise,
    debtPaid: r.debt_paid_paise,
    closing: r.closing_paise,
  }));
}

// ---------- the next 30 days ----------

const DRAFT_KEY = "fin_next_plan";

/** Two weeks before the plan ends, Nikki drafts the next 30 days from where things stand. Nothing is added until you approve. */
export function nextPlanDraft(db: DB, today: string, goals: GoalStatusView[]): NextPlanDraft | null {
  const meta = getPlanMeta(db);
  if (!meta || today < addDaysIso(meta.end, -14)) return null;
  const from = addDaysIso(meta.end, 1);
  const to = addDaysIso(meta.end, 30);
  const saved = getSetting(db, DRAFT_KEY);
  if (saved) {
    const d = JSON.parse(saved) as NextPlanDraft;
    if (d.from === from) return d.status === "proposed" ? d : null;
  }
  const items: NextPlanDraft["items"] = [];
  const dates = (n: number) => Array.from({ length: n }, (_x, i) => addDaysIso(from, i));
  // 1. Coaching sessions continue on the weekdays they ran.
  const sessions = db.prepare("SELECT planned_date, goal_ids FROM plan_items WHERE item_class = 'session' AND planned_date IS NOT NULL").all() as { planned_date: string; goal_ids: string }[];
  const wd = new Map<number, number>();
  for (const s of sessions) wd.set(new Date(`${s.planned_date}T00:00:00Z`).getUTCDay(), (wd.get(new Date(`${s.planned_date}T00:00:00Z`).getUTCDay()) ?? 0) + 1);
  const keep = [...wd.entries()].filter(([, n]) => n >= Math.max(2, sessions.length / 10)).map(([d]) => d);
  const coachGoal = (JSON.parse(sessions[0]?.goal_ids ?? "[]") as string[])[0] ?? null;
  for (const d of dates(30)) if (keep.includes(new Date(`${d}T00:00:00Z`).getUTCDay())) items.push({ date: d, title: "Coaching session (provisional)", area: "fitness", goalId: coachGoal, session: true });
  // 2. Weekly money review on Sundays, month close on the 1st.
  for (const d of dates(30)) {
    if (new Date(`${d}T00:00:00Z`).getUTCDay() === 0) items.push({ date: d, title: "Weekly money review", area: "personal", goalId: null, session: false });
    if (d.endsWith("-01")) items.push({ date: d, title: `Close ${monthName(addDaysIso(d, -1).slice(0, 7))}: confirm your month-end balance`, area: "personal", goalId: null, session: false });
  }
  // 3. Unfinished plan steps carry over to the first days.
  // Only steps already past their day: the rest still happen inside the current plan.
  const open = db.prepare("SELECT p.title, p.area, p.goal_ids FROM plan_items p LEFT JOIN tasks t ON t.id = p.task_id WHERE p.item_class != 'session' AND p.status IN ('planned', 'scheduled') AND (t.status IS NULL OR t.status != 'done') AND p.planned_date < ? ORDER BY p.planned_date").all(today) as { title: string; area: string | null; goal_ids: string }[];
  open.slice(0, 10).forEach((o, i) => items.push({ date: addDaysIso(from, Math.floor(i / 2)), title: `Finish: ${o.title.split(/(?<=\.)\s+/)[0].replace(/\.$/, "")}`, area: o.area ?? "personal", goalId: (JSON.parse(o.goal_ids) as string[])[0] ?? null, session: false }));
  // 4. One next step for each goal that isn't on track.
  goals
    .filter((g) => !["on_track", "ahead", "achieved"].includes(g.status))
    .forEach((g, i) => {
      const m = g.milestones?.find((x) => x.status === g.status) ?? g.milestones?.find((x) => x.status !== "achieved");
      items.push({ date: addDaysIso(from, 2 + i * 2), title: `${g.name}: ${m ? m.metric : "next step"}`, area: areaFor(g.id), goalId: g.id, session: false });
    });
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const draft: NextPlanDraft = { from, to, status: "proposed", items, made: today };
  setSetting(db, DRAFT_KEY, JSON.stringify(draft));
  return draft;
}

/** You approved: the next 30 days join the plan (same rules: 14 days ahead on your task list), and the plan runs on. */
export function approveNextPlan(db: DB, today: string) {
  const meta = getPlanMeta(db);
  const raw = getSetting(db, DRAFT_KEY);
  if (!meta || !raw) return 0;
  const d = JSON.parse(raw) as NextPlanDraft;
  if (d.status !== "proposed") return 0;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO plan_items (id, plan_id, day, planned_date, baseline_date, deadline, title, workstream, expected_outcome, estimate_minutes, priority, item_class, goal_ids, approval_gate, area, reason, dedupe_key, parent_event_id, status, created_at, updated_at)
     VALUES (?, ?, NULL, ?, NULL, NULL, ?, ?, '', ?, 'high', ?, ?, 'direct user', ?, ?, ?, NULL, 'planned', ?, ?)`,
  );
  let n = 0;
  db.transaction(() => {
    d.items.forEach((it, i) => {
      const id = `${meta.planId}-N${it.date.replace(/-/g, "")}-${i}`;
      n += ins.run(id, meta.planId, it.date, it.title, it.session ? "Existing coaching" : "Next 30 days", it.session ? 60 : 30, it.session ? "session" : "seeded", JSON.stringify(it.goalId ? [it.goalId] : []), it.area, "Added by the next 30-day plan you approved.", `next:${id}`, clockIso(), clockIso()).changes;
    });
    setSetting(db, "recovery_plan", JSON.stringify({ ...meta, end: d.to }));
    setSetting(db, DRAFT_KEY, JSON.stringify({ ...d, status: "approved" }));
  })();
  syncPlanWindow(db, today, true);
  logActivity(db, "user", "money.next_plan_approved", null, { items: n });
  return n;
}

export function skipNextPlan(db: DB) {
  const raw = getSetting(db, DRAFT_KEY);
  if (!raw) return;
  setSetting(db, DRAFT_KEY, JSON.stringify({ ...(JSON.parse(raw) as NextPlanDraft), status: "skipped" }));
}

// ---------- events Nikki notices herself ----------

/** Checks for rule events from your records (bank answer, shortfall, card register, property review date). */
export function noticeEvents(db: DB, today: string, safe: SafeResult, goals: GoalStatusView[]): number {
  const meta = getPlanMeta(db);
  if (!meta) return 0;
  let n = 0;
  const m = getMoratorium(db);
  const answered = bankAnsweredOn(db);
  if (m.status === "approved" && m.written) n += raiseEvent(db, "BANK-APPROVED", `written:${m.from ?? answered ?? today}`, today, "The bank approved the relief in writing.");
  if (m.status === "denied") n += raiseEvent(db, "BANK-DENIED", answered ?? today, today, "The bank refused the relief.");
  // Still waiting on the bank: add follow-ups only when nothing about the bank is already open on your list (the plan's
  // own bank step usually is), so the same job never shows twice.
  const bankTaskOpen = (db.prepare("SELECT title FROM tasks WHERE deleted = 0 AND status != 'done'").all() as { title: string }[]).some((t) => /\b(bank|lender|moratorium|emi)\b/i.test(t.title));
  if ((m.status === "pending" || (m.status === "approved" && !m.written)) && answered && !bankTaskOpen) n += raiseEvent(db, "BANK-PENDING", weekStart(today), today, "The bank hasn't confirmed the EMI relief in writing yet.");
  // A shortfall is shown as a number with plain words on Money and in the morning note; it no longer adds vague tasks
  // ("decide which spending can wait"), which Pothen found meaningless (21 Dec).
  if (false && safe.known && safe.shortfall > 0) n += raiseEvent(db, "CASH-SHORTFALL", today.slice(0, 7), today, `Your cash didn't cover your bills before ${day(safe.horizonEnd)} (see Where you stand).`);
  const card = goals.flatMap((g) => g.milestones ?? []).find((x) => /^DEBT-02$/.test(x.id));
  if (card?.verified) n += raiseEvent(db, "CARD-REGISTER", "verified", today, "You confirmed your card details.");
  for (const r of meta.rules ?? []) {
    const dt = /(\d{4}-\d{2}-\d{2})/.exec(r.event)?.[1];
    if (dt && today >= addDaysIso(dt, -7) && today <= addDaysIso(dt, 14)) n += raiseEvent(db, r.rule_id, dt, today, `The plan's review date is ${day(dt)}.`, dt);
  }
  return n;
}

export const _test = { ruleOf, areaFor, nextMonth };

/**
 * One-time tidy-up (21 Dec 2026): suggestions waiting for a tap become tasks with plain wording (no accept step any
 * more), duplicates go, and the plan's reserve stops counting as money already set aside until you say so.
 */
/** Once: removes the vague cash-shortfall steps added earlier, unless you already finished them. */
export function moneyTidyV3(db: DB, today: string) {
  if (getSetting(db, "fin_tidy_v3")) return;
  for (const r of db.prepare("SELECT s.id FROM fin_suggestions s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.rule_id = 'CASH-SHORTFALL' AND s.status = 'added' AND IFNULL(t.status, '') != 'done'").all() as { id: string }[]) removeAdded(db, r.id);
  setSetting(db, "fin_tidy_v3", today);
}

export function moneyTidyV2(db: DB, today: string) {
  if (getSetting(db, "fin_tidy_v2")) return;
  db.transaction(() => {
    const waiting = db.prepare("SELECT DISTINCT substr(dedupe_key, 1, length(dedupe_key) - 2) AS ev FROM fin_suggestions WHERE status = 'proposed'").all() as { ev: string }[];
    db.prepare("DELETE FROM fin_suggestions WHERE status = 'proposed'").run();
    for (const w of waiting) if (!db.prepare("SELECT 1 FROM fin_suggestions WHERE dedupe_key LIKE ?").get(`${w.ev}:%`)) db.prepare("DELETE FROM fin_events WHERE event_key = ?").run(w.ev);
    db.prepare("UPDATE fin_earmarks SET status = 'target' WHERE id LIKE 'plan:%:reserve' AND status = 'active' AND updated_at = created_at").run();
    setSetting(db, "fin_tidy_v2", today);
  })();
}
