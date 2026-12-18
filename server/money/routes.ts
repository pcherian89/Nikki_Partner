import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getDb, getProfile, getSetting, setSetting } from "../db.js";
import { UserFacingError } from "../errors.js";
import { localNow } from "../time.js";
import { resolveTimezone } from "../planOps.js";
import { logActivity } from "../system/activity.js";
import { addEntry, addSnapshot, correctSnapshot, ensureAccount, findAccount, getMoratorium, removeSnapshot, setMoratorium, undoEntry, updateTemplate } from "./ledger.js";
import { loadPlan, parseSeed, summarise } from "./plan.js";
import { moneyDetail } from "./summary.js";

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
