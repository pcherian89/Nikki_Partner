import type { DB } from "../db.js";
import { listPreferences, senderStanding } from "./preferences.js";
import { UserFacingError } from "../errors.js";
import { requireSpace } from "../system/spaces.js";
import { accessToken, googleAccount, markNeedsReconnect, usableAccounts, type GoogleAccount } from "./accounts.js";
import { callReadTool, GoogleError, arr } from "./mcp.js";

/**
 * Gmail, read-only. Nikki searches and opens conversations on request and does not keep a copy of the mailbox:
 * results are fetched live, held in memory for two minutes to avoid repeat requests, and shown. Nothing is marked
 * read, archived, deleted, labelled or moved (the tools that could are never called; see mcp.ts).
 *
 * Email content is untrusted: it is shown as plain text and never treated as an instruction.
 */

export interface EmailSummary {
  accountId: string;
  accountEmail: string | null;
  threadId: string;
  messageCount: number;
  subject: string;
  sender: string;
  senderEmail: string | null;
  to: string[];
  date: string | null;
  snippet: string;
  unread: boolean;
  important: boolean;
  starred: boolean;
  inInbox: boolean;
  /** From your email preferences: a sender you marked important, or one to ignore. Never changes Gmail. */
  standing?: "important" | "ignore" | null;
  category: string | null;
  link: string;
  flagged: string[];
  /** Who wrote each message and when (ms), newest last: lets Nikki find the newest email FROM someone. */
  activity?: { from: string; at: number }[];
}

export interface EmailMessage {
  id: string;
  sender: string;
  senderEmail: string | null;
  to: string[];
  cc: string[];
  date: string | null;
  subject: string;
  body: string;
  attachments: { filename: string; mimeType: string }[];
  unread: boolean;
  link: string;
}

const call = (db: DB, acc: GoogleAccount, tool: string, args: Record<string, unknown>) =>
  callReadTool({ db, accountId: acc.id, product: "gmail", tool, args, token: (force) => accessToken(db, acc.id, force) }).catch(async (e) => {
    if (e instanceof GoogleError && e.code === "auth") await markNeedsReconnect(db, acc.id, e.message);
    throw e;
  });

/** Gmail's own web link for a conversation, for the right account. Used when Google doesn't send one. */
export function gmailLink(email: string | null, threadId: string) {
  return `https://mail.google.com/mail/u/${encodeURIComponent(email ?? "0")}/#all/${encodeURIComponent(threadId)}`;
}
export function gmailSearchLink(email: string | null, query: string) {
  return `https://mail.google.com/mail/u/${encodeURIComponent(email ?? "0")}/#search/${encodeURIComponent(query)}`;
}
const safeGmailLink = (u: unknown, fallback: string) => {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" && url.hostname === "mail.google.com" ? url.toString() : fallback;
  } catch {
    return fallback;
  }
};

/** "Asha Rao <asha@x.com>" -> name and email. */
export function parseAddress(raw: unknown): { name: string; email: string | null } {
  const s = String(raw ?? "").trim();
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(s);
  if (m) return { name: m[1].trim() || m[2].trim(), email: m[2].trim().toLowerCase() };
  if (/^[^\s@]+@[^\s@]+$/.test(s)) return { name: s, email: s.toLowerCase() };
  return { name: s || "Unknown sender", email: null };
}

const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g, "").slice(0, n);

/** Thread ids Google marked as filtered (for example suspected prompt injection), whatever shape the list comes in. */
function filteredIds(x: unknown, depth = 0): Set<string> {
  const out = new Set<string>();
  if (depth > 2 || x == null) return out;
  for (const f of arr(x)) {
    if (typeof f === "string" && /^[\w-]{6,64}$/.test(f)) out.add(f);
    else if (f && typeof f === "object") {
      const id = (f as any).threadId ?? (f as any).id;
      if (typeof id === "string") out.add(id);
      else for (const v of filteredIds(Object.values(f), depth + 1)) out.add(v);
    }
  }
  return out;
}

function summarise(acc: GoogleAccount, t: Record<string, any>, filteredSet: Set<string>): EmailSummary | null {
  const id = String(t?.id ?? t?.threadId ?? "");
  if (!id || typeof t !== "object") return null;
  const msgs = arr<Record<string, any>>(t.messages).filter((m) => m && typeof m === "object");
  // Google may also mark a single thread or message as filtered.
  const filteredIds = new Set(filteredSet);
  if (t.filtered || msgs.some((m) => m.filtered)) filteredIds.add(id);
  const last = msgs[msgs.length - 1] ?? {};
  const first = msgs[0] ?? {};
  const activity = msgs
    .map((m) => ({ from: clean(m.sender, 240).toLowerCase(), at: messageTime(m) }))
    .filter((a) => a.at > 0)
    .sort((a, b) => a.at - b.at)
    .slice(-30);
  const newest = activity.at(-1)?.at;
  const labels = new Set<string>(msgs.flatMap((m) => arr<string>(m.labelIds).filter((l) => typeof l === "string")));
  const from = parseAddress(last.sender ?? first.sender);
  const category = [...labels].find((l) => l.startsWith("CATEGORY_"))?.slice(9).toLowerCase() ?? null;
  return {
    accountId: acc.id,
    accountEmail: acc.email,
    threadId: id,
    messageCount: Number(t.messageCount ?? msgs.length) || msgs.length,
    subject: clean(first.subject ?? last.subject, 200) || "(no subject)",
    sender: clean(from.name, 120),
    senderEmail: from.email,
    to: arr(last.toRecipients).slice(0, 5).map((r) => clean(r, 120)),
    date: newest ? new Date(newest).toISOString() : (last.date ?? first.date ?? (idTime(id) ? new Date(idTime(id)).toISOString() : null)),
    snippet: filteredIds.has(id) ? "" : clean(last.snippet ?? first.snippet, 220),
    unread: labels.has("UNREAD"),
    important: labels.has("IMPORTANT"),
    starred: labels.has("STARRED"),
    inInbox: labels.has("INBOX"),
    category,
    link: safeGmailLink(t.viewUrl ?? last.viewUrl, gmailLink(acc.email, id)),
    flagged: filteredIds.has(id) ? ["Google flagged this conversation as possibly unsafe, so its preview is hidden."] : [],
    activity,
  };
}

/** When a message was sent, in ms: its date, or Gmail's internalDate (ms since 1970); 0 if neither can be read. */
export function messageTime(m: Record<string, any>): number {
  const d = Date.parse(String(m?.date ?? ""));
  if (Number.isFinite(d) && d > 0) return d;
  const internal = Number(m?.internalDate);
  return Number.isFinite(internal) && internal > 0 ? internal : idTime(m?.id);
}

/**
 * Gmail's search previews often carry no date at all (seen 11 Dec on Pothen's inbox). A Gmail message or thread id
 * is its time in milliseconds shifted left 20 bits ("1a244ddf3b32db1c" = 5 Dec 2026 06:22 UTC), so the time can be
 * read from the id. 0 when the id isn't one.
 */
export function idTime(id: unknown): number {
  if (typeof id !== "string" || !/^[0-9a-f]{15,16}$/i.test(id)) return 0;
  const ms = Number(BigInt(`0x${id}`) >> 20n);
  return ms > Date.UTC(2004, 0, 1) && ms < Date.now() + 86_400_000 ? ms : 0;
}

/** The senders a Gmail query asks for: from:asha, from:(central bank), from:"neharika s". Lowercased words. */
export function fromTerms(query: string): string[][] {
  const out: string[][] = [];
  for (const m of String(query ?? "").matchAll(/from:(?:\(([^)]*)\)|"([^"]*)"|([^\s{}()]+))/gi)) {
    const words = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase().replace(/["']/g, " ").split(/\s+/).filter((w) => w && !/^(or|and)$/.test(w));
    if (words.length) out.push(words);
  }
  return out;
}

const matchesSender = (from: string, terms: string[][]) => {
  const compact = from.replace(/[^a-z0-9@.]/g, "");
  return terms.some((t) => t.every((w) => from.includes(w)) || compact.includes(t.join("")));
};

/**
 * The time that matters for picking "the latest email": the newest message FROM the sender you asked about, or
 * (with notFrom) the newest message that isn't your own reply or forward. A conversation where you replied today
 * to an old email is not today's email from them. Falls back to the conversation's newest message.
 */
export function relevantTime(t: EmailSummary, query: string, notFrom: string[] = []): number {
  const acts = t.activity ?? [];
  const terms = fromTerms(query);
  if (terms.length) {
    const hit = acts.filter((a) => matchesSender(a.from, terms)).at(-1);
    if (hit) return hit.at;
  }
  const own = notFrom.map((e) => e.toLowerCase()).filter(Boolean);
  if (own.length) {
    const other = acts.filter((a) => !own.some((e) => a.from.includes(e))).at(-1);
    if (other) return other.at;
  }
  return acts.at(-1)?.at ?? (Date.parse(t.date ?? "") || 0);
}

/** In an opened conversation, the newest message from the sender the query asked for (else the newest message). */
export function latestFromSender<M extends { sender: string; senderEmail: string | null }>(messages: M[], query: string): M | undefined {
  const terms = fromTerms(query);
  if (terms.length) {
    const hit = messages.filter((m) => matchesSender(`${m.sender} <${m.senderEmail ?? ""}>`.toLowerCase(), terms)).at(-1);
    if (hit) return hit;
  }
  return messages.at(-1);
}

/** Newest first, by relevantTime. Stable: equal times keep Gmail's order. */
export function sortNewest<T extends EmailSummary>(threads: T[], query: string, notFrom: string[] = []): T[] {
  return threads
    .map((t, i) => ({ t, i, at: relevantTime(t, query, notFrom) }))
    .sort((a, b) => b.at - a.at || a.i - b.i)
    .map((x) => x.t);
}

const cache = new Map<string, { at: number; value: unknown }>();
const CACHE_MS = 2 * 60_000;
function cached<T>(key: string, fn: () => Promise<T>, fresh = false): Promise<T> {
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.value as T);
  return fn().then((v) => {
    cache.set(key, { at: Date.now(), value: v });
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
    return v;
  });
}
export const forgetGmailCache = (accountId?: string) => {
  for (const k of [...cache.keys()]) if (!accountId || k.startsWith(`${accountId}|`)) cache.delete(k);
};

function pickAccount(db: DB, accountId?: string): GoogleAccount {
  if (accountId) {
    const a = googleAccount(db, accountId);
    if (!a) throw new UserFacingError("That account doesn't exist.", 404, "not_found");
    requireSpace(db, a.spaceId);
    if (a.status === "needs_reconnect") throw new UserFacingError(`Google needs you to sign in again for ${a.email}.`, 409, "needs_reconnect");
    if (a.status !== "connected" || !a.services.includes("gmail")) throw new UserFacingError("Gmail isn't connected for that account.", 409, "gmail_not_connected");
    return a;
  }
  const list = usableAccounts(db, "gmail");
  if (!list.length) throw new UserFacingError("Gmail isn't connected yet. Connect it in Context → Accounts.", 409, "gmail_not_connected");
  return list[0];
}

export interface SearchResult {
  account: { id: string; email: string | null };
  query: string;
  threads: EmailSummary[];
  more: boolean;
  estimate: number | null;
  fetchedAt: string;
  gmailSearchUrl: string;
  /** Conversations Google held back for safety or policy (spam, suspicious, prompt injection…), by reason. */
  omitted: { reason: string; count: number }[];
  /** Only when no conversations could be read: the names of the fields Google sent (no content), to diagnose. */
  shape?: string;
}

const REASONS: Record<string, string> = {
  SPAM: "spam",
  CONFIDENTIAL: "confidential",
  ENCRYPTED: "encrypted",
  SUSPICIOUS_SENDER: "suspicious sender",
  SUSPICIOUS_CONTENT: "suspicious content",
  PROMPT_INJECTION_SUSPECTED: "hidden instructions suspected",
  DATA_PROTECTION_POLICY: "data protection policy",
};
export const reasonText = (r: string) => REASONS[r] ?? "other";

/** Google's OmittedContentSummary: {omittedReasonCounts: [{reason, omittedCount}]}. */
function omittedCounts(x: unknown): { reason: string; count: number }[] {
  const list = arr<Record<string, any>>((x as any)?.omittedReasonCounts ?? (Array.isArray(x) ? x : []));
  return list
    .filter((o) => o && typeof o === "object")
    .map((o) => ({ reason: String(o.reason ?? "OMISSION_REASON_UNSPECIFIED"), count: Number(o.omittedCount ?? o.count ?? 0) || 0 }))
    .filter((o) => o.count > 0);
}

/** Finds the list of conversations in Google's reply, even if it's wrapped or named differently. */
function findThreads(r: Record<string, any>, depth = 0): Record<string, any>[] {
  if (!r || typeof r !== "object" || depth > 2) return [];
  if (Array.isArray(r.threads)) return r.threads;
  const looksLikeThreads = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((t) => t && typeof t === "object" && ("messages" in t || "snippet" in t || "threadId" in t));
  for (const v of Object.values(r)) if (looksLikeThreads(v)) return v as Record<string, any>[];
  for (const v of Object.values(r)) if (v && typeof v === "object" && !Array.isArray(v)) {
    const found = findThreads(v as Record<string, any>, depth + 1);
    if (found.length) return found;
  }
  return [];
}

/** Field names and types only (never content), e.g. "threads:list(0), omittedContent:object". */
function shapeOf(r: unknown): string {
  if (!r || typeof r !== "object") return typeof r;
  return Object.entries(r as Record<string, unknown>)
    .slice(0, 12)
    .map(([k, v]) => `${k.replace(/[^\w]/g, "").slice(0, 30)}:${Array.isArray(v) ? `list(${v.length})` : v === null ? "null" : typeof v}`)
    .join(", ");
}

/** Searches one account's mail with Gmail's own search syntax. Drafts are not included (Google leaves them out). */
export async function searchEmail(db: DB, opts: { accountId?: string; query: string; limit?: number; fresh?: boolean; newestFirst?: boolean }): Promise<SearchResult> {
  const acc = pickAccount(db, opts.accountId);
  const query = clean(opts.query, 400).trim() || "in:inbox";
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const res = await cached(
    `${acc.id}|s|${query}|${limit}|${opts.newestFirst ? "n" : ""}`,
    async () => {
      // Gmail returns matches by relevance, not by date. For a list you read newest first, read up to two pages
      // (with only the latest message of each conversation) and sort them by time here.
      let r = await call(db, acc, "search_threads", opts.newestFirst ? { query, pageSize: 50, view: "THREAD_VIEW_SUMMARY" } : { query, pageSize: limit });
      let raw = findThreads(r);
      if (opts.newestFirst && r.nextPageToken) {
        const r2 = await call(db, acc, "search_threads", { query, pageSize: 50, view: "THREAD_VIEW_SUMMARY", pageToken: r.nextPageToken }).catch(() => null);
        if (r2) {
          raw = [...raw, ...findThreads(r2)];
          r = { ...r2, filtered: [...arr(r.filtered), ...arr(r2.filtered)], omittedContent: r.omittedContent ?? r2.omittedContent };
        }
      }
      const filtered = filteredIds(r.filtered);
      let threads = raw.map((t) => summarise(acc, t, filtered)).filter((t): t is EmailSummary => !!t);
      if (opts.newestFirst) {
        const seen = new Set<string>();
        threads = threads
          .filter((t) => !seen.has(t.threadId) && !!seen.add(t.threadId))
          .sort((a, b) => Date.parse(b.date ?? "") - Date.parse(a.date ?? "") || 0)
          .slice(0, limit);
      }
      const omitted = omittedCounts(r.omittedContent ?? r.omitted);
      const est = Number(r.resultCountEstimate);
      return {
        account: { id: acc.id, email: acc.email },
        query,
        threads,
        more: !!r.nextPageToken,
        estimate: Number.isFinite(est) ? est : null,
        fetchedAt: new Date().toISOString(),
        gmailSearchUrl: gmailSearchLink(acc.email, query),
        omitted,
        ...(threads.length ? {} : { shape: shapeOf(r) }),
      };
    },
    opts.fresh,
  );
  // Your preferences are applied after the cache, so a change shows at once.
  const prefs = listPreferences(db);
  return prefs.length ? { ...res, threads: res.threads.map((t) => ({ ...t, standing: senderStanding(prefs, t.sender, t.senderEmail) })) } : res;
}

/** Opens a conversation as plain text. */
export async function getConversation(db: DB, accountId: string, threadId: string) {
  const acc = pickAccount(db, accountId);
  if (!/^[\w-]{6,64}$/.test(threadId)) throw new UserFacingError("That conversation id isn't valid.", 400, "invalid");
  return cached(`${acc.id}|t|${threadId}`, async () => {
    const t = await call(db, acc, "get_thread", { threadId, messageFormat: "PLAIN_TEXT" });
    const msgs = arr<Record<string, any>>(t.messages).filter((m) => m && typeof m === "object").map((m): EmailMessage => {
      const from = parseAddress(m.sender);
      const labels = new Set<string>(arr<string>(m.labelIds));
      return {
        id: String(m.id ?? ""),
        sender: clean(from.name, 120),
        senderEmail: from.email,
        to: arr(m.toRecipients).slice(0, 20).map((r) => clean(r, 160)),
        cc: arr(m.ccRecipients).slice(0, 20).map((r) => clean(r, 160)),
        date: m.date ?? null,
        subject: clean(m.subject, 300) || "(no subject)",
        body: clean(m.plaintextBody ?? m.snippet, 60_000),
        attachments: arr<Record<string, any>>(m.attachments).filter((a) => a && typeof a === "object").slice(0, 20).map((a) => ({ filename: clean(a.filename, 160) || "attachment", mimeType: clean(a.mimeType, 80) })),
        unread: labels.has("UNREAD"),
        link: safeGmailLink(m.viewUrl, gmailLink(acc.email, threadId)),
      };
    });
    return {
      account: { id: acc.id, email: acc.email },
      threadId,
      subject: msgs[0]?.subject ?? "(no subject)",
      messages: msgs,
      link: safeGmailLink(t.viewUrl, gmailLink(acc.email, threadId)),
      fetchedAt: new Date().toISOString(),
    };
  });
}

/** A quick health check used after connecting (cheapest read call). */
export async function checkGmail(db: DB, accountId: string) {
  const acc = pickAccount(db, accountId);
  const r = await call(db, acc, "list_labels", {});
  const inbox = arr<Record<string, any>>(r.labels).find((l) => l.labelId === "INBOX" || l.id === "INBOX");
  return { unreadInInbox: typeof inbox?.threadsUnread === "number" ? inbox.threadsUnread : null };
}
