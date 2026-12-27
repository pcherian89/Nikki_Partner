import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getDb, getProfile, getSetting } from "./db.js";
import { UserFacingError } from "./errors.js";
import { localNow } from "./time.js";
import { resolveTimezone } from "./planOps.js";
import { addBrokers, decideLand, getBroker, landState, messageFor, removeBroker, saveLandSettings, STAGES, syncLandTasks, updateBroker } from "./land.js";

/** The land sale. Personal space only; every change is one you made with a tap or a sentence. */
export const landRouter = express.Router();
const db = () => getDb("personal");
const tz = () => resolveTimezone(getProfile(db()), getSetting(db(), "last_timezone") || "Asia/Kolkata");
const today = () => localNow(tz()).date;
const h = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new UserFacingError("Please check what you typed.", 400, "invalid");
  return r.data;
}
const state = () => {
  syncLandTasks(db(), today(), tz());
  return landState(db(), today());
};
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

landRouter.get("/api/land", h((_req, res) => res.json({ land: state() })));

landRouter.post(
  "/api/land/brokers",
  h((req, res) => {
    const b = parse(z.object({ text: z.string().min(2).max(6000) }), req.body);
    addBrokers(db(), b.text);
    res.json({ land: state() });
  }),
);

landRouter.patch(
  "/api/land/brokers/:id",
  h((req, res) => {
    const b = parse(
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        place: z.string().max(80).optional(),
        phone: z.string().max(20).optional(),
        priority: z.enum(["A", "B"]).optional(),
        stage: z.enum(STAGES as [string, ...string[]]).optional(),
        notFitReason: z.string().max(200).optional(),
        answers: z.record(z.string(), z.string().max(200)).optional(),
        feeTerms: z.string().max(300).optional(),
        priceView: z.string().max(200).optional(),
        notes: z.string().max(1000).optional(),
        exclusiveAsked: z.boolean().optional(),
        visitOn: Day.nullable().optional(),
      }),
      req.body,
    );
    updateBroker(db(), String(req.params.id), b as never, today());
    res.json({ land: state() });
  }),
);

landRouter.delete("/api/land/brokers/:id", h((req, res) => { removeBroker(db(), String(req.params.id)); res.json({ land: state() }); }));

/** "Sent": you sent the message yourself; the card moves to Message sent and a follow-up is planned. */
landRouter.post(
  "/api/land/brokers/:id/sent",
  h((req, res) => {
    const b = getBroker(db(), String(req.params.id));
    if (!b) throw new UserFacingError("That broker wasn't found.", 404, "not_found");
    if (b.stage === "not_contacted") updateBroker(db(), b.id, { stage: "message_sent" }, today());
    res.json({ land: state() });
  }),
);

landRouter.get("/api/land/brokers/:id/message", h((req, res) => {
  const b = getBroker(db(), String(req.params.id));
  if (!b) throw new UserFacingError("That broker wasn't found.", 404, "not_found");
  res.json({ text: messageFor(db(), b, req.query.kind === "followup" ? "followup" : "first") });
}));

landRouter.post(
  "/api/land/settings",
  h((req, res) => {
    const b = parse(z.object({ deadline: Day.nullable().optional(), start: Day.optional(), review: Day.optional(), priceLow: z.number().nonnegative().max(1e12).nullable().optional(), priceHigh: z.number().nonnegative().max(1e12).nullable().optional(), message: z.string().min(5).max(1000).optional(), followup: z.string().min(5).max(1000).optional() }), req.body);
    saveLandSettings(db(), b as never);
    res.json({ land: state() });
  }),
);

landRouter.post(
  "/api/land/decide",
  h((req, res) => {
    const b = parse(z.object({ key: z.string().min(1).max(80), choice: z.string().min(1).max(60) }), req.body);
    decideLand(db(), b.key, b.choice, today());
    res.json({ land: state() });
  }),
);
