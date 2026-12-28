import { clockIso, type DB } from "../db.js";
import type { GoalStatus, GoalStatusView, MilestoneView } from "../../shared/types.js";
import { rupees } from "./amount.js";
import { addDaysIso, monthActuals, reliefCovers, type CashResult, type Moratorium, type SafeResult } from "./calc.js";
import { getLivingMonthly, listEarmarks, listEntries, listOccurrences } from "./ledger.js";
import { getPlanMeta, type PlanMeta } from "./plan.js";

/**
 * Goal checks: each goal's milestones are judged from evidence (your balances, entries, the bank's answer, numbers you
 * gave, plan tasks done or late), never from tasks ticked alone. A goal takes its worst milestone's status: critical
 * risks are never averaged away. "Unknown" is never green. Before the plan starts, targets show as "upcoming".
 * All of this is plain code: the same inputs always give the same answer, and nothing here calls the AI.
 */

interface Contract {
  milestone_id: string;
  metric: string;
  unit: string;
  target: unknown;
  target_date: string | null;
  direction?: string;
  evidence_required?: string;
  checkpoints?: { date: string; target: unknown }[];
}

/** Severity order: worst first (from the plan's goal-health policy). */
const SEVERITY: GoalStatus[] = ["off_track", "blocked", "unknown", "at_risk", "upcoming", "on_track", "ahead", "achieved"];
const worst = (a: GoalStatus[]) => (a.length ? SEVERITY.find((s) => a.includes(s))! : "unknown");

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
/** Last day of a month "YYYY-MM". */
export function monthEnd(m: string) {
  const [y, mo] = m.split("-").map(Number);
  return addDaysIso(mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, "0")}-01`, -1);
}

export interface HealthInput {
  today: string;
  cash: CashResult;
  safe: SafeResult;
  moratorium: Moratorium;
}

/** What you told Nikki for a milestone: a number (count or paise) or "verified". */
export function milestoneValues(db: DB): Map<string, { value: { n?: number; verified?: boolean }; asOf: string; note: string }> {
  const rows = db.prepare("SELECT id, value, as_of, note FROM fin_milestones").all() as { id: string; value: string; as_of: string; note: string }[];
  return new Map(rows.map((r) => [r.id, { value: JSON.parse(r.value), asOf: r.as_of, note: r.note }]));
}

export function setMilestone(db: DB, goalId: string, id: string, value: { n?: number; verified?: boolean }, today: string, note = "") {
  db.prepare(
    "INSERT INTO fin_milestones (id, goal_id, value, as_of, note, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value, as_of = excluded.as_of, note = excluded.note, updated_at = excluded.updated_at",
  ).run(id, goalId, JSON.stringify(value), today, note.slice(0, 200), clockIso());
}

/** Month-end cash Nikki expects: cash now + income still to come this month − bills still due − living costs left. */
export function monthEndForecast(db: DB, today: string, cash: number, moratorium: Moratorium, emiDue: boolean) {
  const m = today.slice(0, 7);
  const end = monthEnd(m);
  let inc = 0;
  let out = 0;
  for (const d of listOccurrences(db)) {
    if (d.status !== "open" || d.amount === null) continue;
    if (d.dueDate ? d.dueDate < today || d.dueDate > end : d.month !== m) continue;
    const left = d.amount - d.paid;
    if (d.direction === "in") inc += left;
    else if (d.condition === "moratorium" && !emiDue && (moratorium.status === "approved" ? reliefCovers(moratorium, d.dueDate ?? end) : true)) continue;
    else out += left;
  }
  const daysLeft = Math.max(0, Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) + 1);
  const daysIn = Number(end.slice(8));
  const living = Math.round((getLivingMonthly(db) * daysLeft) / daysIn);
  return Math.round((cash + inc - out - living) / 100) * 100; // whole rupees: a forecast is never exact to the paisa
}

function closedMonths(db: DB) {
  return db.prepare("SELECT month, income_paise AS income, closing_paise AS closing FROM fin_month_close ORDER BY month").all() as { month: string; income: number; closing: number }[];
}

/** Plan tasks for a goal that are past their day and not done (an overdue critical one is off track). */
function lateItems(db: DB, goalId: string, today: string) {
  const rows = db
    .prepare("SELECT p.title, p.priority, p.planned_date, t.status AS tstatus, t.deleted AS tdel FROM plan_items p LEFT JOIN tasks t ON t.id = p.task_id WHERE p.goal_ids LIKE ? AND p.planned_date < ? AND p.status != 'cancelled'")
    .all(`%"${goalId}"%`, today) as { title: string; priority: string; planned_date: string; tstatus: string | null; tdel: number | null }[];
  return rows.filter((r) => r.tstatus !== "done" && !r.tdel && r.tstatus !== null);
}

type Kind = "relief" | "closing" | "income" | "reserve" | "coverage" | "hours" | "move" | "salary" | "count" | "verified";

/** What a milestone measures, read from its words and unit (so any plan file with the same shape works). */
export function kindOf(goalId: string, c: Contract): Kind {
  const m = c.metric.toLowerCase();
  const u = (c.unit ?? "").toLowerCase();
  const money = /inr|₹|rupee/.test(u);
  if (/debt$/i.test(goalId) && /written|terms|relief|moratorium/.test(m)) return "relief";
  if (c.direction === "at_most" || /hours?/.test(u)) return "hours";
  if (money && /closing/.test(m)) return "closing";
  // A money range (savings for a move) is checked before the reserve, even when its name mentions the reserve.
  if (money && (Array.isArray(c.target) || /move|relocation/.test(m))) return "move";
  if (money && /reserve/.test(m)) return "reserve";
  if (/coverage/.test(m)) return "coverage";
  if (money && /salary|payroll/.test(m)) return "salary";
  if (money && /income/.test(m) && (c.checkpoints ?? []).some((x) => /^\d{4}-\d{2}$/.test(x.date))) return "income";
  if (u !== "verified" && !money && typeof c.target === "number") return "count";
  return "verified";
}

const pct = (a: number, b: number) => (b > 0 ? a / b : 1);

function judge(db: DB, meta: PlanMeta | null, goalId: string, c: Contract, h: HealthInput, values: ReturnType<typeof milestoneValues>): MilestoneView {
  const { today, cash, safe, moratorium } = h;
  const started = meta ? today >= meta.start : false;
  const mv = values.get(c.milestone_id);
  const base = { id: c.milestone_id, metric: c.metric, evidence: c.evidence_required ?? "", targetDate: c.target_date, value: mv?.value.n ?? null, verified: !!mv?.value.verified, asOf: mv?.asOf ?? null };
  const out = (status: GoalStatus, line: string, input: MilestoneView["input"] = null): MilestoneView => ({ ...base, status, line, input });
  const kind = kindOf(goalId, c);

  // Loan relief: from the bank's answer.
  if (kind === "relief") {
    if (moratorium.status === "approved" && moratorium.written) return out("achieved", `Written relief${moratorium.until ? ` until ${day(moratorium.until)}` : ""}.`);
    if (moratorium.status === "denied") return out("off_track", "Relief refused: the full EMI is due. Talk to the bank and an adviser now.");
    if (moratorium.status === "approved") return out("at_risk", "Approved, but not in writing yet. Get the written terms and the next EMI date.");
    return out("at_risk", "Written EMI relief not confirmed yet. Follow up with the bank.");
  }
  const cashKnown = cash.amount !== null && !cash.stale;
  const noCash = cash.amount === null ? "Needs your current balance." : `Your balance is ${cash.ageDays} days old. Tell Nikki today's balance.`;

  if (kind === "closing") {
    const cps = (c.checkpoints ?? []).filter((x) => typeof x.target === "number");
    const cp = cps.find((x) => x.date === today.slice(0, 7));
    const closed = closedMonths(db);
    const lastClosed = [...closed].reverse().find((x) => cps.some((p) => p.date === x.month));
    if (!cashKnown) return out("unknown", noCash);
    if (!cp) {
      if (!started) return out("upcoming", `First check: end of ${monthName(cps[0]?.date ?? today.slice(0, 7))}, ${rupees(Math.round(Number(cps[0]?.target ?? 0) * 100))} in hand.`);
      return lastClosed ? out(lastClosed.closing >= Math.round(Number(cps.find((p) => p.date === lastClosed.month)!.target) * 100) ? "on_track" : "off_track", `${monthName(lastClosed.month)} closed at ${rupees(lastClosed.closing)}.`) : out("unknown", "No target for this month.");
    }
    if (!cashKnown) return out("unknown", noCash);
    const target = Math.round(Number(cp.target) * 100);
    const expected = monthEndForecast(db, today, cash.amount!, moratorium, false);
    const downside = moratorium.status === "approved" && moratorium.written ? expected : monthEndForecast(db, today, cash.amount!, moratorium, true);
    const gap = expected - target;
    const line = `Month end: about ${rupees(Math.max(0, expected))} expected vs ${rupees(target)} target${downside < expected ? ` (${rupees(Math.max(0, downside))} if the EMI is due)` : ""}.`;
    if (gap < 0 && pct(expected, target) < 0.9) return out("off_track", line);
    if (gap < 0 || downside < target) return out("at_risk", line);
    return out(expected >= target * 1.1 ? "ahead" : "on_track", line);
  }
  if (kind === "income") {
    const cps = (c.checkpoints ?? []).filter((x) => typeof x.target === "number");
    const closed = closedMonths(db).filter((x) => cps.some((p) => p.date === x.month));
    const m = today.slice(0, 7);
    const cur = cps.find((x) => x.date === m);
    const sofar = monthActuals(listEntries(db), m).income;
    const curLine = cur ? `${monthName(m)} so far: ${rupees(sofar)} of ${rupees(Math.round(Number(cur.target) * 100))}.` : "";
    const last = closed[closed.length - 1];
    if (last) {
      const t = Math.round(Number(cps.find((p) => p.date === last.month)!.target) * 100);
      const s: GoalStatus = last.income >= t ? "on_track" : pct(last.income, t) >= 0.9 ? "at_risk" : "off_track";
      return out(s, `${monthName(last.month)}: ${rupees(last.income)} in vs ${rupees(t)} target. ${curLine}`.trim());
    }
    return out("upcoming", curLine || `First check: end of ${monthName(cps[0]?.date ?? m)}.`);
  }
  if (kind === "reserve") {
    const target = Math.round(Number(c.target) * 100);
    const reserve = listEarmarks(db).filter((e) => /reserve/i.test(e.name)).reduce((a, e) => a + e.amount, 0);
    if (!cashKnown) return out("unknown", noCash, "amount");
    if (reserve >= target && cash.amount! >= reserve) return out("achieved", `${rupees(reserve)} set aside and covered by your cash.`, "amount");
    if (!reserve) return out(started ? "at_risk" : "upcoming", `Nothing set aside yet; the plan builds ${rupees(target)}. Tell Nikki when you put money aside.`, "amount");
    return out("at_risk", `${rupees(Math.min(reserve, cash.amount!))} of ${rupees(target)} set aside.`, "amount");
  }
  if (kind === "coverage") {
    if (!cashKnown) return out("unknown", noCash);
    return safe.shortfall > 0 ? out("at_risk", `${rupees(safe.shortfall)} short of covering everything before ${day(safe.horizonEnd)}.`) : out(started ? "on_track" : "upcoming", "Your income covers the bills Nikki knows about.");
  }
  if (kind === "hours") {
    const cap = Number(c.target) || 15;
    const mon = addDaysIso(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    const mins = (db.prepare("SELECT COALESCE(SUM(t.estimate_minutes), 0) AS m FROM plan_items p JOIN tasks t ON t.id = p.task_id WHERE t.deleted = 0 AND t.planned_date BETWEEN ? AND ?").get(mon, addDaysIso(mon, 6)) as { m: number }).m;
    const hrs = Math.round(mins / 6) / 10;
    if (!started) return out("upcoming", `Plan work this week: ${hrs} of ${cap} hours.`);
    return out(hrs > cap ? "at_risk" : "on_track", `Plan work this week: ${hrs} of ${cap} hours${hrs > cap ? ". Move something to protect your rest." : "."}`);
  }
  if (kind === "move") {
    const lo = Math.round(Number(Array.isArray(c.target) ? c.target[0] : c.target) * 100);
    if (!cashKnown) return out("unknown", noCash);
    const free = cash.amount! - listEarmarks(db).filter((e) => !/move|relocat/i.test(e.name)).reduce((a, e) => a + e.amount, 0) - (safe.lines.filter((l) => !/living|set aside/i.test(l.label)).reduce((a, l) => a + l.amount, 0));
    return out(free >= lo ? "on_track" : started ? "upcoming" : "upcoming", `${rupees(Math.max(0, free))} free towards the move (needs ${rupees(lo)} or more before committing).`);
  }
  if (kind === "salary") {
    const target = Math.round(Number(c.target) * 100);
    const sal = [...listEntries(db)].reverse().find((e) => e.kind === "receipt" && e.category === "salary");
    if (sal && sal.amount >= target) return out("achieved", `Salary received: ${rupees(sal.amount)}.`);
    if (c.target_date && today > c.target_date) return out("off_track", `Target ${rupees(target)} a month by ${day(c.target_date)}${sal ? `; last salary ${rupees(sal.amount)}` : ""}.`);
    return out("upcoming", `Target ${rupees(target)} a month${c.target_date ? ` by ${day(c.target_date)}` : ""}${sal ? `; last salary ${rupees(sal.amount)}` : ""}.`);
  }

  // Counts you keep up to date (applications, clients).
  if (kind === "count") {
    const n = mv?.value.n ?? null;
    const cps = (c.checkpoints ?? []).filter((x) => typeof x.target === "number").map((x) => ({ date: x.date.length === 7 ? monthEnd(x.date) : x.date, target: Number(x.target) }));
    if (c.target_date) cps.push({ date: c.target_date, target: Number(c.target) });
    cps.sort((a, b) => (a.date < b.date ? -1 : 1));
    const passed = [...cps].reverse().find((x) => x.date <= today);
    const next = cps.find((x) => x.date > today);
    const nextLine = next ? ` Next: ${next.target} by ${day(next.date)}.` : "";
    if (!passed && !c.target_date && cps.length === 0) {
      if (n === null) return out(started ? "unknown" : "upcoming", `Tell Nikki how many (target ${c.target}).`, "count");
      return out(n >= Number(c.target) ? "on_track" : "at_risk", `${n} of ${c.target}.`, "count");
    }
    if (!passed) return out(n !== null && next && n >= next.target ? "ahead" : "upcoming", `${n ?? 0} so far.${nextLine}`, "count");
    if (n === null) return out("unknown", `Target was ${passed.target} by ${day(passed.date)}. How many so far?`, "count");
    if (n >= Number(c.target)) return out("achieved", `${n}: target reached.`, "count");
    const s: GoalStatus = n >= passed.target ? (next && n >= next.target ? "ahead" : "on_track") : n >= passed.target * 0.7 ? "at_risk" : "off_track";
    return out(s, `${n} of ${passed.target} due by ${day(passed.date)}.${nextLine}`, "count");
  }

  // Things you confirm with evidence ("verified").
  if (mv?.value.verified) return out("achieved", `Done${mv.asOf ? ` (${day(mv.asOf)})` : ""}.`, "verified");
  if (c.target_date && today > c.target_date) return out("off_track", `Was due ${day(c.target_date)}. Needs: ${c.evidence_required ?? "evidence"}.`, "verified");
  if (c.target_date && addDaysIso(today, 3) >= c.target_date && started) return out("at_risk", `Due ${day(c.target_date)}. Needs: ${c.evidence_required ?? "evidence"}.`, "verified");
  return out("upcoming", `${c.target_date ? `Due ${day(c.target_date)}. ` : ""}Mark it done when you have: ${c.evidence_required ?? "the evidence"}.`, "verified");
}

/** Every goal with its milestones, judged now. */
export function evaluateGoals(db: DB, h: HealthInput): GoalStatusView[] {
  const meta = getPlanMeta(db);
  const values = milestoneValues(db);
  const rows = db.prepare("SELECT id, name, contract FROM fin_goals ORDER BY position").all() as { id: string; name: string; contract: string }[];
  return rows.map((g) => {
    const parsed = JSON.parse(g.contract) as { metric_contracts?: Contract[] };
    const ms = (parsed.metric_contracts ?? []).map((c) => judge(db, meta, g.id, c, h, values));
    const late = lateItems(db, g.id, h.today);
    let status = worst(ms.map((m) => m.status).filter((s) => s !== "achieved"));
    if (ms.length && ms.every((m) => m.status === "achieved")) status = "achieved";
    let line = ms.find((m) => m.status === status)?.line ?? "";
    if (late.length) {
      const critical = late.some((l) => l.priority === "critical");
      const s: GoalStatus = critical ? "off_track" : "at_risk";
      if (SEVERITY.indexOf(s) < SEVERITY.indexOf(status)) {
        status = s;
        line = `${late.length} plan step${late.length > 1 ? "s" : ""} past ${late.length > 1 ? "their" : "its"} day: ${late[0].title.split(/[.;]/)[0]}.`;
      }
    }
    return { id: g.id, name: g.name, status, line, milestones: ms };
  });
}

/** Saves today's statuses and returns the goals whose status got worse or better since the last check. */
export function recordStatuses(db: DB, goals: GoalStatusView[], today: string): { goal: GoalStatusView; from: GoalStatus | null; worse: boolean }[] {
  const changes: { goal: GoalStatusView; from: GoalStatus | null; worse: boolean }[] = [];
  for (const g of goals) {
    const prev = db.prepare("SELECT status FROM fin_goal_status WHERE goal_id = ?").get(g.id) as { status: GoalStatus } | undefined;
    if (prev?.status === g.status) continue;
    db.prepare("INSERT INTO fin_goal_status (goal_id, status, line, as_of, previous) VALUES (?, ?, ?, ?, ?) ON CONFLICT(goal_id) DO UPDATE SET status = excluded.status, line = excluded.line, as_of = excluded.as_of, previous = excluded.previous").run(g.id, g.status, g.line, today, prev?.status ?? null);
    if (prev) changes.push({ goal: g, from: prev.status, worse: SEVERITY.indexOf(g.status) < SEVERITY.indexOf(prev.status) });
  }
  return changes;
}

export const _test = { monthEnd, worst };
