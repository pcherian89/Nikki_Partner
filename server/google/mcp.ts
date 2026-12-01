import { randomUUID } from "node:crypto";
import { clockIso, type DB } from "../db.js";
import { localNow } from "../time.js";
import { DAILY_CALL_LIMIT, endpoints } from "./config.js";

/**
 * A minimal client for Google's remote MCP servers (Streamable HTTP, JSON-RPC 2.0, OAuth bearer token).
 *
 * Safety rules, enforced here in code:
 * - Only the read tools in READ_TOOLS can ever be called. Anything else (send, reply, forward, trash, labels, filters,
 *   create/update/delete event) is refused before a request is made, whatever the model, the user's wording or the
 *   server's tool list says. Stage 1A has no way to change a mailbox or a calendar.
 * - Nikki never answers Google's approval forms (elicitation). If Google asks for one, the call stops.
 * - Every call is counted per day and product and stops at an internal ceiling (DAILY_CALL_LIMIT).
 * - Content that comes back is untrusted data (it was written by whoever sent the email). Callers never let it
 *   change instructions, settings or permissions.
 */

export type Product = "gmail" | "calendar" | "drive";

export const READ_TOOLS: Record<Product, readonly string[]> = {
  gmail: ["search_threads", "get_thread", "get_message", "list_labels"],
  calendar: ["list_calendars", "list_events", "get_event", "search_events", "suggest_time"],
  // Release 4: find and read files only. Never create, copy, update, trash, share or request access.
  drive: ["search_files", "read_file_content", "get_file_metadata", "list_recent_files", "download_file_content"],
};

/**
 * Save to Gmail Drafts: the only tools that can change anything, and only drafts. Callable only through callDraftTool,
 * only for an account where you allowed drafts. Sending, replying and forwarding are never callable.
 */
export const DRAFT_TOOLS = ["create_draft", "update_draft", "get_draft"] as const;
export const NEVER_TOOLS = ["create_file", "copy_file", "update_file", "trash_file", "upload_file_revision", "request_access", "send_draft", "forward", "trash_message", "trash_thread", "delete_draft", "untrash_message", "untrash_thread", "create_filter", "label_message", "label_thread", "unlabel_message", "unlabel_thread", "update_message_labels", "mark_message_spam", "mark_thread_spam"];

/**
 * Release 3: the only tools that change something outside Nikki besides drafts. Each one is callable only through
 * callWriteTool, which only an approved action (actions.ts: your tap on that exact change) ever calls. Never from
 * chat directly, never from background work or agents.
 */
export const WRITE_TOOLS: Record<Product, readonly string[]> = {
  gmail: ["send_message", "reply"],
  calendar: ["create_event", "update_event", "delete_event"],
  drive: [],
};
/** The only arguments each write may carry. Anything else (attachments, signatures, extra guests…) is refused. */
const WRITE_ARGS: Record<string, ReadonlySet<string>> = {
  send_message: new Set(["to", "cc", "bcc", "subject", "body", "replyThreadId", "draftId", "attachments"]),
  reply: new Set(["messageId", "body", "replyAll", "to", "cc", "bcc"]),
  create_event: new Set(["calendarId", "summary", "description", "location", "startTime", "endTime", "allDay", "timeZone", "attendees", "recurrenceData", "notificationLevel", "addGoogleMeetUrl"]),
  update_event: new Set(["calendarId", "eventId", "summary", "description", "location", "startTime", "endTime", "allDay", "timeZone", "addedAttendees", "removedAttendeeEmails", "notificationLevel"]),
  delete_event: new Set(["calendarId", "eventId", "notificationLevel"]),
};
export const isWriteTool = (product: Product, tool: string) => WRITE_TOOLS[product].includes(tool) && !NEVER_TOOLS.includes(tool);
/** The only arguments a draft call may carry (no signature, nothing else). Attachments only in the checked shape below. */
const DRAFT_ARGS = new Set(["to", "cc", "bcc", "subject", "body", "replyToMessageId", "draftId", "messageFormat", "attachments"]);

/** Release 4: attachments are Drive files Nikki read (attachments.ts): at most 3, each just a name, a type and base64. */
function checkAttachments(args: Record<string, unknown>) {
  if (!("attachments" in args)) return;
  const list = args.attachments;
  const ok =
    Array.isArray(list) &&
    list.length >= 1 &&
    list.length <= 3 &&
    list.every((a) => a && typeof a === "object" && Object.keys(a).sort().join() === "content,filename,mimeType" && typeof a.filename === "string" && a.filename.length <= 200 && !/[\r\n]/.test(a.filename) && typeof a.mimeType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(a.mimeType) && typeof a.content === "string" && /^[A-Za-z0-9+/]+=*$/.test(a.content));
  if (!ok) throw new GoogleError("Nikki only attaches files it read from your Drive.", "not_allowed", 403);
}

/** Google's replies can use a single item, an object or nothing where a list is expected: always get a list. */
export const arr = <T = any>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : x == null || x === "" ? [] : typeof x === "object" ? (Object.values(x as object) as T[]) : [x as T]);

export const PROTOCOL_VERSION = "2026-07-28";
/** Versions Nikki can speak, newest first. Google's servers may only accept some of them, so Nikki negotiates. */
export const PROTOCOL_VERSIONS = [PROTOCOL_VERSION, "2025-11-25", "2025-06-18", "2025-03-26"];
const agreed = new Map<string, string>(); // product -> version Google accepted
const versionFor = (product: string) => agreed.get(product) ?? PROTOCOL_VERSION;
const UNSUPPORTED = /unsupported protocol version|protocol version.*not supported/i;
/** Picks the next version to try after Google refused one, using Google's list of supported versions when it sends one. */
function nextVersion(product: string, err: unknown): string | null {
  const tried = versionFor(product);
  const data = (err as { data?: { supported?: unknown } } | null)?.data;
  const supported = Array.isArray(data?.supported) ? (data!.supported as unknown[]).filter((v): v is string => typeof v === "string") : [];
  // A version Google lists that Nikki doesn't know yet is still tried last: reading a tool result is the same in all of them.
  const known = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const pick = supported.length
    ? (PROTOCOL_VERSIONS.find((v) => supported.includes(v)) ?? [...supported].filter(known).sort().reverse()[0] ?? null)
    : (PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.indexOf(tried) + 1] ?? null);
  return pick && pick !== tried ? pick : null;
}

export class GoogleError extends Error {
  constructor(
    message: string,
    public code: "not_allowed" | "auth" | "forbidden" | "quota" | "limit" | "network" | "approval_needed" | "bad_response" | "server",
    public status = 502,
    public approval?: ApprovalRequest,
  ) {
    super(message);
  }
}

// ---------- Google's approval questions (MCP form elicitation) ----------
// Before Gmail shares email content with an AI assistant, Google asks the person to confirm, inside the assistant.
// Nikki never answers for you: it shows Google's question with Google's own choices, and only your tap answers it.

/** What the app shows: Google's question and its choices (labels exactly as Google sent them). */
export interface ApprovalRequest {
  id: string;
  accountId: string;
  product: Product;
  tool: string;
  title: string;
  message: string;
  options: { value: string; label: string }[];
  createdAt: string;
}
interface PendingApproval extends ApprovalRequest {
  args: Record<string, unknown>;
  requestState: string;
  key: string;
  prior: Record<string, unknown>;
  at: number;
}
const APPROVAL_TTL_MS = 15 * 60_000;
const pending = new Map<string, PendingApproval>();
const approvedResults = new Map<string, { at: number; value: Record<string, any> }>();
const resultKey = (accountId: string, product: string, tool: string, args: Record<string, unknown>) => `${accountId}|${product}|${tool}|${JSON.stringify(args)}`;
const KNOWN_CHOICES = new Set(["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_RESOURCE_ALWAYS", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_OWNER_ALWAYS"]);

function sweep() {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > APPROVAL_TTL_MS) pending.delete(k);
  for (const [k, v] of approvedResults) if (now - v.at > 5 * 60_000) approvedResults.delete(k);
}

/** Turns Google's input_required result into a question for the person. Returns null if it isn't a form we understand. */
function toApproval(o: CallOpts, result: Record<string, any>, prior: Record<string, unknown>): PendingApproval | null {
  const reqs = result.inputRequests && typeof result.inputRequests === "object" ? (result.inputRequests as Record<string, any>) : {};
  const key = Object.keys(reqs)[0];
  const req = key ? reqs[key] : null;
  const params = req?.params ?? {};
  const schema = params.requestedSchema ?? {};
  const propName = Object.keys(schema.properties ?? {})[0] ?? key;
  const prop = schema.properties?.[propName] ?? {};
  const values = arr<string>(prop.enum).filter((v) => typeof v === "string");
  const names = arr<string>(prop.enumNames ?? prop.oneOf?.map?.((x: any) => x?.title));
  const options = values
    .map((v, i) => ({ value: v, label: String(names[i] ?? v).slice(0, 80) }))
    .filter((x) => KNOWN_CHOICES.has(x.value));
  if (!key || typeof result.requestState !== "string" || !options.length) return null;
  const clip = (t: unknown, n: number) => String(t ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
  return {
    id: randomUUID(),
    accountId: o.accountId,
    product: o.product,
    tool: o.tool,
    title: clip(prop.title, 200) || "Google is asking for your permission",
    message: clip(params.message, 600),
    options,
    createdAt: new Date().toISOString(),
    args: o.args,
    requestState: result.requestState,
    key,
    prior: { ...prior, __prop: propName },
    at: Date.now(),
  };
}

export const pendingApproval = (id: string) => {
  sweep();
  const p = pending.get(id);
  return p ? ({ id: p.id, accountId: p.accountId, product: p.product, tool: p.tool, title: p.title, message: p.message, options: p.options, createdAt: p.createdAt } as ApprovalRequest) : null;
};

/** Forgets a question Nikki decided not to ask after all (it was never shown). */
export const dismissApproval = (id: string) => void pending.delete(id);

/** Google's questions still waiting for an answer for one account, newest first (shown on the account's card). */
export function pendingApprovalsFor(accountId: string): ApprovalRequest[] {
  sweep();
  return [...pending.values()]
    .filter((p) => p.accountId === accountId)
    .sort((a, b) => b.at - a.at)
    .map((p) => ({ id: p.id, accountId: p.accountId, product: p.product, tool: p.tool, title: p.title, message: p.message, options: p.options, createdAt: p.createdAt }));
}

/**
 * Sends the person's own choice back to Google and replays the same read. Only a choice Google offered is accepted.
 * On success the result is kept for a few minutes so the original question can be answered straight away.
 */
export async function answerApproval(o: { db: DB; id: string; choice: string; token: (force: boolean) => Promise<string> }): Promise<{ allowed: boolean; value?: Record<string, any> }> {
  sweep();
  const p = pending.get(o.id);
  if (!p) throw new GoogleError("This approval has expired. Ask your question again.", "approval_needed", 410);
  if (!p.options.some((x) => x.value === o.choice)) throw new GoogleError("That isn't one of Google's choices.", "approval_needed", 400);
  pending.delete(o.id);
  const prop = String(p.prior.__prop ?? p.key);
  const prior = { ...p.prior };
  delete prior.__prop;
  const inputResponses = { ...prior, [p.key]: { action: "accept", content: { [prop]: o.choice } } };
  const call = callTool({ db: o.db, accountId: p.accountId, product: p.product, tool: p.tool, args: p.args, token: o.token }, { requestState: p.requestState, inputResponses });
  if (o.choice === "DENY_ONCE") {
    await call.catch(() => undefined); // Google answers a refusal with an error; nothing was read
    return { allowed: false };
  }
  const value = await call;
  // A change (send, add event…) has now happened: its result goes straight back to the waiting action, never to a
  // later identical call (which must not be answered from here).
  if (isWriteTool(p.product, p.tool)) return { allowed: true, value };
  approvedResults.set(resultKey(p.accountId, p.product, p.tool, p.args), { at: Date.now(), value });
  return { allowed: true, value };
}

/** Tests only. */
export const forgetApprovals = () => (pending.clear(), approvedResults.clear());

type FetchFn = typeof fetch;
let fetchImpl: FetchFn = (...a) => fetch(...a);
/** Tests replace the network with a fake Google. */
export const setGoogleFetch = (f: FetchFn | null) => (fetchImpl = f ?? ((...a) => fetch(...a)));
export const googleFetch: FetchFn = (...a) => fetchImpl(...a);

export function isAllowedTool(product: Product, tool: string) {
  return READ_TOOLS[product].includes(tool);
}

/** Counts a call; refuses once today's ceiling is reached. Days follow India time. */
function countCall(db: DB, product: Product, failed = false) {
  const day = localNow("Asia/Kolkata").date;
  const row = db.prepare("SELECT count FROM provider_calls WHERE day = ? AND product = ?").get(day, product) as { count: number } | undefined;
  if (!failed && (row?.count ?? 0) >= DAILY_CALL_LIMIT) {
    throw new GoogleError(`Nikki has reached its own daily limit for ${productName(product)} (${DAILY_CALL_LIMIT} requests). It resets at midnight.`, "limit", 429);
  }
  db.prepare(
    `INSERT INTO provider_calls (day, product, count, errors, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day, product) DO UPDATE SET count = count + excluded.count, errors = errors + excluded.errors, updated_at = excluded.updated_at`,
  ).run(day, product, failed ? 0 : 1, failed ? 1 : 0, clockIso());
}

export function callsToday(db: DB) {
  const day = localNow("Asia/Kolkata").date;
  const rows = db.prepare("SELECT product, count, errors FROM provider_calls WHERE day = ?").all(day) as { product: Product; count: number; errors: number }[];
  return { day, limit: DAILY_CALL_LIMIT, gmail: rows.find((r) => r.product === "gmail")?.count ?? 0, calendar: rows.find((r) => r.product === "calendar")?.count ?? 0, drive: rows.find((r) => r.product === "drive")?.count ?? 0 };
}

/** Reads a JSON or Server-Sent-Events reply and returns the JSON-RPC message with our id. */
async function readRpc(res: Response, id: string): Promise<Record<string, any>> {
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (type.includes("text/event-stream")) {
    let found: Record<string, any> | null = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if (msg && msg.id === id) found = msg;
      } catch {
        /* ignore keep-alives and partial events */
      }
    }
    if (!found) throw new GoogleError("Google's reply didn't include an answer.", "bad_response");
    return found;
  }
  try {
    const msg = JSON.parse(text);
    return Array.isArray(msg) ? msg.find((m) => m.id === id) ?? msg[0] : msg;
  } catch {
    throw new GoogleError(`Google answered in an unexpected format (HTTP ${res.status}).`, "bad_response");
  }
}

const sessions = new Map<string, string>(); // `${accountId}:${product}` -> Mcp-Session-Id, when a server uses them

function plainGoogleMessage(raw: unknown): string {
  const s = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  return s.replace(/\s+/g, " ").slice(0, 240);
}

interface CallOpts {
  db: DB;
  accountId: string;
  product: Product;
  tool: string;
  args: Record<string, unknown>;
  /** Returns a valid access token; `force` asks for a fresh one after a 401. */
  token: (force: boolean) => Promise<string>;
}

const urlFor = (o: Pick<CallOpts, "product" | "tool">) =>
  o.product === "gmail" ? endpoints().gmailMcp : o.product === "drive" ? endpoints().driveMcp : isWriteTool(o.product, o.tool) ? endpoints().calendarMcpFull : endpoints().calendarMcp;
const productName = (p: Product) => (p === "gmail" ? "Gmail" : p === "drive" ? "Google Drive" : "Google Calendar");

async function post(o: CallOpts, body: Record<string, unknown>, accessToken: string): Promise<Response> {
  const url = urlFor(o);
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": versionFor(o.product),
  };
  // Protocol 2026-07-28 routes on headers that must repeat the body exactly: the method, and the tool's name.
  // Google rejects a request without them ("Header mismatch"). Older versions ignore them.
  if (typeof body.method === "string") headers["mcp-method"] = body.method;
  const name = (body.params as { name?: unknown } | undefined)?.name;
  if (typeof name === "string") headers["mcp-name"] = /^[\x21-\x7e]+$/.test(name) ? name : `=?base64?${Buffer.from(name).toString("base64")}?=`;
  const sid = sessions.get(`${o.accountId}:${o.product}:${url}`);
  if (sid) headers["mcp-session-id"] = sid;
  try {
    return await googleFetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new GoogleError((e as Error).name === "TimeoutError" ? "Google took too long to answer." : "Couldn't reach Google.", "network");
  }
}

/** Older servers want an initialize handshake first; do it once and remember the session id. */
async function initialize(o: CallOpts, accessToken: string) {
  const url = urlFor(o);
  const id = randomUUID();
  const res = await post(o, { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: versionFor(o.product), capabilities: {}, clientInfo: { name: "Nikki", version: "1.0" } } }, accessToken);
  const sid = res.headers.get("mcp-session-id");
  const reply = await readRpc(res, id).catch(() => null);
  // The server answers with the version it will speak; use it from now on if Nikki knows it.
  const v = reply?.result?.protocolVersion;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) agreed.set(o.product, v);
  if (sid) sessions.set(`${o.accountId}:${o.product}:${url}`, sid);
  await post(o, { jsonrpc: "2.0", method: "notifications/initialized" }, accessToken).catch(() => null);
}

const needsHandshake = (status: number, msg: Record<string, any> | null) =>
  msg?.error?.code !== -32020 && (/session|initiali[sz]e/i.test(JSON.stringify(msg?.error ?? "")) || (status === 400 && !msg?.result));

/**
 * Calls one read tool and returns its structured result. Throws GoogleError with a plain message on any problem.
 */
export async function callReadTool(o: CallOpts, answer?: { requestState: string; inputResponses: Record<string, unknown> }): Promise<Record<string, any>> {
  if (!isAllowedTool(o.product, o.tool)) {
    throw new GoogleError(`Nikki can only read ${productName(o.product)}; "${o.tool}" isn't allowed.`, "not_allowed", 403);
  }
  if (o.product !== "gmail") return callTool(o, answer);
  // Gmail's real status for Accounts: when Nikki last read it, or Google's reason when it couldn't.
  try {
    const r = await callTool(o, answer);
    noteGmail(o.db, o.accountId, null);
    return r;
  } catch (e) {
    if (e instanceof GoogleError && e.code !== "approval_needed" && e.code !== "not_allowed") noteGmail(o.db, o.accountId, e.message);
    throw e;
  }
}

/** Gmail's last real read for an account: {ok, at, message}. Written at most once a minute when nothing changed. */
export function gmailCheck(db: DB, accountId: string): { ok: boolean; at: string; message: string | null } | null {
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(`gmail_check:${accountId}`) as { value: string } | undefined;
    const v = r ? JSON.parse(r.value) : null;
    return v && typeof v.ok === "boolean" ? v : null;
  } catch {
    return null;
  }
}
function noteGmail(db: DB, accountId: string, error: string | null) {
  try {
    const before = gmailCheck(db, accountId);
    const now = new Date();
    if (before && before.ok === !error && before.message === error && now.getTime() - Date.parse(before.at) < 60_000) return;
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`gmail_check:${accountId}`, JSON.stringify({ ok: !error, at: now.toISOString(), message: error ? error.slice(0, 300) : null }));
    if (error && (!before || before.ok)) console.error(`[gmail] ${accountId}: ${error}`);
  } catch {
    /* the status note must never break a read */
  }
}

export const isDraftTool = (product: Product, tool: string) => product === "gmail" && (DRAFT_TOOLS as readonly string[]).includes(tool) && !NEVER_TOOLS.includes(tool);

/**
 * Creates, updates or reads back a Gmail draft. The caller (drafts.ts) checks that you allowed drafts on this account.
 * Refuses any other tool and any argument outside DRAFT_ARGS before a request is made.
 */
/** Calls one write tool for an approved action. Checked here again: the tool, and every argument. */
export async function callWriteTool(o: CallOpts): Promise<Record<string, any>> {
  if (!isWriteTool(o.product, o.tool)) throw new GoogleError(`"${o.tool}" isn't allowed.`, "not_allowed", 403);
  const allowed = WRITE_ARGS[o.tool];
  const extra = Object.keys(o.args).filter((k) => !allowed?.has(k));
  if (extra.length) throw new GoogleError(`Nikki doesn't send "${extra[0]}" with this change.`, "not_allowed", 403);
  checkAttachments(o.args);
  return callTool(o);
}

/** The result of a change you allowed on Google's question (the change happened then). Taken once. */
export function takeApprovedResult(accountId: string, product: Product, tool: string, args: Record<string, unknown>) {
  sweep();
  const k = resultKey(accountId, product, tool, args);
  const hit = approvedResults.get(k);
  if (hit) approvedResults.delete(k);
  return hit?.value ?? null;
}

export async function callDraftTool(o: CallOpts): Promise<Record<string, any>> {
  if (!isDraftTool(o.product, o.tool)) throw new GoogleError(`Nikki can only save drafts in Gmail; "${o.tool}" isn't allowed.`, "not_allowed", 403);
  const extra = Object.keys(o.args).filter((k) => !DRAFT_ARGS.has(k));
  if (extra.length) throw new GoogleError(`Nikki doesn't send "${extra[0]}" with a draft.`, "not_allowed", 403);
  checkAttachments(o.args);
  return callTool(o);
}

async function callTool(o: CallOpts, answer?: { requestState: string; inputResponses: Record<string, unknown> }): Promise<Record<string, any>> {
  if (!isAllowedTool(o.product, o.tool) && !isDraftTool(o.product, o.tool) && !isWriteTool(o.product, o.tool)) throw new GoogleError(`"${o.tool}" isn't allowed.`, "not_allowed", 403);
  // A read you just approved: answer from that result instead of asking Google again. (Never for a change: a change
  // you approved on Google's question has already happened, and is picked up by takeApprovedResult.)
  if (!answer && !isWriteTool(o.product, o.tool)) {
    sweep();
    const k = resultKey(o.accountId, o.product, o.tool, o.args);
    const hit = approvedResults.get(k);
    if (hit) {
      approvedResults.delete(k);
      return hit.value;
    }
  }
  countCall(o.db, o.product);
  const id = randomUUID();
  // Nikki can show Google's approval questions to you (form elicitation). It never answers them itself: an answer is
  // only ever sent from answerApproval(), after your tap. The arguments are sent byte-identical on the retry.
  const params = () => ({
    name: o.tool,
    arguments: o.args,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": versionFor(o.product),
      "io.modelcontextprotocol/clientInfo": { name: "Nikki", version: "1.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    },
    ...(answer ? { requestState: answer.requestState, inputResponses: answer.inputResponses } : {}),
  });
  const body: Record<string, unknown> = { jsonrpc: "2.0", id, method: "tools/call", params: params() };
  let token = await o.token(false);
  const attempt = async () => {
    let res = await post(o, body, token);
    if (res.status === 401) {
      token = await o.token(true);
      res = await post(o, body, token);
    }
    const msg = [401, 403, 429].includes(res.status) ? null : await readRpc(res, id).catch(() => null);
    return { res, msg };
  };
  let { res, msg } = await attempt();
  // Google refused the protocol version: try the next one it supports (a few tries at most).
  for (let i = 0; i < PROTOCOL_VERSIONS.length && !msg?.result && UNSUPPORTED.test(JSON.stringify(msg?.error ?? "")); i++) {
    const v = nextVersion(o.product, msg?.error);
    if (!v) break;
    agreed.set(o.product, v);
    for (const k of [...sessions.keys()]) if (k.startsWith(`${o.accountId}:${o.product}:`)) sessions.delete(k);
    body.params = params();
    ({ res, msg } = await attempt());
  }
  if (![401, 403, 429].includes(res.status) && !msg?.result && needsHandshake(res.status, msg)) {
    await initialize(o, token);
    ({ res, msg } = await attempt());
  }
  if (res.status === 401) {
    countCall(o.db, o.product, true);
    throw new GoogleError("Google needs you to sign in again.", "auth", 401);
  }
  if (res.status === 403) {
    countCall(o.db, o.product, true);
    const detail = plainGoogleMessage(await res.text().catch(() => ""));
    throw new GoogleError(`Google refused the request. ${detail ? `Google said: ${detail}` : ""}`.trim(), "forbidden", 403);
  }
  if (res.status === 429) {
    countCall(o.db, o.product, true);
    throw new GoogleError("Google's limit for now has been reached. Try again in a few minutes.", "quota", 429);
  }
  if (!msg) {
    countCall(o.db, o.product, true);
    throw new GoogleError(`Google answered with an error (HTTP ${res.status}).`, "server");
  }
  if (msg.error) {
    countCall(o.db, o.product, true);
    const text = plainGoogleMessage(msg.error.message ?? msg.error);
    if (/MissingRequiredClientCapability|elicitation/i.test(text)) throw new GoogleError("Google asked for an approval step Nikki can't show, so Nikki stopped and changed nothing.", "approval_needed", 409);
    if (msg.error.code === -32020) console.error(`[google] ${o.product} ${o.tool}: header mismatch: ${text}`);
    throw new GoogleError(`Google couldn't do that: ${text}`, "server");
  }
  const result = msg.result ?? {};
  if (result.resultType === "input_required") {
    const ap = toApproval(o, result, answer?.inputResponses ?? {});
    if (!ap) throw new GoogleError("Google asked a question Nikki can't show yet, so Nikki stopped and changed nothing.", "approval_needed", 409);
    sweep();
    pending.set(ap.id, ap);
    const { args: _a, requestState: _r, key: _k, prior: _p, at: _t, ...shown } = ap;
    const what = isWriteTool(o.product, o.tool)
      ? { send_message: "send this email", reply: "send this reply", create_event: "add this event", update_event: "change this event", delete_event: "cancel this event" }[o.tool]
      : isDraftTool(o.product, o.tool) && o.tool !== "get_draft"
        ? "save this draft"
        : "read this";
    throw new GoogleError(`Google wants your permission before Nikki can ${what}.`, "approval_needed", 409, shown);
  }
  if (result.isError) {
    countCall(o.db, o.product, true);
    const text = arr(result.content).map((c: any) => c?.text ?? "").join(" ");
    throw new GoogleError(`Google couldn't do that: ${plainGoogleMessage(text) || "unknown error"}`, "server");
  }
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = arr(result.content).find((c: any) => c?.type === "text")?.text;
  if (typeof text === "string") {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return result;
}

export const forgetMcpSessions = (accountId: string) => {
  for (const k of [...sessions.keys()]) if (k.startsWith(`${accountId}:`)) sessions.delete(k);
};
