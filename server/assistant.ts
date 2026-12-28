import { reviewPlan } from "./planReview.js";
import { syncScheduleReminders } from "./scheduleReminders.js";
import { listSeries, seriesFromWords, stopSeries, syncMeetingSeries } from "./meetingSeries.js";
import { answerAccount, answerProposal, answerUndo, isMoneyMessage, moneyAnswer, type MoneyProposal } from "./money/chat.js";
import { chatEvent, raiseEvent } from "./money/rules.js";
import { getPlanMeta } from "./money/plan.js";
import { brainFacts } from "./brain.js";
import { landAnswer, landUndo } from "./land.js";
import type { LandBroker } from "../shared/types.js";
import { AREAS, areaInWords, isArea, type AreaId } from "../shared/areas.js";
import { effectiveItemAreas, meetingArea, setItemArea } from "./areas.js";

const underArea = (a: AreaId | undefined) => (a ? ` under ${AREAS.find((x) => x.id === a)!.name}` : "");
import type {
  ChatMessage,
  Plan,
  MemoryUpdate,
  Project,
  ProjectDraft,
  WeeklyFacts,
  ContextSuggestion,
  Meeting,
  PlanBlock,
  PlanDraft,
  Proposal,
  Task,
  TaskChange,
  Workspace,
} from "../shared/types.js";
import {
  addMessage,
  createMeeting,
  createTask,
  currentPlan,
  currentPlanVersion,
  DB,
  deleteMessage,
  getProfile,
  latestPendingProposal,
  listMeetings,
  listTasks,
  newId,
  nowIso,
  recentMessages,
  saveProposal,
  supersedePending,
  lastWrapUpBefore,
  wrapUpFor,
  listMeetingsBetween,
  getSetting,
} from "./db.js";
import { estimationInsight } from "./learning.js";
import { declinedForModel, filterSuggestions } from "./contextMemory.js";
import { demoRespond } from "./demo.js";
import { buildAppState, boundedHistory, pickSkills, systemPrompt } from "./prompt.js";
import { getProvider } from "./provider/index.js";
import { ProviderError, ProviderMessage } from "./provider/types.js";
import { ModelResponse, RESPONSE_JSON_SCHEMA } from "./schema.js";
import { addDays, fromMinutes, weekdayOf, isValidDate, isValidTime, localNow, toMinutes } from "./time.js";
import { findDuplicate, freeMinutes, validateMeeting, validatePlanDraft } from "./validate.js";
import { UserFacingError } from "./errors.js";
import { ActionRequest, recordCreated, runActions } from "./commands.js";
import { confirmProposal, markProvisional, pinnedToKeep } from "./planOps.js";
import { getProject, listProjects, projectViews, validateProjectDraft } from "./projects.js";
import { listMemory, memoryForModel, recentMinutesByProject, validateMemoryUpdates, weeklyFacts, weeklySummary } from "./memory.js";
import { activeReminders } from "./reminders.js";
import { buildFacts, computeTaskMeta, deadlinesThisWeek, suggestNext } from "./derived.js";
import type { Viewer } from "./timer.js";

export { UserFacingError } from "./errors.js";
import { answerIntent, briefingIntent, composeAnswer, detectIntent, pickAccounts, plainAsk } from "./google/chat.js";
import { currentDraft, editDraft, type DraftEdit } from "./google/draftFiles.js";
import { shownDocs } from "./google/driveChat.js";
import { inboxChatAnswer, isInboxAsk } from "./inboxChat.js";
import { applyProposal, HANDLING, understandHandling, type Proposal as HandlingProposal } from "./handling.js";
import { calendarChangeAnswer } from "./google/calendarChat.js";
import { editableAccounts, pastTense, rememberAccount } from "./google/calendarWrite.js";
import { proposeSend } from "./google/emailSend.js";
import { documentsAnswer } from "./google/driveChat.js";

/** "send it", "ok send it now", "please send the reply". */
const LINK_INSTEAD = /^(?=.*\blinks?\b)(?=.*\b(?:attach|add|put|insert|paste|copy|include|share|send|use|give)\b)(?!.*\b(?:file|copy|excel|pdf)\s+and\s+(?:the\s+)?link\b)(?!.*\blink\s+and\s+(?:the\s+)?(?:file|copy)\b).{0,160}$/is;
const SEND_IT = /^\s*(?:ok(?:ay)?,?\s*|yes,?\s*|great,?\s*)?(?:please\s+)?send (?:it|this|that|the (?:draft|reply|email|mail))(?: now| please| for me)*[.!]?\s*$/i;
import { approveAction, executeAction, getAction, rejectAction } from "./system/actions.js";
import { usableAccounts } from "./google/accounts.js";
import { HOMEISH, mixedCalendarNote, needsUnderstanding, understandMessage } from "./understand.js";
import { homeDashboard, homeFacts, lastHomeItems } from "./home.js";
import { statusAnswer } from "./actionStatus.js";
import { addPreference, prefQuestion, prefSentence, type PrefKind } from "./google/preferences.js";

export interface TurnInput {
  ws: Workspace;
  db: DB;
  text: string;
  kind: "chat" | "replan" | "review" | "wrapup" | "weekly_review";
  timezone: string;
  remainingUntil?: string | null;
  viewer?: Viewer;
}

interface Resolved {
  newTasks: Task[];
  /** Where each new task (by id) or meeting (by "meeting:<id>") belongs: the area the AI set, else one the title or (for a single item) the message names. */
  newTaskAreas: Map<string, AreaId>;
  newMeetings: Meeting[];
  draft: PlanDraft | null;
  planErrors: string[];
  taskChanges: TaskChange[];
  contextSuggestions: ContextSuggestion[];
  notes: string[];
  refMap: Map<string, string>;
  actions: ActionRequest[];
  projectPlan: ProjectDraft | null;
  memoryUpdates: MemoryUpdate[];
}

const MAX_CAPTURES = 25;

/** A reply that means "yes, apply it". Only honoured when a proposal is waiting and Nikki's last message was about it. */
const CONFIRM_WORDS = /^\s*(please\s+)?(yes[,!. ]*)?(confirm(ed)?( it| that| plan| all)?|go ahead|do it|looks good|sounds good|apply( it| that)?|approve(d)?|yes|yep|yeah|ok(ay)?|sure|that works)(\s+please)?[.! ]*$/i;

/** Planning is something the user asks for. Capturing tasks must never come back with times attached. */
const PLAN_WORDS = /\b(plan|planning|schedule|scheduling|timetable|organi[sz]e|arrange|lay out|block out|time[- ]?block|agenda|replan|re-plan)\b|what should i do (first|next)|fit (it|them|these) in|\b\d{1,2}(:\d{2})?\s*(am|pm)\b|\b\d{1,2}:\d{2}\b|\bat \d{1,2}\b|\b\d{1,2}(:\d{2})?\s*(-|–|to|until)\s*\d{1,2}(:\d{2})?\b/i;
export function wantsPlan(text: string, hasPendingPlan: boolean, answeringQuestion: boolean): boolean {
  // Only this message decides (an earlier "plan my day" doesn't make every later "add a task" a planning request),
  // unless a plan is waiting for confirmation or Nikki just asked a question the user is answering.
  return hasPendingPlan || answeringQuestion || PLAN_WORDS.test(text);
}

const emptyResponse = (): ModelResponse => ModelResponse.parse({ message: "", questions: [], captured_items: [], task_updates: [], meetings: [], context_updates: [], plan: null });

/** An estimate is only accepted if the user's own message gave a duration. */
const statedDuration = (text: string | undefined) =>
  text === undefined || /\b\d+(?:\.\d+)?\s*(?:m|min|mins|minutes?|h|hr|hrs|hours?)\b|\b(?:half an hour|an hour|a couple of hours|quarter of an hour)\b/i.test(text);

/** The app's own numbers, so Nikki reports them instead of working them out. */
function modelFacts(db: DB, tz: string, profile: ReturnType<typeof getProfile>, tasks: Task[], userText: string, weekly: WeeklyFacts | null) {
  const f = buildFacts(db, tz, profile);
  const meta = computeTaskMeta(tasks, f, new Map());
  const next = suggestNext(tasks, f, meta);
  const title = (id: string) => tasks.find((t) => t.id === id)?.title;
  const open = tasks.filter((t) => t.type === "action" && t.status !== "done");
  const atRisk = open.filter((t) => ["at_risk", "overdue"].includes(meta[t.id]?.deadlineStatus ?? "")).map((t) => ({ task_id: t.id, status: meta[t.id].deadlineStatus, short_by_minutes: meta[t.id].shortByMinutes ?? null }));
  const running = tasks.find((t) => t.timerStartedAt);
  return {
    ...(weekly ? { weekly } : {}),
    // One brain: money, the recovery plan and its goals, the land sale, promises, email findings, areas (27 Dec).
    nikki_knows: brainFacts(db, f.today),
    strategy: memoryForModel(listMemory(db, f.today), userText),
    projects: (() => {
      const all = projectViews(db, tasks, f.today);
      const recent = recentMinutesByProject(db, tz, tasks, 14);
      const live = all.filter((p) => p.status === "active" || p.status === "paused");
      return {
        active_and_paused: live.slice(0, 6).map((p) => ({
          id: p.id,
          title: p.title,
          goal: p.goal.slice(0, 160),
          status: p.status,
          target_date: p.targetDate,
          milestones: p.milestones.slice(0, 10).map((m) => ({ id: m.id, title: m.title, target: m.targetDate, status: m.status })),
          progress: { tasks_done: p.progress.tasksDone, tasks_total: p.progress.tasksTotal, milestones_done: p.progress.milestonesDone, milestones_total: p.progress.milestonesTotal, minutes_recorded: p.progress.workedMinutes, minutes_last_14_days: recent.get(p.id) ?? 0, unassigned_open_tasks: p.progress.unassigned },
          overdue_milestones: p.progress.overdueMilestoneIds,
          next_actions: p.progress.nextActionIds.map((id) => ({ task_id: id, title: tasks.find((t) => t.id === id)?.title })),
          measures: p.measures.map((m) => ({ measure_id: m.id, name: m.name, unit: m.unit, target: m.target, latest: m.latest, latest_date: m.latestDate })),
        })),
        other_projects: all.length - live.length,
      };
    })(),
    reminders: activeReminders(db, tz).slice(0, 15).map((r) => ({ id: r.id, title: r.title, when: `${r.localDate} ${r.localTime}`, status: r.status, ...(r.taskId ? { task_id: r.taskId } : {}) })),
    // What Home shows right now (for "I've checked the security alerts", "remove this from Home").
    home: homeFacts(),
    running_timer: running ? { task_id: running.id, title: running.title } : null,
    urgent_first: next ? { task_id: next.taskId, title: title(next.taskId), reason: next.reason } : null,
    at_risk_or_overdue: atRisk,
    deadlines_this_week: deadlinesThisWeek(tasks, f, meta),
    unfinished_today: open.filter((t) => t.plannedDate === f.today).map((t) => t.id),
    free_minutes_today_after_meetings: (() => {
      const w = f.windowFor(f.today);
      const from = Math.max(f.nowMin, toMinutes(w.start));
      const end = toMinutes(w.end);
      return end > from ? freeMinutes({ start: fromMinutes(from), end: fromMinutes(end) }, f.meetingsFor(f.today) as Meeting[]) : 0;
    })(),
  };
}

/**
 * Turns a (live or demo) model response into concrete, validated changes
 * WITHOUT writing anything. New tasks get their final ids up front so the plan
 * can reference them and be validated before anything is saved.
 */
export function resolveResponse(
  resp: ModelResponse,
  ctx: {
    tasks: Task[];
    /** Saved meetings on a given date. */
    meetingsOn: (date: string) => Meeting[];
    date: string;
    tomorrow: string;
    now: string;
    kind: TurnInput["kind"];
    source: Task["source"];
    /** A confirmed plan already exists for today, so a new one only replaces the rest of the day. */
    hasPlanToday?: boolean;
    /** The confirmed plan for a date, so pinned blocks can be protected. */
    planOn?: (date: string) => Plan | null;
    /** What the user typed, to check that an estimate was really stated by them. */
    userText?: string;
    /** False when the user didn't ask for a plan: any plan the model returns is dropped. */
    allowPlan?: boolean;
    demo?: boolean;
    memoryDb?: DB;
    projectOn?: (id: string) => Project | null;
    projectTitles?: string[];
  },
): Resolved {
  const notes: string[] = [];
  let planErrors: string[] = [];
  const refMap = new Map<string, string>();
  const byId = new Map(ctx.tasks.map((t) => [t.id, t]));
  const newTasks: Task[] = [];
  const newTaskAreas = new Map<string, AreaId>();

  for (const c of resp.captured_items.slice(0, MAX_CAPTURES)) {
    if (c.duplicate_of && byId.has(c.duplicate_of)) {
      refMap.set(c.ref, c.duplicate_of);
      continue;
    }
    const dup = findDuplicate(c.title, [...ctx.tasks, ...newTasks]);
    if (dup) {
      refMap.set(c.ref, dup.id);
      continue;
    }
    let deadline = c.deadline;
    if (deadline && !isValidDate(deadline)) {
      notes.push(`Ignored an invalid deadline "${deadline}" for "${c.title}".`);
      deadline = null;
    }
    const ts = nowIso();
    const t: Task = {
      id: newId("t"),
      title: c.title.trim(),
      notes: c.notes ?? "",
      type: c.kind,
      status: "open",
      estimateMinutes: c.estimate_minutes && statedDuration(ctx.userText) ? c.estimate_minutes : null,
      deadline,
      projectId: null,
      milestoneId: null,
      deadlineTime: deadline && c.deadline_time && isValidTime(c.deadline_time) ? c.deadline_time : null,
      priority: c.priority,
      optional: c.optional,
      // A task added in chat lands on the list for the day named, else today — never as an invisible, unassigned task.
      plannedDate: c.planned_date && isValidDate(c.planned_date) && c.planned_date >= ctx.date ? c.planned_date : c.kind === "action" ? ctx.date : null,
      project: c.project,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
      source: ctx.source,
      actualMinutes: null,
      spentMinutes: 0,
      rolloverCount: 0,
      timerStartedAt: null,
      steps: [],
    };
    newTasks.push(t);
    refMap.set(c.ref, t.id);
    const area = isArea(c.area) ? c.area : areaInWords(t.title) ?? (resp.captured_items.length === 1 && !resp.meetings.length ? areaInWords(ctx.userText) : null);
    if (area) newTaskAreas.set(t.id, area);
  }

  const newMeetings: Meeting[] = [];
  for (const m of resp.meetings) {
    const date = m.date ?? ctx.date;
    if (!isValidDate(date) || date < ctx.date) {
      notes.push(`Didn't add "${m.title}": its date (${m.date}) isn't today or later.`);
      continue;
    }
    const all = [...ctx.meetingsOn(date), ...newMeetings.filter((x) => x.date === date)];
    if (all.some((e) => e.start === m.start && e.end === m.end)) continue;
    const errs = validateMeeting(m, all);
    if (errs.length) {
      notes.push(`Didn't add meeting: ${errs[0]}`);
      continue;
    }
    const mid = newId("m");
    newMeetings.push({ id: mid, date, title: m.title, start: m.start, end: m.end });
    const ma = isArea(m.area) ? m.area : areaInWords(m.title) ?? (!resp.captured_items.length ? areaInWords(ctx.userText) : null);
    if (ma) newTaskAreas.set(`meeting:${mid}`, ma);
  }

  const taskChanges: TaskChange[] = [];
  for (const u of resp.task_updates) {
    if (!byId.has(u.task_id)) {
      notes.push(`Ignored a change to an unknown task (${u.task_id}).`);
      continue;
    }
    taskChanges.push({
      id: newId("tc"),
      taskId: u.task_id,
      change: u.change,
      title: u.title,
      estimateMinutes: u.estimate_minutes,
      deadline: u.deadline && isValidDate(u.deadline) ? u.deadline : null,
      plannedDate: u.planned_date && isValidDate(u.planned_date) && u.planned_date >= ctx.date ? u.planned_date : null,
      notes: u.notes,
      reason: u.reason,
    });
  }

  const contextSuggestions: ContextSuggestion[] = resp.context_updates
    .filter((c) => c.value.trim())
    .filter((c) => !["workStart", "workEnd"].includes(c.field) || isValidTime(c.value))
    .map((c) => ({ id: newId("cs"), field: c.field, action: c.action, value: c.value.trim(), reason: c.reason, status: "pending" }));

  let draft: PlanDraft | null = null;
  if (resp.plan && ctx.allowPlan === false && ctx.kind === "chat" && !ctx.demo) {
    notes.push("You didn't ask for a schedule, so the times Nikki suggested were not used. Say plan my day when you want one.");
  } else if (resp.plan && ctx.kind !== "wrapup") {
    const p = resp.plan;
    const resolve = (ref: string | null) => (ref ? (refMap.get(ref) ?? ref) : null);
    // Plans can be for today or tomorrow; replans are always for today.
    const planDate = ctx.kind !== "replan" && p.date === ctx.tomorrow ? ctx.tomorrow : ctx.date;
    if (p.date && p.date !== planDate) notes.push(`Nikki proposed a plan for ${p.date}; plans can only be made for today or tomorrow.`);
    const allMeetings = [...ctx.meetingsOn(planDate), ...newMeetings.filter((m) => m.date === planDate)];
    const nowMin = toMinutes(ctx.now);
    // Changing today's confirmed plan: the past is kept from that plan, so ignore copies of it.
    const editingToday = planDate === ctx.date && (ctx.kind === "replan" || !!ctx.hasPlanToday);
    const blocks: PlanBlock[] = [];
    for (const b of p.blocks) {
      if (editingToday && isValidTime(b.end) && toMinutes(b.end) <= nowMin) continue;
      const meeting =
        b.kind === "meeting" ? allMeetings.find((m) => m.start === b.start && m.end === b.end) ?? null : null;
      blocks.push({
        id: newId("b"),
        start: b.start,
        end: b.end,
        kind: b.kind,
        taskId: b.kind === "focus" || b.kind === "task" ? resolve(b.task_ref) : null,
        meetingId: b.kind === "meeting" ? (meeting?.id ?? null) : null,
        title: b.title || (b.kind === "break" ? "Break" : b.kind === "buffer" ? "Buffer" : "Work"),
        ...(b.pinned && (b.kind === "focus" || b.kind === "task") ? { pinned: true } : {}),
      });
    }
    // Times the user fixed earlier are kept: put them back if the model left them out; overlaps become plan errors it must fix.
    const existing = ctx.planOn?.(planDate) ?? null;
    const byId0 = new Map([...ctx.tasks, ...newTasks].map((t) => [t.id, t]));
    const kept = pinnedToKeep(existing, planDate === ctx.date ? nowMin : -1, byId0, blocks);
    for (const keep of kept) blocks.push(keep);
    // Time the user fixed earlier is part of the day's work, not extra to the budget they gave.
    const keptMinutes = kept.reduce((a, b) => a + toMinutes(b.end) - toMinutes(b.start), 0);
    blocks.sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
    draft = {
      date: planDate,
      mainOutcome: p.main_outcome,
      focusTaskId: resolve(p.focus.task_ref),
      focusWhy: p.focus.why,
      supporting: p.supporting.map((s) => ({ taskId: resolve(s.task_ref)!, why: s.why })),
      deferred: p.deferred.map((s) => ({ taskId: resolve(s.task_ref)!, why: s.why })),
      reasons: p.reasons,
      assumptions: p.assumptions,
      window: p.window,
      workBudgetMinutes: p.work_budget_minutes + keptMinutes,
      blocks,
    };
    const taskMap = new Map([...ctx.tasks, ...newTasks].map((t) => [t.id, t]));
    draft.blocks = markProvisional(draft.blocks, taskMap);
    planErrors = validatePlanDraft(draft, {
      meetings: allMeetings,
      tasks: taskMap,
      // A few minutes' grace: "2:30" said at 2:31 should still mean 2:30.
      notBefore: editingToday ? fromMinutes(Math.max(0, toMinutes(ctx.now) - 10)) : null,
    });
    // Tasks already done shouldn't be scheduled again.
    for (const b of blocks) {
      const t = b.taskId ? taskMap.get(b.taskId) : null;
      if (t?.status === "done") planErrors.push(`"${t.title}" is already completed and shouldn't be scheduled.`);
    }
  }
  // A project proposal: validated here, saved only if the user confirms. Estimates must have been stated by the user.
  let projectPlan: ProjectDraft | null = null;
  if (resp.project_plan) {
    const pp = resp.project_plan;
    const dateOk = (d: string | null) => (d && isValidDate(d) ? d : d ? d : null);
    projectPlan = {
      projectId: pp.project_id,
      title: pp.title.trim(),
      goal: pp.goal ?? "",
      targetDate: dateOk(pp.target_date),
      assumptions: pp.assumptions,
      dependencies: pp.dependencies,
      milestones: pp.milestones.map((m) => ({ id: m.id, ref: m.ref, title: m.title.trim(), targetDate: dateOk(m.target_date), remove: m.remove })),
      tasks: pp.tasks.map((t) => ({ ref: t.ref, title: t.title.trim(), milestoneRef: t.milestone_ref, priority: t.priority, estimateMinutes: t.estimate_minutes && statedDuration(ctx.userText) ? t.estimate_minutes : null })),
      measures: pp.measures.map((m) => ({ name: m.name.trim(), unit: m.unit.trim(), target: m.target })),
      reason: pp.reason,
    };
    const existing = projectPlan.projectId ? (ctx.projectOn?.(projectPlan.projectId) ?? null) : null;
    for (const e of validateProjectDraft(projectPlan, { today: ctx.date, existing })) planErrors.push(`Project plan: ${e}`);
    // Don't duplicate an existing project when the model proposes it as new.
    if (!projectPlan.projectId && ctx.projectTitles?.some((t) => t.toLowerCase() === projectPlan!.title.toLowerCase())) {
      planErrors.push(`Project plan: a project called "${projectPlan.title}" already exists — revise it with its project_id instead of creating another.`);
    }
  }
  // Changes to what Nikki remembers are proposals too. Tentative things can't be stored as firm facts by the model alone.
  const memoryUpdates: MemoryUpdate[] = resp.memory_updates
    .filter((m) => m.op !== "add" || m.text.trim())
    .map((m) => ({
      id: newId("mu"),
      op: m.op,
      itemId: m.item_id,
      kind: m.kind,
      text: m.text.trim(),
      status: m.status,
      rationale: m.rationale,
      projectId: m.project_id,
      reviewAfter: m.review_after,
      reason: m.reason,
    }));
  if (memoryUpdates.length) for (const e of validateMemoryUpdates(memoryUpdates, ctx.memoryDb!, ctx.date)) planErrors.push(`Memory: ${e}`);
  const actions = resp.actions.map((a) => ({ ...a, task_id: refMap.get(a.task_id) ?? a.task_id }));
  return { newTasks, newTaskAreas, newMeetings, draft, planErrors, taskChanges, contextSuggestions, notes, refMap, actions, projectPlan, memoryUpdates };
}

function parseModelJson(text: string): { ok: true; value: ModelResponse } | { ok: false; errors: string[] } {
  let json: unknown;
  // Tolerate code fences or stray text around the object (non-structured fallback mode).
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  const candidate = first >= 0 && last > first ? text.slice(first, last + 1) : text;
  try {
    json = JSON.parse(candidate);
  } catch {
    return { ok: false, errors: ["Response was not valid JSON."] };
  }
  const parsed = ModelResponse.safeParse(json);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "root"}: ${i.message}`) };
  }
  return { ok: true, value: parsed.data };
}

const inFlight = new Set<Workspace>();

export function isBusy(ws: Workspace) {
  return inFlight.has(ws);
}

/** Runs one assistant turn (live or demo) and persists the results. */
/**
 * Each chat turn, plus one money step afterwards: when you mention something the recovery plan has a rule for (an
 * interview, a job offer, a coaching client, a property offer, the move's costs), Nikki proposes the plan's next
 * steps as tasks (since 21 Dec, no accept step) and says so in one line.
 */
export async function runTurn(input: TurnInput): Promise<{ message: ChatMessage; proposal: Proposal | null }> {
  const r = await runTurnInner(input);
  if (input.ws !== "personal" || input.kind !== "chat" || r.message.role !== "assistant") return r;
  try {
    const ev = getPlanMeta(input.db) ? chatEvent(input.text) : null;
    if (!ev) return r;
    const today = localNow(input.timezone).date;
    const n = raiseEvent(input.db, ev.rule, `${today}:${input.text.toLowerCase().replace(/\W+/g, " ").trim().slice(0, 40)}`, today, ev.why);
    if (!n) return r;
    const text = `${r.message.text}\n\nThis touches your recovery plan, so I've added ${n === 1 ? "a next step" : `${n} next steps`} to your tasks. Remove any you don't want.`;
    input.db.prepare("UPDATE messages SET text = ? WHERE id = ?").run(text, r.message.id);
    return { ...r, message: { ...r.message, text } };
  } catch {
    return r;
  }
}

async function runTurnInner(input: TurnInput): Promise<{ message: ChatMessage; proposal: Proposal | null }> {
  const { db, ws } = input;
  if (inFlight.has(ws)) throw new UserFacingError("Nikki is still working on your previous message.", 409, "busy");
  // Email and calendar look-ups ("show my latest emails", "what's on tomorrow?") are answered by the app itself, with
  // no AI and no cost. Anything else goes to the planner exactly as before. Personal workspace only.
  let plannerNote: string | undefined = mixedCalendarNote(db, input.text);
  if (ws === "personal" && input.kind === "chat") {
    const profile = getProfile(db);
    const today = localNow(input.timezone).date;
    const patterns = () => detectIntent(input.text, today, { workStart: profile.workStart || undefined, workEnd: profile.workEnd || undefined });
    // Understanding first: messages about email, the calendar or something Nikki did are read by the AI and sorted into
    // what the user means (a look-up, an action, a status question, unclear, not possible). The word patterns are the
    // backup when the AI can't be used. Status questions are answered from records, never from the conversation.
    let intent: ReturnType<typeof patterns> = null;
    // A preference Nikki offered to save ("Treat emails from Asha as important?") is saved only on your yes.
    const lastNikki = [...recentMessages(db, 2)].reverse().find((m) => m.role === "assistant");
    const offered = (lastNikki?.meta as { prefProposal?: { kind: PrefKind; value: string } } | undefined)?.prefProposal;
    if (offered && (CONFIRM_WORDS.test(input.text) || /^\s*yes,? save it\s*$/i.test(input.text) || /^\s*(no|nope|don'?t|cancel)\b/i.test(input.text))) {
      const yes = !/^\s*(no|nope|don'?t|cancel)\b/i.test(input.text);
      let text = "OK, I haven't saved it.";
      if (yes) {
        try {
          addPreference(db, offered.kind, offered.value);
          text = `Saved. ${prefSentence(offered.kind, offered.value)} You can change it in Email → Senders.`;
        } catch (e) {
          text = e instanceof UserFacingError ? `I couldn't save that: ${e.message}` : "I couldn't save that. Try Email → Senders.";
        }
      }
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text, meta: { kind: input.kind, understood: "preference_change" } as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // "Send it" right after a draft: shows exactly what would be sent, and waits for your tap on "Send now" (with your
    // password). Typing alone never sends.
    const lastDraft = (lastNikki?.meta as { google?: { kind?: string; draft?: { draftId?: string } } } | undefined)?.google;
    if (lastDraft?.kind === "email_draft" && lastDraft.draft?.draftId && SEND_IT.test(input.text)) {
      let text: string;
      let meta: Record<string, unknown> = { kind: input.kind, understood: "action_request" };
      try {
        const p = proposeSend(db, lastDraft.draft.draftId);
        const s = p.summary;
        text = `Ready to send “${s.subject || "(no subject)"}” to ${s.to.join(", ")}${s.cc.length ? `, cc ${s.cc.join(", ")}` : ""}${s.bcc.length ? `, bcc ${s.bcc.join(", ")}` : ""} from ${s.from}. The whole email is below: read it through, then tap “Send now”${p.action.status === "pending" ? "" : ` (${p.action.status})`}. It can't be unsent.`;
        meta = { ...meta, calendarAction: { id: p.action.id, paramsHash: p.action.paramsHash, status: p.action.status, approveLabel: "Send now", consequential: true } };
      } catch (e) {
        text = e instanceof UserFacingError ? e.message : "I couldn't get that ready to send. Nothing was sent.";
      }
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text, meta: meta as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // A calendar change Nikki showed ("Add “Dinner” … Shall I go ahead?"): your yes approves exactly that change.
    const calOffer = (lastNikki?.meta as { calendarAction?: { id: string; paramsHash: string; consequential?: boolean; approveLabel?: string } } | undefined)?.calendarAction;
    const NO = /^\s*(no|nope|don'?t|not now|leave it)\b/i;
    if (calOffer && (CONFIRM_WORDS.test(input.text) || /^\s*yes,? (?:add|change|cancel|move) it\s*$/i.test(input.text) || NO.test(input.text))) {
      const yes = !NO.test(input.text);
      let text: string;
      let meta: Record<string, unknown> = { kind: input.kind, understood: "action_request" };
      const a = getAction(db, calOffer.id);
      if (!a) text = "That change is no longer there. Ask me again.";
      else if (!yes) {
        if (a.status === "pending") rejectAction(db, a.id);
        text = a.kind === "google.email_send" ? "OK, I haven't sent it. The draft is still in Email → Drafts." : "OK, I've left your calendar as it is.";
      } else if (calOffer.consequential) text = `This one reaches other people, so please tap “${calOffer.approveLabel ?? "Yes"}” on the card above (it may ask for your password).`;
      else {
        try {
          let done = a.status === "pending" ? approveAction(db, a.id, calOffer.paramsHash, null) : a;
          if (done.status === "approved") done = await executeAction(db, done.id);
          const r = (done.result ?? {}) as { verified?: boolean; note?: string; already?: boolean; link?: string | null; approval?: unknown; reminder?: string };
          if (done.status === "succeeded") {
            text = r.already ? "It was already in your Google Calendar, so I didn't add it again." : r.verified ? `Done. ${pastTense(done.title)}. I checked in Google Calendar: ${/^Cancel /.test(done.title) ? "it's gone" : "it's there"}.` : `Sent to Google, but I couldn't confirm it afterwards. ${r.note ?? "Please check Google Calendar."}`;
            const pp = (done.params ?? {}) as { date?: string; summary?: string };
            const area = /^Cancel /.test(done.title) ? null : (pp.date && pp.summary ? meetingArea(db, pp.date, pp.summary) : null) ?? areaInWords(done.title);
            const extra = [area ? `It's in ${AREAS.find((x) => x.id === area)!.name}.` : "", r.reminder ? `I'll remind you at ${r.reminder}.` : ""].filter(Boolean).join(" ");
            if (extra) text += ` ${extra}`;
          }
          else if (done.status === "waiting") {
            text = "Google wants your OK first. Answer Google's question below and it's done.";
            meta = { ...meta, google: { kind: "approval", approval: r.approval, actionId: done.id } };
          } else text = `That didn't work: ${done.error ?? "Google refused"}. Nothing was changed.`;
        } catch (e) {
          text = e instanceof UserFacingError ? `I couldn't do that: ${e.message}` : "I couldn't do that. Nothing was changed.";
        }
      }
      // The next thing from the same message ("…and the SRTSU meeting at 5"), now that this one is answered.
      const queued = (lastNikki?.meta as { calendarNext?: string[] } | undefined)?.calendarNext ?? [];
      if (queued.length && meta.google === undefined && !(yes && calOffer.consequential)) {
        inFlight.add(ws);
        try {
          const n = await calendarChangeAnswer(db, queued[0], input.timezone);
          const rest = [...queued.slice(1), ...(((n.meta as { calendarNext?: string[] }).calendarNext) ?? [])];
          text = `${text}\n\n${n.text}`;
          meta = { ...meta, ...n.meta, kind: input.kind, ...(rest.length ? { calendarNext: rest } : {}) };
        } catch {
          text = `${text}\n\nYou also asked for “${queued[0].replace(/^Add /, "")}”, but I couldn't get it ready. Ask me again.`;
        } finally {
          inFlight.delete(ws);
        }
      }
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text, meta: meta as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // "Which calendar should it go in?" -> "In Personal": remembered, then the original request continues.
    const calAsk = (lastNikki?.meta as { calendarAccountFor?: string } | undefined)?.calendarAccountFor;
    const said = input.text.toLowerCase();
    const chosenCal = calAsk ? editableAccounts(db).find((a) => (a.email && said.includes(a.email.toLowerCase())) || (a.label && said.includes(a.label.toLowerCase()))) : undefined;
    if (calAsk && chosenCal) {
      rememberAccount(db, chosenCal.id);
      inFlight.add(ws);
      try {
        const r = await calendarChangeAnswer(db, calAsk, input.timezone);
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const message = addMessage(db, { role: "assistant", text: r.text, meta: { kind: input.kind, ...r.meta } as ChatMessage["meta"] });
        return { message, proposal: null };
      } finally {
        inFlight.delete(ws);
      }
    }
    // Ongoing help Nikki offered to set up ("A briefing every weekday at 8 AM?") starts only on your yes.
    const handlingOffer = (lastNikki?.meta as { handlingProposal?: HandlingProposal } | undefined)?.handlingProposal;
    if (handlingOffer && (CONFIRM_WORDS.test(input.text) || /^\s*yes,? (?:set it up|track it|save it|change it)\s*$/i.test(input.text) || /^\s*(no|nope|don'?t|cancel|not now)\b/i.test(input.text))) {
      const yes = !/^\s*(no|nope|don'?t|cancel|not now)\b/i.test(input.text);
      let text = handlingOffer.type === "responsibility" && handlingOffer.replaces ? "OK, I’ve left it as it was." : "OK, I haven't set anything up.";
      if (yes) {
        try {
          text = applyProposal(db, handlingOffer, input.timezone);
        } catch (e) {
          text = e instanceof UserFacingError ? `I couldn't set that up: ${e.message}` : "I couldn't set that up. Please try again.";
        }
      }
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text, meta: { kind: input.kind, understood: "delegation" } as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // "Stop repeating the fitness class": ends a weekly series (meetingSeries.ts). Code only.
    const stopM = /^\s*(?:please\s+)?(?:stop|end|don'?t keep)\s+repeating\s+(.*?)[.!]?\s*$/i.exec(input.text);
    if (stopM) {
      const s = stopSeries(db, stopM[1], today);
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text: s ? `Done: “${s.title}” no longer repeats after today. Earlier sessions stay on your schedule.` : listSeries(db).length ? `I couldn't tell which one. Repeating now: ${listSeries(db).filter((x) => !x.until || x.until >= today).map((x) => `“${x.title}”`).join(", ")}.` : "Nothing is set to repeat at the moment.", meta: { kind: input.kind } as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // The land sale: "Siby replied, wants 2%" updates that broker's card, with Undo. Only names on your broker list.
    const landMeta = lastNikki?.meta as { landUndo?: { id: string; prev: LandBroker } } | undefined;
    const land = (landMeta?.landUndo ? landUndo(db, landMeta.landUndo, input.text) : null) ?? (ws === "personal" ? landAnswer(db, input.text, today) : null);
    if (land) {
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text: land.text, meta: { kind: input.kind, understood: "land", ...land.meta } as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // Money: a balance, something spent or received, "can I afford…?". Code reads it. Plain spends are saved with Undo.
    const moneyMeta = lastNikki?.meta as { moneyProposal?: MoneyProposal; moneyAwait?: { proposal: MoneyProposal }; moneyUndo?: string } | undefined;
    const moneyReply =
      (moneyMeta?.moneyUndo ? answerUndo(db, moneyMeta.moneyUndo, input.text, today) : null) ??
      (moneyMeta?.moneyProposal ? answerProposal(db, moneyMeta.moneyProposal, input.text, today) : null) ??
      (moneyMeta?.moneyAwait ? answerAccount(db, moneyMeta.moneyAwait.proposal, input.text, today) : null);
    let money = moneyReply;
    if (!money && isMoneyMessage(input.text)) {
      inFlight.add(ws);
      try {
        money = await moneyAnswer(db, input.text, today);
      } finally {
        inFlight.delete(ws);
      }
    }
    if (money) {
      addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
      const message = addMessage(db, { role: "assistant", text: money.text, meta: { kind: input.kind, understood: "money", ...money.meta } as ChatMessage["meta"] });
      return { message, proposal: null };
    }
    // "Check my emails now", "what am I forgetting?", "what changed since yesterday?", "show me what you filtered out".
    if (isInboxAsk(plainAsk(input.text))) {
      inFlight.add(ws);
      let answer: Awaited<ReturnType<typeof inboxChatAnswer>>;
      try {
        answer = await inboxChatAnswer(db, plainAsk(input.text), input.timezone);
      } finally {
        inFlight.delete(ws);
      }
      if (answer) {
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const message = addMessage(db, { role: "assistant", text: answer.text, meta: { kind: input.kind, ...answer.meta, understood: "information" } as ChatMessage["meta"] });
        return { message, proposal: null };
      }
    }
    // "Brief me every weekday at 8", "tell me when Asha replies", "Ravi owes me the deck by Friday", "pause the briefing".
    if (HANDLING.test(plainAsk(input.text)) && input.text.length <= 400) {
      inFlight.add(ws);
      let reply: Awaited<ReturnType<typeof understandHandling>>;
      try {
        reply = await understandHandling(db, plainAsk(input.text), input.timezone);
      } finally {
        inFlight.delete(ws);
      }
      if (reply.kind !== "none") {
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const meta =
          reply.kind === "propose"
            ? { kind: input.kind, understood: "delegation", handlingProposal: reply.proposal, quickReplies: [reply.proposal.type === "commitment" ? "Yes, track it" : reply.proposal.type === "responsibility" && reply.proposal.replaces ? "Yes, change it" : "Yes, set it up", "No"] }
            : { kind: input.kind, understood: "delegation" };
        const message = addMessage(db, { role: "assistant", text: reply.kind === "propose" ? reply.question : reply.text, meta: meta as ChatMessage["meta"] });
        return { message, proposal: null };
      }
    }
    // "Which account should this come from?": your answer names one of your accounts.
    const composing = (lastNikki?.meta as { composeProposal?: { to: string; about: string; attach?: string; fileMode?: "link" | "file" | "both"; attachLink?: boolean } } | undefined)?.composeProposal;
    const chosen = composing && input.text.length <= 80 ? pickAccounts(usableAccounts(db, "gmail"), input.text.replace(/^(?:from|use)\s+/i, "").replace(/[.!]$/, "")) : null;
    if (composing && chosen?.length === 1 && !/^(all|both)/i.test(input.text.trim())) {
      inFlight.add(ws);
      try {
        const answer = await composeAnswer(db, { ...composing, fileMode: composing.fileMode ?? (composing.attachLink ? "link" : undefined), account: chosen[0].email ?? undefined }, input.timezone);
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const message = addMessage(db, { role: "assistant", text: answer.text, meta: { kind: input.kind, ...answer.meta, understood: "draft_creation" } as ChatMessage["meta"] });
        return { message, proposal: null };
      } finally {
        inFlight.delete(ws);
      }
    }
    // "Brief me", "prepare me for the 3 PM": clear on their own, so no understanding step is needed.
    const briefing = briefingIntent(input.text, today);
    if (briefing) intent = briefing;
    else if (needsUnderstanding(db, input.text)) {
      inFlight.add(ws);
      let route: Awaited<ReturnType<typeof understandMessage>> = null;
      try {
        route = await understandMessage(db, input.text, today);
      } finally {
        inFlight.delete(ws);
      }
      if (route?.route === "answer") intent = route.intent;
      else if (route?.route === "compose") {
        inFlight.add(ws);
        try {
          const answer = await composeAnswer(db, route, input.timezone);
          addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
          const message = addMessage(db, { role: "assistant", text: answer.text, meta: { kind: input.kind, ...answer.meta, understood: route.category } as ChatMessage["meta"] });
          return { message, proposal: null };
        } finally {
          inFlight.delete(ws);
        }
      } else if (route?.route === "draft_edit") {
        inFlight.add(ws);
        try {
          const message = await draftEditMessage(db, input, route.edit, route.category);
          if (message) return { message, proposal: null };
        } finally {
          inFlight.delete(ws);
        }
        intent = patterns();
      } else if (route?.route === "calendar_change") {
        inFlight.add(ws);
        try {
          const r = await calendarChangeAnswer(db, input.text, input.timezone);
          addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
          const message = addMessage(db, { role: "assistant", text: r.text, meta: { kind: input.kind, ...r.meta } as ChatMessage["meta"] });
          return { message, proposal: null };
        } finally {
          inFlight.delete(ws);
        }
      } else if (route?.route === "documents") {
        inFlight.add(ws);
        try {
          const r = await documentsAnswer(db, route, input.timezone);
          const g = (r.meta as { google?: Record<string, unknown> } | undefined)?.google;
          if (g?.kind === "approval" || g?.approval) g.retryText = input.text; // searched again automatically after your tap
          addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
          const message = addMessage(db, { role: "assistant", text: r.text, meta: { kind: input.kind, ...r.meta, understood: route.category } as ChatMessage["meta"] });
          return { message, proposal: null };
        } finally {
          inFlight.delete(ws);
        }
      } else if (route?.route === "pref") {
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const text = `${prefQuestion(route.kind, route.value)} Nothing changes in Gmail.`;
        const message = addMessage(db, { role: "assistant", text, meta: { kind: input.kind, understood: route.category, prefProposal: { kind: route.kind, value: route.value }, quickReplies: ["Yes, save it", "No"] } as ChatMessage["meta"] });
        return { message, proposal: null };
      }
      else if (route?.route === "status" || route?.route === "reply") {
        const answer = route.route === "status" ? statusAnswer(db, route.subject, input.timezone, route.calendar) : { text: route.text, meta: { google: { kind: route.notice ? "notice" : "reply" } } };
        addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
        const message = addMessage(db, { role: "assistant", text: answer.text, meta: { kind: input.kind, ...answer.meta, understood: route.category } as ChatMessage["meta"] });
        return { message, proposal: null };
      } else if (route?.route === "planner") {
        plannerNote = route.note ?? plannerNote;
        intent = null;
      } else if (!route && LINK_INSTEAD.test(input.text) && currentDraft(db)) {
        // The AI isn't available (budget used up): "use the link instead" on the draft still works, without rewording.
        const message = await draftEditMessage(db, input, { instruction: "", to: "", cc: "", subject: "", account: "", fileMode: "link", attach: "", saveGmail: false }, "draft_change");
        if (message) return { message, proposal: null };
        intent = patterns();
      } else intent = patterns();
    } else intent = patterns();
    if (intent) {
      inFlight.add(ws);
      try {
        const answer = await answerIntent(db, intent, input.timezone);
        if (answer) {
          addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
          const g = (answer.meta as { google?: Record<string, unknown> }).google;
          if (g?.kind === "approval") g.retryText = input.text; // asked again automatically after your tap
          const message = addMessage(db, { role: "assistant", text: answer.text, meta: { kind: input.kind, ...answer.meta } as ChatMessage["meta"] });
          return { message, proposal: null };
        }
      } finally {
        inFlight.delete(ws);
      }
    }
  }
  const provider = ws === "personal" ? getProvider() : null;
  if (ws === "personal" && !provider) {
    throw new UserFacingError(
      "Live AI isn't set up yet: no ANTHROPIC_API_KEY is configured on the server. Switch to Demo mode, or add your key (see README).",
      503,
      "no_api_key",
    );
  }
  inFlight.add(ws);
  const now = localNow(input.timezone);
  const userMsg = addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
  try {
    // Replying "confirm" (or yes / go ahead) to a waiting proposal confirms it, exactly like the Confirm button.
    const waiting = input.kind === "chat" ? latestPendingProposal(db) : null;
    if (waiting && CONFIRM_WORDS.test(input.text)) {
      const lastAssistant = [...recentMessages(db, 6)].reverse().find((m) => m.role === "assistant" && !m.meta.system);
      if (lastAssistant?.meta.proposalId === waiting.id) {
        let text: string;
        try {
          confirmProposal(db, waiting.id, { timezone: input.timezone, source: ws === "demo" ? "demo" : "nikki" });
          text = waiting.plan ? "Confirmed. Your plan is saved." : waiting.projectPlan ? "Confirmed. The project is saved." : "Confirmed. Done.";
        } catch (e) {
          text = e instanceof UserFacingError ? `I couldn't apply that: ${e.message}${e.details?.length ? ` ${e.details[0]}` : ""}` : "I couldn't apply that. Try the Confirm button.";
        }
        const message = addMessage(db, { role: "assistant", text, meta: { kind: input.kind } });
        return { message, proposal: null };
      }
    }
    // "I've checked the security alerts": Nikki needs to see what Home shows (built once if Home hasn't been opened).
    if (HOMEISH.test(input.text) && !lastHomeItems().length) await homeDashboard(db, input.timezone).catch(() => null);
    const profile = getProfile(db);
    const tasks = listTasks(db);
    const meetings = listMeetings(db, now.date);
    const plan = currentPlan(db, now.date);
    const pending = latestPendingProposal(db);
    const baseVersion = currentPlanVersion(db, now.date);
    const history = recentMessages(db, 40);
    const ctx = {
      tasks,
      meetingsOn: (date: string) => (date === now.date ? meetings : listMeetings(db, date)),
      date: now.date,
      tomorrow: addDays(now.date, 1),
      now: now.time,
      kind: input.kind,
      source: ws === "demo" ? ("demo" as const) : ("nikki" as const),
      hasPlanToday: !!plan,
      planOn: (date: string) => currentPlan(db, date),
      userText: input.text,
      demo: ws === "demo",
      allowPlan: wantsPlan(
        input.text,
        !!pending?.plan,
        (() => {
          const last = [...history].reverse().find((m) => m.role === "assistant" && !m.meta.system);
          return !!last?.meta.questions?.length;
        })(),
      ),
      memoryDb: db,
      projectOn: (id: string) => getProject(db, id),
      projectTitles: listProjects(db).map((p) => p.title),
    };

    let resp: ModelResponse;
    let resolved: Resolved;
    let demoMeta: Record<string, unknown> = {};
    const weekly = input.kind === "weekly_review" ? weeklyFacts(db, input.timezone, tasks) : null;

    if (!provider && weekly) {
      // Demo mode has no model: the review is a plain summary of the app's own counts.
      resp = { ...emptyResponse(), message: weeklySummary(weekly) };
      demoMeta = { demo: true };
      resolved = resolveResponse(resp, ctx);
    } else if (!provider) {
      const lastAssistant = [...history].reverse().find((m) => m.role === "assistant" && !m.meta.system) ?? null;
      const demo = demoRespond({
        text: input.text,
        kind: input.kind,
        remainingUntil: input.remainingUntil,
        profile,
        tasks,
        meetings,
        plan,
        now: now.time,
        lastAssistant,
        learning: estimationInsight(tasks),
        tomorrow: { date: ctx.tomorrow, meetings: listMeetings(db, ctx.tomorrow) },
      });
      resp = demo.response;
      demoMeta = { demo: true, ...demo.meta };
      resolved = resolveResponse(resp, ctx);
      if (resolved.planErrors.length) {
        // Should not happen: the demo scheduler builds valid plans. Fail loudly.
        throw new UserFacingError("Demo planner produced an invalid plan.", 500, "demo_invalid", resolved.planErrors);
      }
    } else {
      const appState = buildAppState({
        profile,
        tasks,
        meetings,
        plan,
        proposal: pending,
        date: now.date,
        time: now.time,
        weekday: now.weekday,
        timezone: input.timezone,
        kind: input.kind,
        remainingUntil: input.remainingUntil,
        learning: estimationInsight(tasks),
        lastWrapUp: lastWrapUpBefore(db, now.date),
        wrapUpToday: wrapUpFor(db, now.date),
        tomorrow: {
          date: ctx.tomorrow,
          weekday: weekdayOf(ctx.tomorrow),
          plan: currentPlan(db, ctx.tomorrow),
          meetings: listMeetings(db, ctx.tomorrow),
        },
        upcoming: listMeetingsBetween(db, addDays(now.date, 2), addDays(now.date, 30)),
        declinedSuggestions: declinedForModel(db),
        facts: modelFacts(db, input.timezone, profile, tasks, input.text, weekly),
        appNote: plannerNote,
        itemAreas: effectiveItemAreas(db),
      });
      const messages: ProviderMessage[] = boundedHistory(history);
      const last = messages[messages.length - 1];
      last.content = `${last.content}\n\n${appState}`;

      // One brain, the skills this message needs (27 Dec): the core always, plus Money advisor, Outreach, Coach or
      // Watchman when the last few things the user said are about them.
      const skills = pickSkills(
        [...history.filter((m) => m.role === "user").map((m) => m.text), input.text ?? ""].filter(Boolean),
        input.kind ?? null,
      );
      const SYSTEM_PROMPT = systemPrompt(skills);
      let raw = await provider.generate({ system: SYSTEM_PROMPT, messages, schema: RESPONSE_JSON_SCHEMA });
      let parsed = parseModelJson(raw.text);
      let attempts = 1;
      // At most one repair round for malformed or invalid output — never unlimited retries.
      if (!parsed.ok) {
        messages.push({ role: "assistant", content: raw.text });
        messages.push({ role: "user", content: `The app couldn't read that response: ${parsed.errors.join("; ")}. Return the complete response again as valid JSON matching the schema.` });
        raw = await provider.generate({ system: SYSTEM_PROMPT, messages, schema: RESPONSE_JSON_SCHEMA });
        parsed = parseModelJson(raw.text);
        attempts++;
        if (!parsed.ok) throw new ProviderError("Claude returned a response the app couldn't understand. Please try again.", "invalid_output");
      }
      resp = parsed.value;
      resolved = resolveResponse(resp, ctx);
      if (resolved.planErrors.length && attempts < 2) {
        messages.push({ role: "assistant", content: raw.text });
        messages.push({
          role: "user",
          content: `The app checked your proposed plan and found problems:\n- ${resolved.planErrors.join("\n- ")}\nReturn the complete response again with a corrected plan (or plan: null with a question if it can't fit). Keep the same captured_items refs.`,
        });
        raw = await provider.generate({ system: SYSTEM_PROMPT, messages, schema: RESPONSE_JSON_SCHEMA });
        const retry = parseModelJson(raw.text);
        if (retry.ok) {
          resp = retry.value;
          resolved = resolveResponse(resp, ctx);
        }
      }
      if (resolved.planErrors.length) {
        resolved.notes.push(...resolved.planErrors.map((e) => `Plan check: ${e}`));
        resp = {
          ...resp,
          message: `${resp.message}\n\nI couldn't produce a plan that passes the app's checks (${resolved.planErrors[0]}). Could you tell me more about your available time, or should I try again?`,
        };
        resolved.draft = null;
        resolved.projectPlan = null;
        resolved.memoryUpdates = [];
      }
      // A plan for a goal goes through the expert review before it is shown (28 Dec): research, then a panel check.
      if (resolved.projectPlan && resp.project_plan) {
        const review = await reviewPlan(db, provider, { draft: resp.project_plan, said: input.text ?? "", today: now.date });
        if ("plan" in review) {
          const reviewed = { ...resp, project_plan: review.plan };
          const again = resolveResponse(reviewed, ctx);
          if (!again.planErrors.length && again.projectPlan) {
            resp = { ...reviewed, message: `${resp.message}\n\n${review.note}` };
            resolved = again;
          } else resp = { ...resp, message: `${resp.message}\n\nThe review panel's changes didn't pass the app's checks, so this is my own draft, not yet reviewed.` };
        } else resp = { ...resp, message: `${resp.message}\n\n${review.skipped}` };
      }
    }

    return persistTurn(db, { resp, resolved, demoMeta, weekly, pending, baseVersion, date: now.date, kind: input.kind, tz: input.timezone, said: input.text, viewer: input.viewer ?? { clientId: null, prevSeenAt: null } });
  } catch (err) {
    // Remove the user's message so a retry doesn't duplicate it; the client keeps the text.
    deleteMessage(db, userMsg.id);
    throw err;
  } finally {
    inFlight.delete(ws);
  }
}

function persistTurn(
  db: DB,
  a: {
    resp: ModelResponse;
    resolved: Resolved;
    demoMeta: Record<string, unknown>;
    weekly: WeeklyFacts | null;
    pending: Proposal | null;
    baseVersion: number;
    date: string;
    kind: TurnInput["kind"];
    tz: string;
    said?: string;
    viewer: Viewer;
  },
) {
  return db.transaction(() => {
    const { resolved, resp } = a;
    for (const t of resolved.newTasks) {
      createTask(db, t);
      const area = resolved.newTaskAreas.get(t.id);
      if (area) setItemArea(db, `task:${t.id}`, area);
    }
    for (const m of resolved.newMeetings) {
      createMeeting(db, m);
      const area = resolved.newTaskAreas.get(`meeting:${m.id}`);
      if (area) setItemArea(db, `meeting:${m.id}`, area);
    }
    // "Every Mon, Wed and Fri": the sessions become a weekly series that Nikki keeps four weeks ahead.
    if (resolved.newMeetings.length && a.said && seriesFromWords(db, a.said, resolved.newMeetings)) syncMeetingSeries(db, a.date);
    if (resolved.newMeetings.length) syncScheduleReminders(db, a.tz);
    // The app runs the requested actions itself; the receipts, not the model's wording, are the record.
    const receipts = runActions(db, resolved.actions, { tz: a.tz, viewer: a.viewer });
    if (resolved.newMeetings.length) receipts.unshift({ ok: true, text: meetingsReceipt(db, resolved.newMeetings, resolved.newTaskAreas) });
    const createdUndo = recordCreated(db, resolved.newTasks.map((t) => t.id));
    if (createdUndo) {
      receipts.unshift({
        ok: true,
        text: resolved.newTasks.length === 1 ? `Added “${resolved.newTasks[0].title}”${underArea(resolved.newTaskAreas.get(resolved.newTasks[0].id))}.` : `Added ${resolved.newTasks.length} tasks.`,
        undoId: createdUndo,
      });
    }
    let proposal: Proposal | null = null;
    let draft = resolved.draft;
    if (
      !draft &&
      a.pending?.plan &&
      a.pending.date >= a.date &&
      a.pending.basePlanVersion === currentPlanVersion(db, a.pending.date)
    ) {
      draft = a.pending.plan; // carry an unconfirmed plan forward while clarifying
    }
    // Newer suggestions win; carried-over pending ones are kept only for other fields.
    const carried = (a.pending?.contextSuggestions ?? []).filter((c) => c.status === "pending");
    resolved.contextSuggestions = filterSuggestions(db, getProfile(db), [...carried, ...resolved.contextSuggestions]);
    if (draft || resolved.projectPlan || resolved.memoryUpdates.length || resolved.taskChanges.length || resolved.contextSuggestions.length) {
      supersedePending(db);
      proposal = {
        id: newId("pr"),
        createdAt: nowIso(),
        status: "pending",
        date: draft?.date ?? a.date,
        kind: a.kind === "replan" ? "replan" : "plan",
        basePlanVersion: draft ? currentPlanVersion(db, draft.date) : a.baseVersion,
        plan: draft,
        taskChanges: resolved.taskChanges,
        contextSuggestions: resolved.contextSuggestions,
        warnings: resolved.notes,
        projectPlan: resolved.projectPlan,
        memoryUpdates: resolved.memoryUpdates,
      };
      saveProposal(db, proposal);
    }
    const message = addMessage(db, {
      role: "assistant",
      text:
        resp.message.trim() ||
        (resp.questions.length ? "A couple of quick questions:" : proposal ? "Here's the change. Tap Confirm, or just reply confirm." : "Got it."),
      meta: {
        ...a.demoMeta,
        kind: a.kind,
        questions: resp.questions.slice(0, 2),
        quickReplies: resp.quick_replies.map((q) => q.trim()).filter(Boolean).slice(0, 3),
        proposalId: proposal?.id,
        capturedTaskIds: resolved.newTasks.map((t) => t.id),
        addedMeetingIds: resolved.newMeetings.map((m) => m.id),
        notes: resolved.notes.length ? resolved.notes : undefined,
        receipts: receipts.length ? receipts : undefined,
        weekly: a.weekly ?? undefined,
      },
    });
    return { message, proposal };
  })();
}



/**
 * A change to the draft being worked on ("make it shorter", "use my other account", "include the link instead",
 * "save it"): applied to that draft, and the same draft card is shown again, updated. Null if there is no draft.
 */
async function draftEditMessage(db: DB, input: { text: string; kind: ChatMessage["meta"] extends infer M ? (M extends { kind?: infer K } ? K : never) : never; timezone: string }, e: { instruction: string; to: string; cc: string; subject: string; account: string; fileMode: DraftEdit["fileMode"]; attach: string; saveGmail: boolean }, category: string): Promise<ChatMessage | null> {
  const cur = currentDraft(db);
  if (!cur) return null;
  let accountId: string | undefined;
  let accountNote = "";
  if (e.account) {
    const all = usableAccounts(db, "gmail");
    const picked = pickAccounts(all, e.account);
    if (picked?.length === 1) accountId = picked[0].id;
    else accountNote = ` I couldn't tell which account you meant; your accounts are ${all.map((a) => a.email ?? a.label).join(" and ")}.`;
  }
  let text: string;
  let google: Record<string, unknown> = cur.google;
  try {
    const r = await editDraft(db, cur.draftId, { instruction: e.instruction, to: e.to, cc: e.cc, subject: e.subject, accountId, fileMode: e.fileMode, attach: e.attach, saveGmail: e.saveGmail }, { tz: input.timezone, linked: cur.linked, shown: shownDocs(db) });
    text = r.text + accountNote;
    const d = r.draft;
    google = {
      ...cur.google,
      accountId: d.accountId,
      accountIds: [d.accountId],
      subject: d.subject,
      draft: { ...(cur.google.draft as Record<string, unknown>), to: d.to, cc: d.cc, subject: d.subject, body: d.body, from: d.accountEmail, attachments: d.attachments, gmailAllowed: d.gmailAllowed, sendAllowed: d.sendAllowed },
      linkedFiles: r.linked,
      fetchedAt: new Date().toISOString(),
      source: `Changed by Nikki as you asked · not sent`,
    };
    delete google.attachAsk;
    delete google.attachWords;
    if (r.ask) Object.assign(google, { attachAsk: r.ask, attachWords: e.attach });
  } catch (err) {
    if (!(err instanceof UserFacingError)) throw err;
    text = err.message;
  }
  addMessage(db, { role: "user", text: input.text, meta: { kind: input.kind } });
  return addMessage(db, { role: "assistant", text, meta: { kind: input.kind, understood: category, google } as ChatMessage["meta"] });
}

/**
 * What was actually saved, from the records: "Added “Fitness class” on December 11, 14, 16 and 18, 5 PM–6 PM, under
 * Coaching. Nikki reminds you 30 minutes before each." Only says "under" or "reminds" when that is stored.
 */
function meetingsReceipt(db: DB, ms: Meeting[], areas: Map<string, AreaId>): string {
  const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  const t12 = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
  };
  const groups = new Map<string, Meeting[]>();
  for (const m of ms) {
    const k = `${m.title}|${m.start}|${m.end}`;
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  const map = JSON.parse(getSetting(db, "schedule_reminders") ?? "{}") as Record<string, string>;
  const parts = [...groups.values()].map((g) => {
    const days = g.map((m) => m.date).sort();
    const month = (d: string) => day(d).split(" ")[0];
    const dayList = days.every((d) => month(d) === month(days[0])) && days.length > 1
      ? `${month(days[0])} ${days.map((d) => Number(d.slice(8))).join(", ").replace(/, (\d+)$/, " and $1")}`
      : days.map(day).join(", ").replace(/, ([^,]+)$/, " and $1");
    const area = areas.get(`meeting:${g[0].id}`);
    const reminded = g.filter((m) => {
      const rid = map[`${m.date}|${m.title.trim().toLowerCase().replace(/\s+/g, " ")}|${m.start}`];
      return rid && (db.prepare("SELECT 1 FROM reminders WHERE id = ? AND status = 'pending'").get(rid) as unknown);
    }).length;
    const rem = reminded === 0 ? "" : g.length === 1 ? " Nikki will remind you 30 minutes before." : reminded === g.length ? " Nikki will remind you 30 minutes before each." : ` Nikki will remind you 30 minutes before ${reminded} of them.`;
    return `Added “${g[0].title}” on ${dayList}, ${t12(g[0].start)}–${t12(g[0].end)}${underArea(area)}.${rem}`;
  });
  return parts.join(" ");
}
