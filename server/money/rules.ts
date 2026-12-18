import { clockIso, createTask, getSetting, newId, setSetting, type DB } from "../db.js";
import { setItemArea } from "../areas.js";
import { logActivity } from "../system/activity.js";
import type { GoalStatusView, MoneySuggestion, NextPlanDraft, WeekReview } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { addDaysIso, monthActuals, reconciledCash, type SafeResult } from "./calc.js";
import { bankAnsweredOn, getMoratorium, listAccounts, listEntries, listOccurrences, listSnapshots, nextMonth } from "./ledger.js";
import { getPlanMeta, syncPlanWindow, type PlanMeta } from "./plan.js";
import { monthEnd } from "./health.js";

/**
 * When something changes, Nikki proposes the next steps (from the plan's follow-up rules) as suggestions you accept
 * with a tap (it becomes an ordinary task in the right area) or dismiss. Each event proposes once: the same event never
 * proposes twice. Nikki never acts outside the app on her own. Lines in a rule that are Nikki's own work ("reforecast",
 * "keep ... out of cash") are done by the calculator, not handed to you as tasks.
 *
 * Also here: the weekly review (Sundays), closing a month (actuals vs the locked baseline), and the draft of the next
 * 30 days once the current plan has two weeks left.
 */

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

/** Generic wording used when a plan file has no rule text of its own. */
const DEFAULT_PROPOSALS: Record<string, string[]> = {
  "BANK-APPROVED": ["Note the relief's start and end dates, interest and the next EMI date", "Set a reminder a month before the EMI restarts"],
  "BANK-PENDING": ["Follow up with the bank on the relief request", "Check which papers the bank still needs"],
  "BANK-DENIED": ["Talk to the bank and an adviser about the EMI urgently", "Review spending you can pause, and the timing of the move"],
  "CARD-REGISTER": ["Set reminders for each card's minimum payment", "Compare card interest rates before paying extra on any card"],
  "CASH-SHORTFALL": ["Look at which spending can wait until the next income", "Ask the bank or an adviser about the bills you can't cover"],
  "JOB-INTERVIEW": ["Prepare for the interview", "Research the company and the role"],
  "JOB-OFFER": ["Compare the offer: take-home pay, costs and joining date"],
  "COACH-CHANGE": ["Decide the next step with this client and check your hours"],
  "PROPERTY-OFFER": ["Check the buyer's funding and the ownership papers", "Get an estimate of what you'd receive after the loan is paid off"],
  "MOVE-GAP": ["Recheck how ready the move fund is after other bills", "Talk through the move timing with your family"],
  "PROPERTY-REVIEW": ["Review the property sale plan and the backup repayment plan"],
};
const NIKKI_DOES = /^(reforecast|retain|keep|recalculate readiness|surface)/i;

const AREA_FOR_GOAL: Record<string, string> = { COACH: "fitness", AVAGAMA: "avagama" };
const areaFor = (goalId: string | null) => (goalId ? AREA_FOR_GOAL[goalId.split("-").pop() ?? ""] ?? "personal" : "personal");

function ruleOf(meta: PlanMeta | null, ruleId: string): { goalId: string | null; propose: string[] } {
  const r = (meta?.rules ?? []).find((x) => x.rule_id === ruleId) as { goal_id?: string | null; propose?: string[] } | undefined;
  const propose = (r?.propose?.length ? r.propose : DEFAULT_PROPOSALS[ruleId] ?? []).filter((p) => !NIKKI_DOES.test(p.trim()));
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
    n += db
      .prepare("INSERT OR IGNORE INTO fin_suggestions (id, rule_id, dedupe_key, title, why, area, goal_id, planned_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)")
      .run(newId("fsg"), ruleId, `${key}:${i}`, title.slice(0, 200), why.slice(0, 300), areaFor(goalId), goalId, when ?? today, clockIso()).changes;
  });
  logActivity(db, "system", "money.event", null, { rule: ruleId });
  return n;
}

export function listSuggestions(db: DB): MoneySuggestion[] {
  return (db.prepare("SELECT * FROM fin_suggestions WHERE status = 'proposed' ORDER BY created_at, dedupe_key").all() as { id: string; rule_id: string; title: string; why: string; area: string | null; goal_id: string | null; planned_date: string | null }[]).map((r) => ({
    id: r.id,
    rule: r.rule_id,
    title: r.title,
    why: r.why,
    area: r.area,
    goalId: r.goal_id,
    date: r.planned_date,
  }));
}

/** You accepted: it becomes an ordinary task on its day, in its area. */
export function acceptSuggestion(db: DB, id: string, today: string, date?: string) {
  const s = db.prepare("SELECT * FROM fin_suggestions WHERE id = ? AND status = 'proposed'").get(id) as { id: string; title: string; why: string; area: string | null; goal_id: string | null; planned_date: string | null } | undefined;
  if (!s) return null;
  const meta = getPlanMeta(db);
  const goal = s.goal_id ? (db.prepare("SELECT name FROM fin_goals WHERE id = ?").get(s.goal_id) as { name: string } | undefined)?.name : null;
  const task = createTask(db, {
    title: s.title,
    notes: [s.why, goal ? `Goal: ${goal}` : "", "Suggested by Nikki from your plan's follow-up rules."].filter(Boolean).join("\n"),
    priority: "high",
    plannedDate: date ?? (s.planned_date && s.planned_date > today ? s.planned_date : today),
    projectId: meta ? `pj_${meta.planId.toLowerCase()}` : null,
    source: "nikki",
  });
  if (s.area) setItemArea(db, `task:${task.id}`, s.area);
  db.prepare("UPDATE fin_suggestions SET status = 'accepted', task_id = ?, decided_at = ? WHERE id = ?").run(task.id, clockIso(), id);
  return task;
}

export function dismissSuggestion(db: DB, id: string) {
  return db.prepare("UPDATE fin_suggestions SET status = 'dismissed', decided_at = ? WHERE id = ? AND status = 'proposed'").run(clockIso(), id).changes > 0;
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
    cashWeekAgo: before.amount,
    bills,
    goals: goals.map((g) => ({ name: g.name, status: g.status })),
    priorities: bad.slice(0, 3).map((g) => `${g.name}: ${g.line}`),
  };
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
  if ((m.status === "pending" || (m.status === "approved" && !m.written)) && answered) n += raiseEvent(db, "BANK-PENDING", weekStart(today), today, "Still no written answer from the bank.");
  if (safe.known && safe.shortfall > 0) n += raiseEvent(db, "CASH-SHORTFALL", today.slice(0, 7), today, `You're ${rupees(safe.shortfall)} short of covering bills before ${day(safe.horizonEnd)}.`);
  const card = goals.flatMap((g) => g.milestones ?? []).find((x) => /^DEBT-02$/.test(x.id));
  if (card?.verified) n += raiseEvent(db, "CARD-REGISTER", "verified", today, "You confirmed your card details.");
  for (const r of meta.rules ?? []) {
    const dt = /(\d{4}-\d{2}-\d{2})/.exec(r.event)?.[1];
    if (dt && today >= addDaysIso(dt, -7) && today <= addDaysIso(dt, 14)) n += raiseEvent(db, r.rule_id, dt, today, `The plan's review date is ${day(dt)}.`, dt);
  }
  return n;
}

export const _test = { ruleOf, areaFor, nextMonth };
