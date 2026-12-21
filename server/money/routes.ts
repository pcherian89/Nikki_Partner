import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getDb, getProfile, getSetting, setSetting } from "../db.js";
import { UserFacingError } from "../errors.js";
import { localNow } from "../time.js";
import { resolveTimezone } from "../planOps.js";
import { logActivity } from "../system/activity.js";
import { markBillPaid, setReserveAside, addEntry, addSnapshot, correctSnapshot, ensureAccount, findAccount, getMoratorium, removeSnapshot, setMoratorium, undoEntry, updateTemplate } from "./ledger.js";
import { getPlanMeta, loadPlan, parseSeed, summarise } from "./plan.js";
import { moneyDetail } from "./summary.js";
import { setMilestone } from "./health.js";
import { approveNextPlan, closeMonth, removeAdded, markWeekReviewed, raiseEvent, skipNextPlan } from "./rules.js";

/** Money and the recovery plan. Personal space only; every change is one you made with a tap. */
export const moneyRouter = express.Router();
const db = () => getDb("personal");
const today = () => localNow(resolveTimezone(getProfile(db()), getSetting(db(), "last_timezone") || "Asia/Kolkata")).date;
const h = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new UserFacingError("Please check the amount and date.", 400, "invalid");
  return r.data;
}
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Rupees from the app (a number, up to 2 decimals) to whole paise. */
const Rupees = z.number().positive().max(1e9).transform((n) => Math.round(n * 100));
const Name = z.string().trim().min(1).max(40);
const detail = () => moneyDetail(db(), today());

moneyRouter.get("/api/money", h((_req, res) => res.json({ money: detail() })));

moneyRouter.post(
  "/api/money/balance",
  h((req, res) => {
    const b = parse(z.object({ amount: Rupees, account: Name.nullable().optional(), date: Day.optional() }), req.body);
    const d = db();
    const date = b.date && b.date <= today() ? b.date : today();
    const acc = b.account ? ensureAccount(d, b.account, "bank") : null;
    addSnapshot(d, { scope: acc ? "account" : "total", accountId: acc?.id ?? null, amount: b.amount, asOfDate: date, source: "app" });
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/entry",
  h((req, res) => {
    const b = parse(
      z.object({ kind: z.enum(["receipt", "expense", "transfer", "debt_payment"]), amount: Rupees, category: z.string().trim().min(1).max(30).default("other"), date: Day.optional(), account: Name.nullable().optional(), toAccount: Name.nullable().optional(), inSnapshot: z.boolean().default(false), note: z.string().max(200).default("") }),
      req.body,
    );
    const d = db();
    const date = b.date && b.date <= today() ? b.date : today();
    const acc = b.account ? (findAccount(d, b.account) ?? ensureAccount(d, b.account, "bank")) : null;
    const to = b.toAccount ? (findAccount(d, b.toAccount) ?? ensureAccount(d, b.toAccount, b.kind === "debt_payment" ? "card" : "bank")) : null;
    addEntry(d, { date, kind: b.kind, category: b.category, amount: b.amount, accountId: acc?.id ?? null, toAccountId: to?.id ?? null, inSnapshot: b.inSnapshot, note: b.note });
    res.json({ money: detail() });
  }),
);

moneyRouter.post("/api/money/entries/:id/undo", h((req, res) => { undoEntry(db(), String(req.params.id)); res.json({ money: detail() }); }));
moneyRouter.post("/api/money/balances/:id/undo", h((req, res) => { removeSnapshot(db(), String(req.params.id)); res.json({ money: detail() }); }));
moneyRouter.post(
  "/api/money/balances/:id/correct",
  h((req, res) => {
    const b = parse(z.object({ amount: Rupees }), req.body);
    correctSnapshot(db(), String(req.params.id), b.amount);
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/relief",
  h((req, res) => {
    const b = parse(z.object({ status: z.enum(["approved", "pending", "denied"]), until: Day.nullable().optional(), written: z.boolean().default(false) }), req.body);
    const cur = getMoratorium(db());
    setMoratorium(db(), { status: b.status, from: b.status === "approved" ? (cur.from ?? today()) : null, until: b.status === "approved" ? (b.until ?? null) : null, written: b.status === "approved" && b.written }, today());
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/due-day",
  h((req, res) => {
    const b = parse(z.object({ id: z.string().min(1).max(80), day: z.number().int().min(1).max(31) }), req.body);
    updateTemplate(db(), b.id, { dayOfMonth: b.day, confirmed: true }, today().slice(0, 7));
    res.json({ money: detail() });
  }),
);

/** Deletes every money record (balances, entries, accounts, bills, reserves). The plan and its tasks stay. */
moneyRouter.post(
  "/api/money/delete-all",
  h((req, res) => {
    const b = parse(z.object({ confirm: z.literal("DELETE") }), req.body);
    void b;
    const d = db();
    d.transaction(() => {
      for (const t of ["fin_entries", "fin_snapshots", "fin_due", "fin_earmarks", "fin_accounts"]) d.prepare(`DELETE FROM ${t}`).run();
      for (const k of ["fin_moratorium", "fin_living_monthly", "fin_living_override"]) setSetting(d, k, "");
    })();
    logActivity(d, "user", "money.deleted_all");
    res.json({ money: detail() });
  }),
);

// ---------- the plan file ----------

moneyRouter.post(
  "/api/money/milestone",
  h((req, res) => {
    const b = parse(z.object({ goalId: z.string().min(1).max(60), id: z.string().min(1).max(60), n: z.number().int().min(0).max(100000).optional(), verified: z.boolean().optional(), amount: z.number().min(0).max(1e9).optional(), note: z.string().max(200).optional() }), req.body);
    if (!db().prepare("SELECT 1 FROM fin_goals WHERE id = ?").get(b.goalId)) throw new UserFacingError("That goal isn't in your plan.", 404, "not_found");
    if (b.amount !== undefined) {
      const meta = getPlanMeta(db());
      if (meta) setReserveAside(db(), meta.planId, Math.round(b.amount * 100));
      return void res.json({ money: detail() });
    }
    setMilestone(db(), b.goalId, b.id, b.verified !== undefined ? { verified: b.verified } : { n: b.n ?? 0 }, today(), b.note ?? "");
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/suggestions/:id",
  h((req, res) => {
    const b = parse(z.object({ action: z.enum(["remove"]) }), req.body);
    removeAdded(db(), String(req.params.id));
    res.json({ money: detail() });
  }),
);

/** "Something changed": an interview, a job offer, a coaching client, a property offer, move costs. */
moneyRouter.post(
  "/api/money/event",
  h((req, res) => {
    const b = parse(z.object({ rule: z.enum(["JOB-INTERVIEW", "JOB-OFFER", "COACH-CHANGE", "PROPERTY-OFFER", "MOVE-GAP"]), note: z.string().max(200).optional() }), req.body);
    const n = raiseEvent(db(), b.rule, `${today()}:${(b.note ?? "").slice(0, 40)}`, today(), b.note?.trim() || "You told Nikki.");
    res.json({ money: detail(), suggested: n });
  }),
);

moneyRouter.post(
  "/api/money/review-done",
  h((req, res) => {
    const b = parse(z.object({ sunday: Day }), req.body);
    markWeekReviewed(db(), b.sunday);
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/close-month",
  h((req, res) => {
    const b = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), closing: z.number().min(0).max(1e9).transform((n) => Math.round(n * 100)).optional() }), req.body);
    if (b.month >= today().slice(0, 7)) throw new UserFacingError("A month can be closed once it has ended.", 400, "invalid");
    if (!closeMonth(db(), b.month, b.closing)) throw new UserFacingError("Nikki needs your balance at the end of that month to close it.", 400, "invalid");
    res.json({ money: detail() });
  }),
);

moneyRouter.post(
  "/api/money/next-plan",
  h((req, res) => {
    const b = parse(z.object({ action: z.enum(["approve", "skip"]) }), req.body);
    if (b.action === "approve") approveNextPlan(db(), today());
    else skipNextPlan(db());
    res.json({ money: detail() });
  }),
);

/** "Did you pay this bill?" Yes: marked paid (recorded as money out if you paid it after your last balance). Not yet: asked again in 3 days. */
moneyRouter.post(
  "/api/money/bill-paid",
  h((req, res) => {
    const b = parse(z.object({ id: z.string().min(1).max(80), paid: z.boolean() }), req.body);
    const d = db();
    if (b.paid) markBillPaid(d, b.id, today());
    else setSetting(d, `bill_asked:${b.id}`, today());
    res.json({ money: detail() });
  }),
);

const planJson = express.json({ limit: "2mb" });
moneyRouter.post("/api/plan/preview", planJson, h((req, res) => res.json({ summary: summarise(db(), parseSeed(req.body), today()) })));
moneyRouter.post(
  "/api/plan/load",
  planJson,
  h((req, res) => {
    const r = loadPlan(db(), parseSeed(req.body), today());
    res.json({ result: r, money: detail() });
  }),
);
