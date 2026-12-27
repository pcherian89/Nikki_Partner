import { z } from "zod";
import { clockIso, createTask, getSetting, getTask, newId, setSetting, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { setItemArea } from "../areas.js";
import { logActivity } from "../system/activity.js";
import { addDaysIso, rollBaseline } from "./calc.js";
import { addDueTemplate, ensureOccurrences, getLivingMonthly, getMoratorium, setEarmark, setLivingMonthly, setMoratorium } from "./ledger.js";
import { PAISE } from "./amount.js";

/**
 * Loading a plan file (the "integrated seed") into Nikki, and keeping the next 14 days of it on your task list.
 *
 * - The file is checked and summarised first (dry run). Nothing is saved until you confirm.
 * - Loading again never duplicates: items, goals and bills have stable ids; ones already loaded keep their history.
 * - No actual balance is ever taken from a plan file: planning figures are planning figures.
 * - Each plan item becomes an ordinary Nikki task 14 days before its day, linked to the plan's project and its area.
 */

export const WINDOW_DAYS = 14;

const SeedTask = z.object({
  task_id: z.string().min(3).max(60),
  day: z.number().int().nullable().optional(),
  planned_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  workstream: z.string().max(80).default(""),
  task: z.string().min(3).max(600),
  expected_outcome: z.string().max(400).default(""),
  estimated_minutes: z.number().int().min(0).max(1440).nullable().optional(),
  priority: z.string().max(20).default("high"),
  status: z.string().max(30).default("planned"),
  approval_gate: z.string().max(200).default(""),
  task_class: z.string().max(40).default("seeded"),
  goal_ids: z.array(z.string().max(40)).default([]),
  parent_event_id: z.string().max(80).nullable().optional(),
});
const SeedGoal = z.object({ goal_id: z.string().min(2).max(40), name: z.string().min(2).max(120) }).passthrough();
const BaselineMonthIn = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    target_usable_income_inr: z.number(),
    living_inr: z.number(),
    card_minimums_inr: z.number(),
    conditional_loan_payment_inr: z.number(),
    one_time_move_inr: z.number(),
    target_closing_cash_inr: z.number(),
  })
  .passthrough();
export const Seed = z
  .object({
    schema_version: z.string().max(40).optional(),
    project_name: z.string().min(2).max(120),
    plan_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    plan_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    timezone: z.string().max(60).optional(),
    schedule_constraints: z.record(z.string(), z.unknown()).default({}),
    tasks: z.array(SeedTask).min(1).max(500),
    goals: z.array(SeedGoal).max(40).default([]),
    finance: z
      .object({
        actuals_at_import: z.object({ account_snapshots: z.array(z.unknown()).default([]), entries: z.array(z.unknown()).default([]) }).passthrough().optional(),
        planning_inputs: z.record(z.string(), z.unknown()).default({}),
        baseline: z.object({ conditional_on: z.string().optional(), months: z.array(BaselineMonthIn).max(24).default([]) }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    adaptive_rule_templates: z.array(z.object({ rule_id: z.string(), event: z.string() }).passthrough()).default([]),
    adaptive_policy: z.record(z.string(), z.unknown()).default({}),
    goal_health_policy: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();
export type SeedFile = z.infer<typeof Seed>;

export function parseSeed(raw: unknown): SeedFile {
  const r = Seed.safeParse(raw);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new UserFacingError(`That file isn't a plan file Nikki can read (${first.path.join(".") || "file"}: ${first.message}).`, 400, "plan_invalid");
  }
  const ids = new Set<string>();
  for (const t of r.data.tasks) {
    if (ids.has(t.task_id)) throw new UserFacingError(`The plan file lists ${t.task_id} twice.`, 400, "plan_invalid");
    ids.add(t.task_id);
  }
  return r.data;
}

/** The plan's short id: the common prefix of its item ids ("FR27-D01-MAIN" → "FR27"). */
export function planIdOf(seed: SeedFile): string {
  const first = seed.tasks[0].task_id.split("-")[0];
  return /^[A-Za-z0-9]{2,12}$/.test(first) && seed.tasks.every((t) => t.task_id.startsWith(`${first}-`)) ? first : "PLAN";
}

/** Each plan item's area, from its workstream's first word: debt, money, family, career and property are Personal. */
export function areaForWorkstream(ws: string): string {
  const first = ws.split("/")[0].trim().toLowerCase();
  if (first.includes("coaching")) return "fitness";
  if (first.startsWith("avagama")) return "avagama";
  if (first.startsWith("revivo")) return "revivo";
  if (first.startsWith("sutherland")) return "sutherland";
  return "personal";
}

const isSession = (t: { task_class: string; task_id: string }) => /recurring|session/i.test(t.task_class) || /-LIVE$/.test(t.task_id);

export interface PlanSummary {
  planId: string;
  name: string;
  start: string;
  end: string;
  items: number;
  dailyActions: number;
  sessions: number;
  goals: number;
  rules: number;
  baselineMonths: number;
  baselineAddsUp: boolean;
  baselineProblems: string[];
  actualsInFile: number;
  alreadyLoaded: number;
  newItems: number;
  firstWindow: number;
  broughtForward: string[];
}

const inr = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * PAISE) : null);

export function summarise(db: DB, seed: SeedFile, today: string): PlanSummary {
  const planId = planIdOf(seed);
  const existing = new Set((db.prepare("SELECT id FROM plan_items WHERE plan_id = ?").all(planId) as { id: string }[]).map((r) => r.id));
  const months = seed.finance?.baseline?.months ?? [];
  const rolled = rollBaseline(
    0,
    months.map((m) => ({ month: m.month, income: inr(m.target_usable_income_inr)!, living: inr(m.living_inr)!, cards: inr(m.card_minimums_inr)!, loan: inr(m.conditional_loan_payment_inr)!, move: inr(m.one_time_move_inr)! })),
  );
  const problems = rolled.filter((r, i) => r.closing !== inr(months[i].target_closing_cash_inr)).map((r) => `${r.month}: file says ₹${months.find((m) => m.month === r.month)!.target_closing_cash_inr}, inputs give ₹${r.closing / PAISE}`);
  const actuals = (seed.finance?.actuals_at_import?.account_snapshots.length ?? 0) + (seed.finance?.actuals_at_import?.entries.length ?? 0);
  const horizon = addDaysIso(today, WINDOW_DAYS - 1);
  return {
    planId,
    name: seed.project_name,
    start: seed.plan_start,
    end: seed.plan_end,
    items: seed.tasks.length,
    dailyActions: seed.tasks.filter((t) => !isSession(t)).length,
    sessions: seed.tasks.filter(isSession).length,
    goals: seed.goals.length,
    rules: seed.adaptive_rule_templates.length,
    baselineMonths: months.length,
    baselineAddsUp: problems.length === 0,
    baselineProblems: problems,
    actualsInFile: actuals,
    alreadyLoaded: seed.tasks.filter((t) => existing.has(t.task_id)).length,
    newItems: seed.tasks.filter((t) => !existing.has(t.task_id)).length,
    firstWindow: seed.tasks.filter((t) => bringForward(t, seed.plan_start, today) <= horizon).length,
    broughtForward: seed.tasks.filter((t) => bringForward(t, seed.plan_start, today) !== t.planned_date).map((t) => t.task_id),
  };
}

/**
 * The plan's most urgent debt step (day 1, critical) is done now, not when the plan starts: the brief says to confirm
 * the bank's written terms and next EMI date before January. Everything else keeps its day.
 */
function bringForward(t: { planned_date: string; priority: string; workstream: string; day?: number | null }, start: string, today: string): string {
  if (today < start && t.day === 1 && t.priority === "critical" && /^debt/i.test(t.workstream) && t.planned_date > today) return today;
  return t.planned_date;
}

/** Loads (or reconciles) the plan. Returns the summary of what was there before and what was added. */
export function loadPlan(db: DB, seed: SeedFile, today: string): PlanSummary & { projectId: string; tasksCreated: number } {
  const summary = summarise(db, seed, today);
  if (summary.actualsInFile > 0) throw new UserFacingError("This plan file contains actual balances or transactions. Nikki only takes your actual money from you directly, so please remove them from the file first.", 400, "plan_actuals");
  const planId = summary.planId;
  const now = clockIso();
  const out = db.transaction(() => {
    // The plan's details (dates, protected hours, rules and policies) kept as written.
    const meta = {
      planId,
      name: seed.project_name,
      start: seed.plan_start,
      end: seed.plan_end,
      timezone: seed.timezone ?? null,
      constraints: seed.schedule_constraints,
      rules: seed.adaptive_rule_templates,
      adaptivePolicy: seed.adaptive_policy,
      goalHealthPolicy: seed.goal_health_policy,
      planningInputs: seed.finance?.planning_inputs ?? {},
      schemaVersion: seed.schema_version ?? null,
      loadedAt: getPlanMeta(db)?.loadedAt ?? now,
      reloadedAt: now,
    };
    setSetting(db, "recovery_plan", JSON.stringify(meta));

    // One project groups the plan's tasks (no milestones: goals carry the measurable targets).
    const projectId = `pj_${planId.toLowerCase()}`;
    if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
      db.prepare("INSERT INTO projects (id, title, goal, target_date, status, assumptions, dependencies, source, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, '[]', 'user', ?, ?)").run(
        projectId,
        seed.project_name,
        "Financial recovery and growth: debt resolved, stable cash, higher income, funded family move.",
        seed.plan_end,
        JSON.stringify([seed.finance?.baseline?.conditional_on ?? "Planning figures, not actuals."].filter(Boolean)),
        now,
        now,
      );
    }

    // Goals: the contract as written. The baseline copy is kept from the first load and never changed.
    seed.goals.forEach((g, i) => {
      const contract = JSON.stringify(g);
      const cur = db.prepare("SELECT 1 FROM fin_goals WHERE id = ?").get(g.goal_id);
      if (cur) db.prepare("UPDATE fin_goals SET name = ?, position = ?, contract = ?, updated_at = ? WHERE id = ?").run(g.name, i, contract, now, g.goal_id);
      else db.prepare("INSERT INTO fin_goals (id, plan_id, name, position, contract, baseline, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(g.goal_id, planId, g.name, i, contract, contract, now, now);
    });

    // Plan items: new ones added; ones already loaded keep their task, status and any date you changed.
    const ins = db.prepare(
      `INSERT INTO plan_items (id, plan_id, day, planned_date, baseline_date, deadline, title, workstream, expected_outcome, estimate_minutes, priority, item_class, goal_ids, approval_gate, area, reason, dedupe_key, parent_event_id, status, created_at, updated_at)
       VALUES (@id, @plan, @day, @planned, @baseline, @deadline, @title, @ws, @outcome, @est, @priority, @cls, @goals, @gate, @area, @reason, @key, @parent, 'planned', @now, @now)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, expected_outcome = excluded.expected_outcome, approval_gate = excluded.approval_gate, goal_ids = excluded.goal_ids, updated_at = excluded.updated_at`,
    );
    for (const t of seed.tasks) {
      const planned = bringForward(t, seed.plan_start, today);
      ins.run({
        id: t.task_id,
        plan: planId,
        day: t.day ?? null,
        planned,
        baseline: t.planned_date,
        deadline: t.deadline ?? null,
        title: t.task,
        ws: t.workstream,
        outcome: t.expected_outcome,
        est: t.estimated_minutes ?? null,
        priority: t.priority,
        cls: isSession(t) ? "session" : t.task_class,
        goals: JSON.stringify(t.goal_ids),
        gate: t.approval_gate,
        area: areaForWorkstream(t.workstream),
        reason: planned !== t.planned_date ? "Brought forward: the plan says to confirm the bank's written terms now, not in January." : "",
        key: `seed:${t.task_id}`,
        parent: t.parent_event_id ?? null,
        now,
      });
    }

    // The baseline forecast: saved once and locked.
    const months = seed.finance?.baseline?.months ?? [];
    if (months.length && !db.prepare("SELECT 1 FROM fin_forecasts WHERE id = ?").get(`baseline:${planId}`)) {
      db.prepare("INSERT INTO fin_forecasts (id, kind, as_of, data, reason, locked, created_at) VALUES (?, 'baseline', ?, ?, ?, 1, ?)").run(
        `baseline:${planId}`,
        seed.plan_start,
        JSON.stringify({ conditionalOn: seed.finance?.baseline?.conditional_on ?? "", months }),
        "Original plan baseline. Never edited.",
        now,
      );
    }

    // Known repeating bills and income, as planning figures (dates unknown until you tell Nikki).
    const pi = seed.finance?.planning_inputs ?? {};
    const tpl = (key: string, d: Omit<Parameters<typeof addDueTemplate>[1], "id">) => addDueTemplate(db, { id: `plan:${planId}:${key}`, ...d, origin: "plan" });
    const emi = inr(pi.education_emi_inr);
    if (emi) tpl("emi", { direction: "out", title: "Education loan EMI", category: "loan", essential: true, amount: emi, dayOfMonth: null, confirmed: false, condition: "moratorium" });
    const cards = inr(pi.credit_cards_minimum_total_inr);
    if (cards) tpl("cards", { direction: "out", title: "Credit card minimums", category: "card_minimum", essential: true, amount: cards, dayOfMonth: null, confirmed: false });
    const salary = inr(pi.salary_net_inr);
    if (salary) tpl("salary", { direction: "in", title: "Salary", category: "salary", essential: false, amount: salary, dayOfMonth: null, confirmed: false });
    const coaching = inr(pi.existing_coaching_receipts_inr);
    if (coaching) tpl("coaching", { direction: "in", title: "Coaching receipts", category: "coaching", essential: false, amount: coaching, dayOfMonth: null, confirmed: false });
    const living = inr(pi.solo_living_budget_inr);
    if (living && !getLivingMonthly(db)) setLivingMonthly(db, living);
    const reserve = inr(pi.initial_emergency_reserve_inr);
    if (reserve && !db.prepare("SELECT 1 FROM fin_earmarks WHERE id = ?").get(`plan:${planId}:reserve`)) {
      setEarmark(db, { id: `plan:${planId}:reserve`, name: "Emergency reserve", amount: reserve, purpose: "Protected; not for spending.", releaseCondition: "Only for a genuine emergency." });
      // The plan's reserve is a target to build, not money already set aside: it only counts once you say how much
      // you've actually put aside (Goals → Financial stability → Initial emergency reserve).
      db.prepare("UPDATE fin_earmarks SET status = 'target' WHERE id = ?").run(`plan:${planId}:reserve`);
    }
    if (getMoratorium(db).status === "unknown" && typeof pi.moratorium_status === "string" && /request|pending|unconfirmed/i.test(pi.moratorium_status)) {
      setMoratorium(db, { status: "pending", from: null, until: null, written: false });
    }
    ensureOccurrences(db, today);
    return { projectId };
  })();
  const tasksCreated = syncPlanWindow(db, today, true);
  logActivity(db, "user", "plan.loaded", planId, { count: seed.tasks.length });
  return { ...summary, projectId: out.projectId, tasksCreated };
}

export interface PlanMeta {
  planId: string;
  name: string;
  start: string;
  end: string;
  constraints: Record<string, unknown>;
  rules: { rule_id: string; event: string }[];
  planningInputs: Record<string, unknown>;
  loadedAt: string;
}

export function getPlanMeta(db: DB): PlanMeta | null {
  const raw = getSetting(db, "recovery_plan");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PlanMeta;
  } catch {
    return null;
  }
}

interface ItemRow { id: string; plan_id: string; day: number | null; planned_date: string | null; deadline: string | null; title: string; workstream: string; expected_outcome: string; estimate_minutes: number | null; priority: string; item_class: string; goal_ids: string; approval_gate: string; area: string | null; reason: string; task_id: string | null; status: string }

function taskTitle(r: ItemRow): string {
  if (r.item_class === "session") return "Coaching session (provisional)";
  const first = r.title.split(/(?<=\.)\s+/)[0].replace(/\.$/, "");
  return first.length > 140 ? `${first.slice(0, 137)}…` : first;
}

function taskNotes(db: DB, r: ItemRow): string {
  const goals = (JSON.parse(r.goal_ids) as string[]).map((g) => (db.prepare("SELECT name FROM fin_goals WHERE id = ?").get(g) as { name: string } | undefined)?.name ?? g);
  return [
    r.title,
    r.expected_outcome ? `Outcome: ${r.expected_outcome}` : "",
    goals.length ? `Goal: ${goals.join(", ")}` : "",
    r.approval_gate && !/^direct user$/i.test(r.approval_gate) ? `Before acting: ${r.approval_gate}` : "",
    r.reason,
    `Plan item ${r.id}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Puts the plan's next 14 days on your task list (once per day, or right after loading). Each item becomes one ordinary
 * task, linked back to its plan item, so finishing, moving or deleting it works as usual. Never creates a task twice.
 * Also notes what happened to earlier ones (done, or removed by you) so the plan's history stays right.
 */
/**
 * The task is the one copy you edit (27 Dec, one brain): each plan step takes its status and its day from its task on
 * every look, not once a day. Done, deleted or moved on the task list shows on the plan straight away.
 */
export function followPlanTasks(db: DB): void {
  const rows = db.prepare("SELECT p.id, p.status, p.planned_date, t.status AS t_status, t.deleted, t.planned_date AS t_day FROM plan_items p LEFT JOIN tasks t ON t.id = p.task_id WHERE p.task_id IS NOT NULL AND p.status IN ('planned', 'scheduled', 'done', 'cancelled')").all() as { id: string; status: string; planned_date: string | null; t_status: string | null; deleted: number | null; t_day: string | null }[];
  for (const r of rows) {
    const next = r.t_status === null || r.deleted ? "cancelled" : r.t_status === "done" ? "done" : "scheduled";
    const day = r.t_day && next === "scheduled" ? r.t_day : r.planned_date;
    if (next !== r.status || day !== r.planned_date) db.prepare("UPDATE plan_items SET status = ?, planned_date = ?, updated_at = ? WHERE id = ?").run(next, day, clockIso(), r.id);
  }
}

export function syncPlanWindow(db: DB, today: string, force = false): number {
  const meta = getPlanMeta(db);
  if (!meta) return 0;
  followPlanTasks(db);
  if (!force && getSetting(db, "plan_window_day") === today) return 0;
  const horizon = addDaysIso(today, WINDOW_DAYS - 1);
  let created = 0;
  db.transaction(() => {
    // What became of tasks already made.
    for (const r of db.prepare("SELECT id, task_id, status FROM plan_items WHERE task_id IS NOT NULL AND status IN ('planned', 'scheduled')").all() as { id: string; task_id: string; status: string }[]) {
      const t = db.prepare("SELECT status, deleted FROM tasks WHERE id = ?").get(r.task_id) as { status: string; deleted: number } | undefined;
      const next = !t || t.deleted ? "cancelled" : t.status === "done" ? "done" : "scheduled";
      if (next !== r.status) db.prepare("UPDATE plan_items SET status = ?, updated_at = ? WHERE id = ?").run(next, clockIso(), r.id);
    }
    // Plan tasks you haven't done stay in front of you: an open one from an earlier day moves to today, instead of
    // folding into "from earlier" (21 Dec, Pothen: Nikki should give me the plan's tasks). A day you picked yourself
    // in the future is left alone.
    for (const r of db.prepare("SELECT t.id FROM plan_items p JOIN tasks t ON t.id = p.task_id WHERE p.status = 'scheduled' AND t.deleted = 0 AND t.status = 'open' AND t.planned_date IS NOT NULL AND t.planned_date < ?").all(today) as { id: string }[])
      db.prepare("UPDATE tasks SET planned_date = ?, updated_at = ? WHERE id = ?").run(today, clockIso(), r.id);
    const due = db.prepare("SELECT * FROM plan_items WHERE task_id IS NULL AND status = 'planned' AND planned_date IS NOT NULL AND planned_date <= ? ORDER BY planned_date, id").all(horizon) as ItemRow[];
    const projectTitle = (db.prepare("SELECT title FROM projects WHERE id = ?").get(`pj_${meta.planId.toLowerCase()}`) as { title: string } | undefined)?.title ?? meta.name;
    for (const r of due) {
      const critical = r.priority === "critical";
      const task = createTask(db, {
        id: `t_${r.id.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`.slice(0, 60),
        title: taskTitle(r),
        notes: taskNotes(db, r),
        estimateMinutes: r.estimate_minutes,
        priority: critical || r.priority === "high" ? "high" : "normal",
        // Only critical items carry a hard deadline; the rest just have their day, so a moved day never shows as overdue.
        deadline: critical ? (r.deadline ?? r.planned_date) : null,
        plannedDate: r.planned_date && r.planned_date < today ? today : r.planned_date,
        projectId: `pj_${meta.planId.toLowerCase()}`,
        project: projectTitle,
        source: "nikki",
      });
      if (r.area) setItemArea(db, `task:${task.id}`, r.area);
      db.prepare("UPDATE plan_items SET task_id = ?, status = 'scheduled', updated_at = ? WHERE id = ?").run(task.id, clockIso(), r.id);
      created++;
    }
    setSetting(db, "plan_window_day", today);
  })();
  return created;
}

export interface PlanItemView {
  id: string;
  title: string;
  plannedDate: string | null;
  baselineDate: string | null;
  workstream: string;
  area: string | null;
  status: string;
  taskId: string | null;
  goalIds: string[];
  session: boolean;
}

export function listPlanItems(db: DB): PlanItemView[] {
  return (db.prepare("SELECT * FROM plan_items ORDER BY planned_date, id").all() as (ItemRow & { baseline_date: string | null })[]).map((r) => ({
    id: r.id,
    title: taskTitle(r),
    plannedDate: r.planned_date,
    baselineDate: r.baseline_date,
    workstream: r.workstream,
    area: r.area,
    status: r.task_id && getTask(db, r.task_id)?.status === "done" ? "done" : r.status,
    taskId: r.task_id,
    goalIds: JSON.parse(r.goal_ids) as string[],
    session: r.item_class === "session",
  }));
}

export const _test = { bringForward, newId };
