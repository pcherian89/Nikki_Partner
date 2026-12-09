import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getDb, getProfile, getSetting } from "./db.js";
import { UserFacingError } from "./errors.js";
import { localNow } from "./time.js";
import { resolveTimezone } from "./planOps.js";
import { changeResponsibility, reviewHeadline, describe, listResponsibilities, needsAttention, promisesAsTasksOnce, removeRule, taskForPromise, usesLine } from "./handling.js";
import { addCommitment, deleteCommitment, editCommitment, getCommitment, listCommitments, setCommitmentStatus } from "./commitments.js";
import { getTask, updateTask } from "./db.js";
import { activeReminders, reanchorForTask } from "./reminders.js";
import { MAX_THREADS_ON_REQUEST, actOnFinding, filteredRecently, ignoreSender, listFindings, placeEmailTasksOnce, placementOf, reviewInbox, reviewSummary, sinceSummary } from "./inbox.js";
import { forgetHomeCache, whereThingsStand } from "./briefing.js";
import { actOnHome, homeDashboard, lastHomeItems, undoHome } from "./home.js";
import { AREAS, areaRows, isArea, setItemArea } from "./areas.js";
import { usableAccounts } from "./google/accounts.js";
import { getPrefs } from "./system/notifications.js";
import { controls } from "./system/controls.js";

/** Release 2: what Nikki is handling, commitments both ways, and Home's "where things stand". Personal space only. */
export const handlingRouter = express.Router();
const db = () => getDb("personal");
const tz = () => resolveTimezone(getProfile(db()), getSetting(db(), "last_timezone") || "Asia/Kolkata");
const h = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new UserFacingError("Invalid request.", 400, "invalid");
  return r.data;
}
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();

function handlingState() {
  const d = db();
  promisesAsTasksOnce(d);
  const today = localNow(tz()).date;
  return {
    stopped: controls(d).agentsPaused,
    responsibilities: listResponsibilities(d, { includeDone: true })
      .filter((r) => r.status !== "done" || (r.doneAt && Date.now() - Date.parse(r.doneAt) < 7 * 864e5))
      .map((r) => ({ ...r, plain: describe(r.kind, r.config, r.until, today), uses: usesLine(r.kind), attention: needsAttention(r) })),
    commitments: listCommitments(d, { includeClosed: true }),
    rules: getPrefs(d).rules,
    today,
  };
}

handlingRouter.get("/api/handling", h((_req, res) => res.json(handlingState())));
handlingRouter.post("/api/handling/:id", h((req, res) => {
  const b = parse(z.object({ action: z.enum(["pause", "resume", "remove"]) }), req.body);
  changeResponsibility(db(), String(req.params.id), b.action);
  res.json(handlingState());
}));
handlingRouter.delete("/api/handling/rules/:id", h((req, res) => {
  removeRule(db(), String(req.params.id));
  res.json(handlingState());
}));

handlingRouter.post("/api/commitments", h((req, res) => {
  const b = parse(z.object({ direction: z.enum(["mine", "theirs"]), what: z.string().min(1).max(200), who: z.string().max(80).optional(), due: Day }), req.body);
  const c = addCommitment(db(), { ...b, source: "manual" });
  if (c.direction === "mine") taskForPromise(db(), c.id); // your promise is a task "for someone"
  res.json(handlingState());
}));
handlingRouter.patch("/api/commitments/:id", h((req, res) => {
  const b = parse(z.object({ status: z.enum(["open", "done", "dropped"]).optional(), what: z.string().max(200).optional(), who: z.string().max(80).optional(), due: Day }), req.body);
  const id = String(req.params.id);
  if (b.what !== undefined || b.who !== undefined || b.due !== undefined) {
    const before = getCommitment(db(), id);
    const c = editCommitment(db(), id, b);
    // One responsibility: a new date on your promise is a new deadline on its task (and its reminders follow).
    if (before && c.direction === "mine" && c.taskId && c.due && c.due !== before.due && getTask(db(), c.taskId)) {
      updateTask(db(), c.taskId, { deadline: c.due });
      reanchorForTask(db(), c.taskId, tz());
    }
  }
  if (b.status) setCommitmentStatus(db(), id, b.status);
  res.json(handlingState());
}));
handlingRouter.delete("/api/commitments/:id", h((req, res) => {
  deleteCommitment(db(), String(req.params.id));
  res.json(handlingState());
}));

handlingRouter.get("/api/home/stand", h(async (req, res) => {
  res.json(await whereThingsStand(db(), tz(), { fresh: req.query.fresh === "1" }));
}));

// ---------- Home dashboard ----------

handlingRouter.get("/api/home", h(async (req, res) => {
  res.json(await homeDashboard(db(), tz(), { fresh: req.query.fresh === "1" }));
}));
handlingRouter.post("/api/home/act", h(async (req, res) => {
  const b = parse(z.object({ id: z.string().min(1).max(200), action: z.enum(["handled", "hide", "done", "received", "not_important", "task", "later"]), date: z.string().max(10).nullable().optional() }), req.body);
  let item = lastHomeItems().find((i) => i.id === b.id);
  if (!item) {
    await homeDashboard(db(), tz());
    item = lastHomeItems().find((i) => i.id === b.id);
  }
  const r = actOnHome(db(), tz(), item ?? { id: b.id }, b.action, b.date ?? null);
  res.json({ ...r, home: await homeDashboard(db(), tz()) });
}));
// ---------- areas ----------

handlingRouter.get("/api/areas/:id", h(async (req, res) => {
  const id = String(req.params.id);
  if (id !== "none" && !isArea(id)) throw new UserFacingError("Unknown area.", 404, "not_found");
  const today = localNow(tz()).date;
  const rows = areaRows(db(), tz(), today, id);
  const dash = await homeDashboard(db(), tz());
  const emails = [...(dash.next ? [dash.next] : []), ...lastHomeItems()].filter((i, n, a) => i.kind === "email" && a.findIndex((x) => x.id === i.id) === n && (id === "none" ? !i.area : i.area === id));
  res.json({ id, name: id === "none" ? "No area yet" : AREAS.find((a) => a.id === id)!.name, rows, emails, areas: AREAS });
}));
handlingRouter.post("/api/areas/assign", h(async (req, res) => {
  const b = parse(z.object({ id: z.string().min(1).max(420), area: z.string().max(40).nullable(), sender: z.string().max(320).nullish() }), req.body);
  if (b.area && !isArea(b.area)) throw new UserFacingError("Unknown area.", 400, "invalid");
  setItemArea(db(), b.id, b.area, b.sender ?? null);
  res.json({ ok: true, home: await homeDashboard(db(), tz(), { fresh: false }) });
}));
handlingRouter.post("/api/home/undo", h(async (req, res) => {
  const b = parse(z.object({ kind: z.enum(["restore", "reopen_task", "reopen_commitment", "remove_task", "unignore"]), id: z.string().min(1).max(420) }), req.body);
  undoHome(db(), tz(), b);
  res.json({ home: await homeDashboard(db(), tz()) });
}));

// ---------- inbox reviews (final release) ----------

/**
 * One honest line for Home about the email reviews: when the last one ran, which accounts it checked, what failed,
 * and whether reviews are scheduled. "Never run" and "off" are said plainly.
 */
export function reviewStatus(d: ReturnType<typeof db>, zone: string) {
  const { last } = sinceSummary(d, new Date(0).toISOString());
  const review = listResponsibilities(d).find((r) => r.kind === "inbox_review" && r.status !== "done") ?? null;
  const total = usableAccounts(d, "gmail").length;
  const stopped = controls(d).agentsPaused;
  const times = (review?.config as { times?: string[] } | undefined)?.times ?? [];
  const h12 = (t: string) => {
    const [hh, mm] = t.split(":").map(Number);
    return `${((hh + 11) % 12) + 1}${mm ? `:${String(mm).padStart(2, "0")}` : ""} ${hh < 12 ? "AM" : "PM"}`;
  };
  const schedule = !review ? "Automatic email reviews are off." : review.status === "paused" || stopped ? "Automatic email reviews are paused." : `Automatic reviews are on: ${[...times].sort().map(h12).join(", ").replace(/, ([^,]*)$/, " and $1")}.`;
  if (!total) return { state: "none" as const, line: "Gmail isn't connected, so I can't review your email.", schedule, scheduled: false };
  if (!last) return { state: "never" as const, line: "Your inbox hasn't been reviewed yet.", schedule, scheduled: !!review && review.status === "active" && !stopped };
  const now = localNow(zone).date;
  const at = new Date(last.at);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(at);
  const when = `${day === now ? "Today" : "On " + at.toLocaleDateString("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" })}, ${at.toLocaleTimeString("en-GB", { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true }).toUpperCase()}`;
  const checked = last.checked.length;
  const accounts = checked === 0 ? "No account could be checked." : checked === total ? (total === 1 ? "Your account was checked." : total === 2 ? "Both accounts checked." : `All ${total} accounts checked.`) : `${last.checked.join(" and ")} checked; ${last.missed.length ? `not checked: ${last.missed.join("; ")}` : `${total - checked} not checked`}.`;
  const problem = checked < total || !!last.aiNote;
  const extra = last.aiNote ? ` ${last.aiNote}` : last.leftOver ? ` ${last.leftOver} waiting for the next review.` : "";
  return { state: problem ? ("problem" as const) : ("ok" as const), line: `Last email review: ${when}. ${accounts}${extra}`, schedule, scheduled: !!review && review.status === "active" && !stopped };
}

function inboxState() {
  const d = db();
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const { last } = sinceSummary(d, since);
  const review = listResponsibilities(d).find((r) => r.kind === "inbox_review") ?? null;
  placeEmailTasksOnce(d, tz());
  return {
    findings: listFindings(d, { status: ["new", "kept", "done"], since, limit: 40 }).map((f) => ({ ...f, headline: reviewHeadline(f), placed: placementOf(d, f, tz()) })),
    last: last ? { ...last, summary: reviewSummary(last) } : null,
    filtered: filteredRecently(d, 2).length,
    review: review ? { id: review.id, status: review.status, plain: describe(review.kind, review.config, review.until, localNow(tz()).date) } : null,
    status: reviewStatus(d, tz()),
    gmail: usableAccounts(d, "gmail").length,
  };
}

handlingRouter.get("/api/inbox", h((_req, res) => res.json(inboxState())));
handlingRouter.get("/api/inbox/filtered", h((_req, res) => res.json({ items: filteredRecently(db(), 2) })));
handlingRouter.post("/api/inbox/findings/:id", h((req, res) => {
  const b = parse(z.object({ action: z.enum(["keep", "done", "dismiss", "not_important", "undo"]) }), req.body);
  const r = actOnFinding(db(), String(req.params.id), b.action, tz());
  res.json({ ...inboxState(), offer: r.offer ?? null });
}));
handlingRouter.post("/api/inbox/ignore", h((req, res) => {
  const b = parse(z.object({ sender: z.string().min(2).max(120) }), req.body);
  ignoreSender(db(), b.sender);
  res.json(inboxState());
}));
let reviewing = false;
handlingRouter.post("/api/inbox/review-now", h(async (_req, res) => {
  if (reviewing) throw new UserFacingError("A review is already running.", 409, "busy");
  reviewing = true;
  try {
    const r = await reviewInbox(db(), tz(), { maxThreads: MAX_THREADS_ON_REQUEST });
    forgetHomeCache();
    res.json({ ...inboxState(), result: reviewSummary(r) });
  } finally {
    reviewing = false;
  }
}));

/** Everything attached to one task: your promise, reminders, follow-ups and the email it came from. */
handlingRouter.get("/api/tasks/:id/linked", h((req, res) => {
  const d = db();
  const id = String(req.params.id);
  if (!getTask(d, id)) throw new UserFacingError("Task not found.", 404, "not_found");
  res.json({
    commitments: listCommitments(d, { includeClosed: true }).filter((c) => c.taskId === id),
    reminders: activeReminders(d, tz()).filter((r) => r.taskId === id || (r.anchor?.kind === "task_deadline" && r.anchor.id === id)),
    followUps: listResponsibilities(d).filter((r) => r.kind === "follow_up" && (r.config as { taskId?: string }).taskId === id).map((r) => ({ id: r.id, title: r.title, status: r.status })),
    emails: listFindings(d, { status: ["new", "kept", "done"], limit: 200 }).filter((f) => f.taskId === id).map((f) => ({ id: f.id, subject: f.subject, sender: f.sender, account: f.account, link: f.link, kind: f.kind, evidence: f.evidence })),
  });
}));
