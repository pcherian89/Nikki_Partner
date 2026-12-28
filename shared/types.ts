// Types shared by the server and the browser app.

export type Workspace = "personal" | "demo";

export type TaskType = "action" | "idea" | "reference";
export type TaskStatus = "open" | "waiting" | "blocked" | "done";
/** How important a task is. Affects ordering only — never whether it can be ignored or deferred. */
export type TaskPriority = "high" | "normal" | "low";

export interface Task {
  id: string;
  title: string;
  notes: string;
  type: TaskType;
  status: TaskStatus;
  estimateMinutes: number | null;
  /** Only set when the user stated a real deadline. Never invented. */
  deadline: string | null;
  /** Optional time of day (HH:MM, local) for the deadline. Never a calendar event and never a work block. */
  deadlineTime: string | null;
  priority: TaskPriority;
  /** "If time allows": set only by the user, independent of priority. */
  optional: boolean;
  /** The day the user intends to work on it (rough weekly planning). */
  plannedDate: string | null;
  project: string | null;
  /** The long-term project (and milestone) this task belongs to, if any. */
  projectId: string | null;
  milestoneId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  source: "user" | "nikki" | "demo";
  /** Minutes the task really took (from the timer or entered by the user). */
  actualMinutes: number | null;
  /** Minutes tracked by the focus timer so far. */
  spentMinutes: number;
  /** Set while the focus timer is running. */
  timerStartedAt: string | null;
  /** How many times this was planned for a day and not finished (moved on instead). */
  rolloverCount: number;
  steps: TaskStep[];
}

export interface TaskStep {
  id: string;
  title: string;
  minutes: number | null;
  done: boolean;
}

export interface TaskDraft {
  id: string;
  taskId: string;
  format: string;
  title: string;
  content: string;
  nextStep: string;
  createdAt: string;
  demo: boolean;
}

export interface WrapUp {
  id: string;
  date: string;
  createdAt: string;
  doneTaskIds: string[];
  doneTitles: string[];
  tomorrowTaskIds: string[];
  note: string;
}

export interface EstimationInsight {
  /** Number of completed tasks with both an estimate and a real duration. */
  samples: number;
  /** Typical actual ÷ estimate (median). 1.0 = estimates are accurate. */
  factor: number | null;
  byProject: { project: string; factor: number; samples: number }[];
  recent: { title: string; estimate: number; actual: number }[];
}

export interface Profile {
  name: string;
  projects: string;
  goals: string;
  mainOutcome: string;
  commitments: string;
  workStart: string;
  workEnd: string;
  timezone: string;
  preferences: string;
  /** A short summary of who you are, your areas and your rules. Read by chat, email reviews and briefings. */
  aboutMe: string;
  updatedAt: string | null;
}

export const CONTEXT_FIELDS = [
  "name",
  "projects",
  "goals",
  "mainOutcome",
  "commitments",
  "workStart",
  "workEnd",
  "timezone",
  "preferences",
  "aboutMe",
] as const;
export type ContextField = (typeof CONTEXT_FIELDS)[number];

export interface Meeting {
  id: string;
  date: string;
  title: string;
  start: string;
  end: string;
  /** "calendar" = synced read-only from a linked calendar. */
  source?: "manual" | "calendar";
  feedId?: string | null;
}

export interface CalendarFeedInfo {
  id: string;
  name: string;
  /** The private link is never sent back to the browser in full. */
  urlHint: string;
  lastSyncAt: string | null;
  lastError: string | null;
  eventCount: number;
}

export type BlockKind = "focus" | "task" | "break" | "buffer" | "meeting";

export interface PlanBlock {
  id: string;
  start: string;
  end: string;
  kind: BlockKind;
  taskId: string | null;
  meetingId: string | null;
  title: string;
  /** The user asked for exactly this time (or set it by hand): it never moves automatically. */
  pinned?: boolean;
  /** The duration is a stand-in because the task has no estimate. Shown as "provisional". */
  provisional?: boolean;
}

export interface PlanDraft {
  date: string;
  mainOutcome: string;
  focusTaskId: string | null;
  focusWhy: string;
  supporting: { taskId: string; why: string }[];
  deferred: { taskId: string; why: string }[];
  reasons: string[];
  assumptions: string[];
  window: { start: string; end: string };
  workBudgetMinutes: number;
  blocks: PlanBlock[];
}

export interface Plan extends PlanDraft {
  id: string;
  version: number;
  status: "confirmed" | "superseded";
  createdAt: string;
  proposalId: string | null;
  source: "nikki" | "user-edit" | "demo";
}

/** What the user said happened in a planned block. Separate from the task's own status. */
export type BlockOutcome = "done" | "partial" | "skipped" | "rescheduled";

/**
 * Where a planned block stands in the day's history:
 * the four recorded outcomes, plus "unconfirmed" (its time came and nobody said what happened),
 * "replaced" (the task was finished, so a later block wasn't needed), "removed" (the task was deleted)
 * and "planned" (still ahead).
 */
export type HistoryStatus = BlockOutcome | "unconfirmed" | "replaced" | "removed" | "planned";

export interface HistoryItem {
  /** `${taskId}|${start}`: stable across plan versions, so edits to a block's end don't create duplicates. */
  key: string;
  date: string;
  taskId: string;
  title: string;
  start: string;
  end: string;
  /** The end it had when first planned (differs if it was extended or trimmed). */
  originalEnd: string;
  kind: "focus" | "task";
  status: HistoryStatus;
  /** True when the status comes from the user's own answer rather than being worked out. */
  recorded: boolean;
  note: string | null;
  plannedMinutes: number;
  /** Minutes of actual work recorded against this block (timer or confirmed), not its planned length. */
  workedMinutes: number;
  /** Still in the current plan for that day. */
  inCurrentPlan: boolean;
}

export interface WorkSession {
  id: string;
  taskId: string;
  date: string;
  startedAt: string | null;
  endedAt: string | null;
  minutes: number;
  /** timer = measured; reported = typed or said by the user; confirmed = "did it" for a planned block. */
  source: "timer" | "reported" | "confirmed";
  blockStart: string | null;
  note: string | null;
  /** False for uncertain timer time (left running, other device…) until the user confirms or corrects it. */
  verified: boolean;
}

/** A timer that is running right now, as the server sees it. */
export interface RunningTimer {
  taskId: string;
  title: string;
  startedAt: string;
  /** Elapsed minutes by the server's clock. */
  minutes: number;
  /** Why this elapsed time can't be trusted as real work (null = nothing doubtful). */
  doubt: "other_device" | "long_absence" | "too_long" | "crossed_day" | "past_day_end" | null;
}

/** What the app works out about each open task (so every screen and Nikki agree). */
export interface TaskMeta {
  /** Estimate minus verified recorded time. Null when there is no estimate (unknown stays unknown). */
  remainingMinutes: number | null;
  /** Verified minutes recorded against the task. */
  workedMinutes: number;
  sessionCount: number;
  /** overdue: deadline passed. at_risk: remaining effort doesn't fit before it. no_estimate: can't tell. */
  deadlineStatus: "overdue" | "at_risk" | "no_estimate" | "ok" | null;
  /** For at_risk: how many minutes short. */
  shortByMinutes: number | null;
}

export interface DaySummary {
  date: string;
  /** Open tasks on that day's list (assigned to it, or in its plan). */
  openIds: string[];
  doneCount: number;
  /** Work still to do on the list, from the known estimates. */
  remainingMinutes: number;
  /** Open tasks on the list with no estimate. */
  unknownEstimates: number;
  /** Work time already placed in blocks (for today, only what is still ahead). */
  scheduledMinutes: number;
  /** Free working time (for today, from now), after meetings. */
  availableMinutes: number;
  /** Time taken by meetings inside the working window. */
  fixedMinutes: number;
}

export interface NextSuggestion {
  taskId: string;
  reason: string;
}

export interface TaskChange {
  id: string;
  taskId: string;
  change: "update" | "complete" | "waiting" | "blocked" | "reopen" | "delete" | "unschedule";
  title: string | null;
  estimateMinutes: number | null;
  deadline: string | null;
  plannedDate?: string | null;
  notes: string | null;
  reason: string;
}

export interface ContextSuggestion {
  id: string;
  field: ContextField;
  /** add: append a line to a list field; remove: delete that line; set: replace a single value. */
  action?: "add" | "remove" | "set";
  value: string;
  reason: string;
  status: "pending" | "saved" | "dismissed";
  /** The field's saved value when the suggestion was made (for showing a before/after). */
  current?: string;
}

export interface Proposal {
  id: string;
  createdAt: string;
  status: "pending" | "confirmed" | "discarded" | "superseded" | "stale";
  date: string;
  kind: "plan" | "replan";
  basePlanVersion: number;
  plan: PlanDraft | null;
  taskChanges: TaskChange[];
  contextSuggestions: ContextSuggestion[];
  warnings: string[];
  memoryUpdates?: MemoryUpdate[];
  /** A project to create or revise (confirmed with the same Confirm as a plan). */
  projectPlan?: ProjectDraft | null;
}

/** The app's own record of one chat action: what really happened, whatever the model said. */
export interface Receipt {
  ok: boolean;
  text: string;
  taskId?: string;
  undoId?: string;
  /** A refused action the user can still choose to run (e.g. record overlapping time anyway). */
  retry?: Record<string, unknown>;
  retryLabel?: string;
  needsPreview?: boolean;
  needsChoice?: "switch";
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  meta: {
    questions?: string[];
    proposalId?: string;
    capturedTaskIds?: string[];
    addedMeetingIds?: string[];
    demo?: boolean;
    notes?: string[];
    exampleAnswer?: string;
    demoPhase?: string;
    demoInfo?: unknown;
    kind?: "chat" | "replan" | "review" | "wrapup" | "weekly_review";
    system?: boolean;
    quickReplies?: string[];
    receipts?: Receipt[];
    /** Weekly review: the app's own counts, shown with Nikki's summary. */
    weekly?: WeeklyFacts;
    /** Phase 1A: an email or calendar answer from connected Google accounts (headers only; see server/google/chat.ts). */
    google?: Record<string, any>;
    /** Release 3: a Google change (calendar event, email to send) shown with its live status and, if needed, buttons. */
    calendarAction?: { id: string; paramsHash: string; status: string; approveLabel?: string; consequential?: boolean };
  };
}

export interface AppState {
  workspace: Workspace;
  liveAvailable: boolean;
  model: string | null;
  authRequired: boolean;
  today: string;
  now: string;
  weekday: string;
  timezone: string;
  profile: Profile;
  tasks: Task[];
  meetings: Meeting[];
  plan: Plan | null;
  planVersions: { version: number; createdAt: string; source: string }[];
  proposal: Proposal | null;
  /** Set when the last plan is from an earlier day and has unfinished work. */
  newDay: { lastPlanDate: string; unfinishedTaskIds: string[] } | null;
  messages: ChatMessage[];
  hasAnyData: boolean;
  /** Set when the server's data isn't on permanent storage (it would be lost on the next update). */
  storageWarning: string | null;
  /** The frontend build the server is serving (see server/build.ts). */
  buildId: string | null;
  /** The server's clock, so a device with a wrong clock still shows the right elapsed time. */
  serverNow: string;
  running: RunningTimer | null;
  /** Uncertain timer time waiting for the user to confirm or correct. */
  checks: WorkSession[];
  projects: ProjectView[];
  memory: MemoryItem[];
  reminders: Reminder[];
  notifications: NotificationStatus;
  taskMeta: Record<string, TaskMeta>;
  /** Which of your areas each item belongs to, by id ("task:<id>", "commitment:<id>", "reminder:<id>", "email:…"). */
  itemAreas: Record<string, string>;
  /** Money and the recovery plan (Home's Money section). */
  money: MoneyState;
  /** The land sale (personal space only; null elsewhere). */
  land: LandState | null;
  /** One responsibility (final release): what is attached to a task: your promise, and the email it came from. */
  taskLinks?: Record<string, TaskLinks>;
  /** Today and the next six days, computed once for Today, Tomorrow and Week. */
  days: DaySummary[];
  /** Unfinished tasks from earlier days, visible until decided. Never assigned automatically. */
  carryovers: string[];
  suggestion: NextSuggestion | null;
  /** Today's planned blocks that already began or were rescheduled/removed — the day's record. */
  history: HistoryItem[];
  /** Actual work recorded today. */
  sessions: WorkSession[];
  drafts: TaskDraft[];
  /** Today's evening wrap-up, if done. */
  wrapUpToday: WrapUp | null;
  /** The most recent wrap-up from an earlier day (used for the morning check-in). */
  lastWrapUp: WrapUp | null;
  learning: EstimationInsight;
  tomorrow: { date: string; weekday: string; plan: Plan | null; meetings: Meeting[] };
  /** Commitments after today (next 30 days). */
  upcoming: Meeting[];
  calendars: CalendarFeedInfo[];
  /** Secret token for the "Nikki in your calendar" subscription link, or null if not created. */
  nikkiFeedToken: string | null;
  /** Google services that can be read right now (personal workspace only). */
  connected?: { gmail: boolean; calendar: boolean };
}

export interface ApiError {
  error: string;
  code?: string;
  details?: string[];
}

/** What keeping going past a planned block would do to the rest of today. */
export interface OverrunPreview {
  needed: boolean;
  taskId: string;
  blockEnd: string | null;
  newEnd: string | null;
  minutes: number;
  fixed: { title: string; start: string; pinned: boolean } | null;
  shifted: { taskId: string | null; title: string; from: string; to: string }[];
  dropped: { taskId: string | null; title: string }[];
  capped: boolean;
}

/** Something to remember at a time. Separate from tasks, deadlines, scheduled blocks and commitments. */
export interface Reminder {
  id: string;
  title: string;
  taskId: string | null;
  projectId: string | null;
  /** When it fires (UTC instant). Shown in the user's timezone. */
  remindAt: string;
  /** Local date and time it was set for, in the timezone it was created in. */
  localDate: string;
  localTime: string;
  /** Set when the time follows a task deadline (kept in step if the deadline moves). */
  anchor: { kind: "task_deadline" | "project_target"; id: string; offsetMinutes: number; atTime: string | null } | null;
  /** pending: waiting. due: time has come, not yet dealt with. */
  status: "pending" | "due" | "done" | "cancelled";
  source: "user" | "nikki" | "demo";
  createdAt: string;
  firedAt: string | null;
  doneAt: string | null;
  /** Where it was delivered: "in-app" always once due; "push" only when a device actually received the send. */
  channels: string[];
}

export interface NotificationStatus {
  /** Server can send notifications to closed apps (library + keys present). */
  pushAvailable: boolean;
  /** Devices that turned notifications on. */
  subscriptions: number;
  /** This device is one of them. */
  thisDevice: boolean;
  /** A test was sent, and the device confirmed it received it. Only then is closed-app delivery known to work. */
  verified: boolean;
  lastTestAt: string | null;
  lastAckAt: string | null;
}

export type ProjectStatus = "active" | "paused" | "completed" | "archived";

export interface Milestone {
  id: string;
  projectId: string;
  title: string;
  targetDate: string | null;
  status: "open" | "done";
  position: number;
  doneAt: string | null;
}

export interface Project {
  id: string;
  title: string;
  goal: string;
  targetDate: string | null;
  status: ProjectStatus;
  assumptions: string[];
  dependencies: string[];
  source: "user" | "nikki" | "demo";
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  milestones: Milestone[];
}

/** Progress comes only from real task and milestone states, plus recorded time. Never an estimated percentage. */
export interface ProjectProgress {
  tasksTotal: number;
  tasksDone: number;
  milestonesTotal: number;
  milestonesDone: number;
  workedMinutes: number;
  lastWorkedAt: string | null;
  /** Open tasks in the project not yet assigned to a day. */
  unassigned: number;
  /** The next few things to work on (earliest open milestone first). */
  nextActionIds: string[];
  overdueMilestoneIds: string[];
}

/** A number that shows a plan is working (27 Dec): what you reported last, against the target. */
export interface ProjectMeasure {
  id: string;
  name: string;
  unit: string;
  target: number | null;
  /** The stated start, or the first value you reported. */
  start: number | null;
  latest: number | null;
  latestDate: string | null;
  count: number;
  /** Start → target, 0–100; null until there's a value and a target. */
  pct: number | null;
  history: { value: number; date: string }[];
}

export interface ProjectView extends Project {
  progress: ProjectProgress;
  measures: ProjectMeasure[];
}

/** A proposed new project, or a revision of an existing one. Nothing is saved until the user confirms. */
export interface ProjectDraft {
  /** Set when revising an existing project. */
  projectId: string | null;
  title: string;
  goal: string;
  targetDate: string | null;
  assumptions: string[];
  dependencies: string[];
  milestones: { id: string | null; ref: string; title: string; targetDate: string | null; remove?: boolean }[];
  tasks: { ref: string; title: string; milestoneRef: string | null; priority: TaskPriority; estimateMinutes: number | null }[];
  /** The numbers to track (new ones only; existing ones are kept). */
  measures?: { name: string; unit: string; target: number | null }[];
  reason: string;
}

export type MemoryKind = "focus" | "priority" | "commitment" | "goal" | "constraint" | "decision" | "paused" | "idea";
/** confirmed: the user said it's true. tentative: an idea or a maybe. assumption: something Nikki is assuming. recommendation: Nikki's advice.
 *  approved: a decision the user accepted. outdated: no longer true (kept so it can be reviewed, never used for advice). */
export type MemoryStatus = "confirmed" | "tentative" | "assumption" | "recommendation" | "approved" | "outdated";

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  text: string;
  status: MemoryStatus;
  /** Why (mainly for decisions). */
  rationale: string;
  source: "user" | "nikki";
  projectId: string | null;
  /** Tentative things stop being used after this date unless the user keeps them. */
  reviewAfter: string | null;
  createdAt: string;
  updatedAt: string;
  /** True when reviewAfter has passed: still shown to the user, no longer given to Nikki as context. */
  stale: boolean;
}

/** A change Nikki proposes to what she remembers. Applied only when the user confirms. */
export interface MemoryUpdate {
  id: string;
  op: "add" | "update" | "outdate" | "remove";
  /** The item changed (update, outdate, remove). */
  itemId: string | null;
  kind: MemoryKind;
  text: string;
  status: MemoryStatus;
  rationale: string;
  projectId: string | null;
  reviewAfter: string | null;
  reason: string;
}

/** Numbers for the weekly review, counted by the app from real records. */
export interface WeeklyFacts {
  from: string;
  to: string;
  completed: { id: string; title: string; minutes: number; projectTitle: string | null }[];
  unfinished: { id: string; title: string; plannedDate: string | null }[];
  recordedMinutes: number;
  uncheckedMinutes: number;
  perDay: { date: string; minutes: number }[];
  projects: {
    id: string;
    title: string;
    status: ProjectStatus;
    minutesThisWeek: number;
    tasksDoneThisWeek: number;
    milestonesDoneThisWeek: number;
    daysSinceWorked: number | null;
    overdueMilestones: number;
    nextActionTitles: string[];
  }[];
  limitedAttention: string[];
  upcoming: { deadlines: { title: string; date: string }[]; commitments: number; reminders: number };
  decisionsThisWeek: { text: string }[];
  decisionsToReview: { text: string }[];
  dataGaps: string[];
}

export interface TaskLinks {
  promisedTo?: string | null;
  fromEmail?: { sender: string; subject: string; account: string; link: string | null; kind: string } | null;
}

/** The email's text says something is attached ("please find attached", "enclosed", "see the attachment"). */
/** True when the text says something is attached and doesn't instead carry a Google Drive/Docs link to the file. */
export const mentionsAttachment = (text: string) => /\b(attached|attaching|enclosed|attachments?)\b/i.test(text ?? "") && !/https:\/\/(?:docs|drive)\.google\.com\//i.test(text ?? "");
/** True when the text promises a link ("here is the link", "link below") but has no web address in it. */
export const mentionsMissingLink = (text: string) => /\b(?:the|a|this|that) link\b|\blink (?:below|above|here)\b|\bhere(?:'s| is) the link\b/i.test(text ?? "") && !/https?:\/\/\S+/i.test(text ?? "");
/**
 * Gaps left to fill in a draft: "[Drive link]", "[date]", "[amount]", "[Name]", "<insert link>". A draft with one is
 * incomplete, so it can't be sent until the gap is filled (the draft card and the send step say which).
 */
export function placeholdersIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of (text ?? "").matchAll(/\[([^\[\]\n]{1,40})\]|<((?:insert|add|your|link|date|name|amount)[^<>\n]{0,36})>|\{\{?([^{}\n]{1,40})\}?\}/gi)) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    // Not a gap: a number like [1], a bare x/tick box, or an address or link written in brackets.
    if (!/[a-z]/i.test(inner) || /^[x✓ ]$/i.test(inner) || /https?:|@|www\./i.test(inner)) continue;
    out.add(m[0]);
  }
  return [...out].slice(0, 5);
}
export const placeholderWarning = (gaps: string[]) => `This draft still has ${gaps.length === 1 ? "a gap" : "gaps"} to fill in: ${gaps.join(", ")}. Fill ${gaps.length === 1 ? "it" : "them"} in, or ask Nikki to, before sending.`;
export const MISSING_LINK = "This email mentions a link, but there's no link in it. Add the link, or change the text, before sending.";
export const MISSING_ATTACHMENT = "This email says something is attached, but nothing is attached yet. Attach the file, or change the text, before sending.";

// ---------- Money and the recovery plan ----------

export type GoalStatus = "achieved" | "off_track" | "blocked" | "unknown" | "at_risk" | "on_track" | "ahead" | "upcoming";
export interface MilestoneView {
  id: string;
  metric: string;
  status: GoalStatus;
  line: string;
  /** What evidence counts (from the plan). */
  evidence: string;
  targetDate: string | null;
  /** How you update it: a number (count), "done" with evidence (verified), or nothing (Nikki works it out). */
  input: "count" | "verified" | "amount" | null;
  value: number | null;
  verified: boolean;
  asOf: string | null;
}
export interface GoalStatusView {
  id: string;
  name: string;
  status: GoalStatus;
  line: string;
  milestones?: MilestoneView[];
}
export interface MoneyAsk {
  kind: "balance" | "bank" | "salary_day" | "card_day" | "month_close" | "bill_paid";
  text: string;
  /** For a day-of-month question: the repeating bill or income it sets. */
  id?: string;
}
export interface MoneySuggestion {
  id: string;
  rule: string;
  title: string;
  why: string;
  area: string | null;
  goalId: string | null;
  date: string | null;
  taskId: string | null;
  done: boolean;
}
export interface WeekReview {
  sunday: string;
  cashNow: number | null;
  cashWeekAgo: number | null;
  bills: { title: string; amount: number; date: string }[];
  goals: { name: string; status: GoalStatus }[];
  priorities: string[];
  /** Against the plan (27 Dec): is this month's spending on pace, and what a saving could do. Code-written lines. */
  vsPlan: string[];
}
export interface NextPlanDraft {
  from: string;
  to: string;
  status: "proposed" | "approved" | "skipped";
  made: string;
  items: { date: string; title: string; area: string; goalId: string | null; session: boolean }[];
}
export type FillInKind = "cards" | "balance" | "bank";
export interface MoneyCard {
  id: string;
  name: string;
  owed: number | null;
  owedAsOf: string | null;
  apr: number | null;
  minimum: number | null;
  dueDay: number | null;
}
/** The money advisor's proposal for this month (27 Dec), from last month's real spending. Amounts in paise. */
export interface MonthAdvice {
  month: string;
  basedOn: string;
  /** basedOn is the current month, not yet finished. */
  soFar: boolean;
  income: number;
  incomeBasis: string;
  /** Bills that are certainly due that month (the EMI that depends on the bank is in emiIfDue, not here). */
  bills: number;
  billList: { title: string; amount: number; date: string | null }[];
  /** The education loan EMI if the bank doesn't pause it; after = what's left of the month once it is paid. */
  emiIfDue: { amount: number; after: number } | null;
  lastMonthSpend: number;
  budget: number;
  budgetBasis: string;
  fromPlan: boolean;
  planClosing: number | null;
  reserve: number;
  extra: number;
  extraTo: string | null;
  extraWhy: string | null;
  categories: { category: string; lastMonth: number; proposed: number }[];
  lines: string[];
  approved: boolean;
}
export interface MoneyState {
  active: boolean;
  /** `targetsEnd`: the last day of the plan's last monthly target, which can be later than its steps' `end`. */
  plan: { name: string; start: string; end: string; targetsEnd?: string | null } | null;
  /** All amounts are whole paise. null cash = no balance reported yet (unknown, not zero). */
  /** amount = the balance you gave (balance) plus money in (afterIn) less money out (afterOut) you told Nikki since. */
  cash: { amount: number; asOfDate: string; stale: boolean; ageDays: number; missing: string[]; balance?: number; afterIn?: number; afterOut?: number; gap?: { since: string; sinceAmount: number; expected: number; gap: number } | null } | null;
  safe: {
    spendable: number;
    shortfall: number;
    horizonEnd: string;
    horizonReason: "next income" | "30 days";
    ifEmiDue: { spendable: number; shortfall: number; emi: number; date: string | null } | null;
    /** False when the balance is more than 3 days old: show the facts and ask for today's balance, never a shortfall or limit. */
    trusted: boolean;
    /** The plan's everyday allowance per day, a guide while the balance can't be trusted. */
    planPerDay: number;
    lines: { label: string; amount: number; date: string | null }[];
    /** Living budget from the last balance to horizonEnd: spent so far, left, per day, and how far over. */
    living: { since: string; budget: number; spent: number; left: number; perDay: number; over: number } | null;
    /** Spending limit until horizonEnd: the plan's everyday allowance, or less when cash can't cover it (tight). */
    limit: { total: number; perDay: number; days: number; planPerDay: number; tight: boolean } | null;
  } | null;
  /** Credit cards you told Nikki about (debt, never cash): owed now, APR, monthly minimum, due day. Highest APR first. */
  cards: MoneyCard[];
  /** Total owed on cards whose balance you gave (null when none given). */
  cardDebt: number | null;
  /** What carrying the card debt costs a month at the usual Indian card rates (3.5%–3.75% a month), an estimate. */
  cardInterest?: { low: number; high: number } | null;
  /** Open tasks that take an answer right on the task (a small form), e.g. the card register. */
  fillIns: { taskId: string; kind: FillInKind }[];
  /** This month's spending by category (expenses you told Nikki about), largest first. */
  spendByCategory: { category: string; amount: number }[];
  nextBills: { title: string; amount: number; date: string | null; conditional: boolean }[];
  month: { month: string; income: number; spend: number; debtPaid: number; /** Balance changes you didn't tell Nikki about this month (+ more in / − more out). */ untold?: number; targetIncome: number | null; targetSpend: number | null; targetClosing: number | null } | null;
  goals: GoalStatusView[];
  asks: MoneyAsk[];
  moratorium: "approved" | "pending" | "denied" | "unknown";
  /** Next steps Nikki added to your tasks after something changed (last 7 days). */
  suggestions: MoneySuggestion[];
  /** Sunday to Tuesday, until you mark it done. */
  review: WeekReview | null;
  /** Two weeks before the plan ends: the next 30 days for your approval. */
  nextPlan: NextPlanDraft | null;
  /** Every month, plan or no plan. */
  advice: MonthAdvice | null;
}
export interface MoneyDetail extends MoneyState {
  accounts: { id: string; alias: string; kind: string; balance: { amount: number; asOfDate: string; snapshotId: string } | null }[];
  totalSnapshot: { amount: number; asOfDate: string; snapshotId: string } | null;
  entries: { id: string; date: string; kind: string; category: string; amount: number; account: string | null; toAccount: string | null; note: string; inSnapshot: boolean }[];
  upcoming: { id: string; direction: "in" | "out"; title: string; amount: number | null; date: string | null; month: string | null; confirmed: boolean; conditional: boolean }[];
  earmarks: { id: string; name: string; amount: number }[];
  livingMonthly: number;
  loanRelief: { status: string; from: string | null; until: string | null; written: boolean };
  baseline: { conditionalOn: string; months: { month: string; income: number; closing: number }[] } | null;
  closedMonths: { month: string; income: number; spend: number; debtPaid: number; closing: number }[];
  planProgress: { total: number; done: number; onList: number; sessions: number; nextUp: { id: string; title: string; date: string | null }[] } | null;
  windowDay: string | null;
}

// ---------- the land sale (27 Dec) ----------
export type LandStage = "not_contacted" | "message_sent" | "replied" | "working" | "buyer_enquiry" | "site_visit" | "not_fit";
export interface LandBroker {
  id: string;
  name: string;
  place: string;
  phone: string;
  priority: "A" | "B";
  stage: LandStage;
  notFitReason: string;
  /** The five questions, by index ("0".."4"), each with the broker's answer in a few words. */
  answers: Record<string, string>;
  feeTerms: string;
  priceView: string;
  notes: string;
  exclusiveAsked: boolean;
  messagedOn: string | null;
  visitOn: string | null;
}
export interface LandState {
  active: boolean;
  brokers: LandBroker[];
  /** Targets counted from the broker cards, never typed by hand. */
  counters: { key: string; label: string; n: number; target: number; by: string }[];
  /** A realistic timeline counted forward from the outreach start (typical ranges, not promises). */
  checkpoints: { label: string; earliest: string; likely: string; done: boolean; late: boolean }[];
  /** How your deadline compares with that timeline (null without a deadline). */
  deadlineNote?: string | null;
  /** Real decisions only: the deadline question, exclusive rights asked, the review's "widen the search?". */
  decisions: { key: string; text: string; choices: string[] }[];
  start: string;
  review: string;
  deadline: string | null;
  priceLow: number | null;
  priceHigh: number | null;
  message: string;
  followup: string;
  /** Open land sale tasks due today or earlier. */
  todo: number;
  /** One line for Home, the morning note and Nikki's summary. */
  line: string;
}
