import { addMessage, getSetting, setSetting, type DB } from "../db.js";
import type { ChatMessage } from "../../shared/types.js";
import { accountName, usableAccounts } from "../google/accounts.js";
import { searchEmail, type EmailSummary } from "../google/gmail.js";
import { rupees } from "./amount.js";
import { serviceName, type MoneyProposal } from "./chat.js";
import { listTemplates } from "./ledger.js";

/**
 * Autopay emails (30 Dec, owner: "if there is an email of autopay then add it to the brain"). A bank's "Auto Pay of
 * INR X for <shop> processed" email is proof of a bill that repeats every month. Code reads it (no AI): what, how much
 * and which day. Nikki then offers to add it as a monthly bill with one tap, and never adds it on her own.
 */

const AUTOPAY = /\b(?:auto[ -]?pay|auto[ -]?debit(?:ed)?|e-?mandate|standing instruction|recurring (?:payment|charge|debit)|si (?:debit|executed|processed)|subscription (?:renewed|renewal|payment|charged))\b/i;
/** Not a payment that went through, or not a fixed amount: a failed attempt, a cancelled mandate, a new mandate's cap. */
const NOT_PAID = /\b(?:fail(?:ed|ure)?|declined|unsuccessful|cancel(?:led|ed)?|revoked|registered|registration|set up|maximum|max(?:\.|imum)? amount|upcoming|will be (?:debited|charged)|reminder)\b/i;
const AMOUNT = /(?:₹|\binr\b|\brs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i;
const MERCHANT = /\b(?:for|to|towards|at)\s+([a-z0-9][a-z0-9*&.' -]{1,40}?)\s*(?:\bprocessed\b|\bis\b|\bhas\b|\bwas\b|\bon\b|\bvia\b|\bsuccessful(?:ly)?\b|\bdebited\b|\bfrom\b|\busing\b|[.,;:!]|$)/i;

export interface Autopay {
  /** The bill's name: a known service ("Claude"), else the shop's name tidied up. */
  title: string;
  /** Paise. */
  amount: number;
  /** The day of the month it was taken (from the email's date). */
  day: number;
  /** The date it was taken, YYYY-MM-DD in your time zone. */
  date: string;
  /** The same bill seen again (next month's email) has the same key. */
  key: string;
}

const tidy = (m: string) =>
  m
    .replace(/\*.*$/, (rest) => (rest.replace(/\*/g, " ").trim() ? ` ${rest.replace(/\*/g, " ")}` : ""))
    .replace(/\b(?:sub|subscription|pvt|ltd|llc|inc|india|payments?|services?)\b\.?/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .slice(0, 40);

/** Reads one email (subject and preview). Returns null unless it's clearly a payment that was taken automatically. */
export function parseAutopay(subject: string, snippet: string, isoDate: string | null, tz = "Asia/Kolkata"): Autopay | null {
  const text = `${subject} ${snippet}`.replace(/\s+/g, " ");
  if (!AUTOPAY.test(text) || NOT_PAID.test(text) || !isoDate) return null;
  const a = AMOUNT.exec(text);
  if (!a) return null;
  const amount = Math.round(Number(a[1].replace(/,/g, "")) * 100);
  if (!Number.isFinite(amount) || amount < 1000) return null;
  const when = new Date(isoDate);
  if (Number.isNaN(when.getTime())) return null;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(when);
  const merchant = MERCHANT.exec(text.slice(a.index + a[0].length))?.[1] ?? "";
  const title = serviceName(`${merchant} ${subject}`) ?? (merchant ? tidy(merchant) : "");
  if (!title) return null;
  return { title, amount, day: Number(date.slice(8)), date, key: `${title.toLowerCase()}|${amount}` };
}

/** Already one of your monthly bills: the same name, or nearly the same amount on nearly the same day. */
function alreadyABill(db: DB, a: Autopay) {
  const word = a.title.toLowerCase().split(" ")[0];
  return listTemplates(db).some((t) => t.direction === "out" && (t.title.toLowerCase().includes(word) || (t.amount !== null && Math.abs(t.amount - a.amount) <= a.amount * 0.05 && t.dayOfMonth !== null && Math.abs(t.dayOfMonth - a.day) <= 2)));
}

const SEARCH = 'newer_than:40d ("auto pay" OR autopay OR "auto debit" OR "auto-debit" OR mandate OR "standing instruction" OR "recurring payment")';

/** Autopay emails from the last 40 days, newest first, across your connected Gmail (read-only). */
export async function findAutopays(db: DB, tz: string): Promise<Autopay[]> {
  const threads: EmailSummary[] = [];
  for (const acc of usableAccounts(db, "gmail")) {
    try {
      threads.push(...(await searchEmail(db, { accountId: acc.id, query: SEARCH, limit: 15 })).threads);
    } catch (e) {
      console.warn(`[autopay] ${accountName(acc)}: ${(e as Error).message.slice(0, 80)}`);
    }
  }
  const seen = new Set<string>();
  return threads
    .sort((x, y) => (Date.parse(y.date ?? "") || 0) - (Date.parse(x.date ?? "") || 0))
    .map((t) => parseAutopay(t.subject, t.snippet, t.date, tz))
    .filter((a): a is Autopay => !!a && !seen.has(a.key) && !!seen.add(a.key));
}

/** The monthly-bill proposal for an autopay: already paid this time, so this month's bill is marked paid when added. */
export function autopayProposal(a: Autopay): Extract<MoneyProposal, { type: "monthly_due" }> {
  return { type: "monthly_due", items: [{ title: a.title, amount: a.amount }], day: a.day, dollars: null, paidOn: a.date };
}

const nice = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const ord = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

export function autopayQuestion(a: Autopay, today: string) {
  const paidThisMonth = a.date.slice(0, 7) === today.slice(0, 7);
  return `I saw an autopay email: ${a.title}, ${rupees(a.amount)}, taken on ${nice(a.date)}. That looks like a bill that repeats every month. Shall I add ${a.title} ${rupees(a.amount)} to your monthly bills, on the ${ord(a.day)}?${paidThisMonth ? " This month's is already paid, so it won't be counted twice." : ""}`;
}

/** Autopays found but not yet asked about and not yet bills. */
export function newAutopays(db: DB, found: Autopay[]) {
  return found.filter((a) => !getSetting(db, `autopay_asked:${a.key}`) && !alreadyABill(db, a));
}

/**
 * Nikki asks about one new autopay a day, in your chat (one tap to add). Each one is asked about once: "No" is kept.
 * Returns the bill asked about, if any.
 */
export async function offerAutopays(db: DB, today: string, tz: string, find = findAutopays): Promise<Autopay | null> {
  if (getSetting(db, "autopay_offer_day") === today) return null;
  const fresh = newAutopays(db, await find(db, tz));
  setSetting(db, "autopay_offer_day", today);
  const a = fresh[0];
  if (!a) return null;
  setSetting(db, `autopay_asked:${a.key}`, today);
  addMessage(db, { role: "assistant", text: autopayQuestion(a, today), meta: { kind: "chat", understood: "money", money: true, moneyProposal: autopayProposal(a), quickReplies: ["Yes, add it", "No"] } as unknown as ChatMessage["meta"] });
  return a;
}
