import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getDb, getProfile, getSetting } from "./db.js";
import { UserFacingError } from "./errors.js";
import { localNow } from "./time.js";
import { resolveTimezone } from "./planOps.js";
import { changeResponsibility, describe, listResponsibilities, needsAttention, removeRule, usesLine } from "./handling.js";
import { addCommitment, deleteCommitment, editCommitment, listCommitments, setCommitmentStatus } from "./commitments.js";
import { whereThingsStand } from "./briefing.js";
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
  addCommitment(db(), { ...b, source: "manual" });
  res.json(handlingState());
}));
handlingRouter.patch("/api/commitments/:id", h((req, res) => {
  const b = parse(z.object({ status: z.enum(["open", "done", "dropped"]).optional(), what: z.string().max(200).optional(), who: z.string().max(80).optional(), due: Day }), req.body);
  const id = String(req.params.id);
  if (b.what !== undefined || b.who !== undefined || b.due !== undefined) editCommitment(db(), id, b);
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
