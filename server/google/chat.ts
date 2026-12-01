import type { DB } from "../db.js";
import { currentPlan } from "../db.js";
import { addDays, localNow, localToUtc, weekdayOf } from "../time.js";
import { listSpaces } from "../system/spaces.js";
import { accountName, listGoogleAccounts, usableAccounts, type GoogleAccount } from "./accounts.js";
import { eventsBetween, STALE_MS, syncGoogleCalendar, UNAVAILABLE_RETRY_MS } from "./calendarSync.js";
import { getFeeds } from "../calendar.js";
import { getConversation, latestFromSender, reasonText, searchEmail, sortNewest, type EmailSummary } from "./gmail.js";
import { GoogleError, type ApprovalRequest } from "./mcp.js";
import { UserFacingError } from "../errors.js";
import { composeEmail, draftReply, explainEmail } from "./understand.js";
import { sendHint } from "./emailSend.js";
import { chooseVersion, driveAccounts, failureText, searchDocuments, sourceLine, type DocHit } from "./drive.js";
import { mentionsAttachment, MISSING_ATTACHMENT } from "../../shared/types.js";
import { attachToDraft } from "./attachments.js";
import { getDraft, updateDraft, type EmailDraftRecord } from "./drafts.js";
import { removeAttachment } from "./attachments.js";
import { triageThreads, type Bucket } from "./triage.js";
import { dayBriefingAnswer, meetingPrepAnswer, projectUpdateAnswer } from "../briefing.js";

/**
 * Email and calendar questions in the existing chat, answered by the app itself (no AI, no cost):
 *   "Show me my latest emails", "Find emails from Asha", "Emails about the venue contract",
 *   "What's my schedule today?", "Do I have any meetings tomorrow?", "What information can you access?"
 *
 * Detection is deliberately narrow: a request to look something up, never a request to do something. Anything else
 * ("email Asha about the invoice", "schedule a call", "plan my day") goes to the planner exactly as before.
 * Calendar questions are only answered here once a Google calendar is connected, so nothing changes until then.
 */

export type Intent =
  | { kind: "access" }
  | { kind: "clarify"; text: string }
  | { kind: "email"; query: string; label: string; limit: number; account?: string; triage?: boolean }
  | { kind: "email_explain"; query: string | null; question: string; label: string; pick?: number; account?: string }
  | { kind: "email_draft"; query: string | null; instruction: string; label: string; pick?: number; account?: string; alternative?: boolean; attach?: string; attachLink?: boolean }
  | { kind: "email_open"; query: string | null; label: string; pick?: number; account?: string }
  | { kind: "calendar"; from: string; to: string; label: string }
  | { kind: "next_event" }
  | { kind: "free"; date: string; start: string; end: string; label: string }
  | { kind: "briefing"; date?: string }
  | { kind: "meeting_prep"; subject: string; date?: string }
  | { kind: "project_update"; subject: string };

const ASK = /^(?:hey\s+nikki[,!]?\s+|nikki[,!]?\s+)?(?:please\s+)?(?:can you\s+|could you\s+|would you\s+)?(?:show|find|search|list|get|check|look|pull up|bring up|open|give me|tell me|any|what|what's|whats|which|did|have|has|do i|are there|is there|is anything|latest|recent|unread|how many|who)\b/i;
/** Questions about something Nikki did or should do ("have you added the dinner to my calendar?") are for the planner. */
const ABOUT_NIKKI_DOING = /\b(?:did|have|has|can|could|will|would)\s+(?:you|nikki)\b.*\b(?:add|added|put|create|created|schedule|scheduled|set|book|booked|block|blocked|remind|move|moved)\b|\b(?:add|put|schedule|book|block)\b.*\b(?:to|on|in|into)\s+(?:my|our|the)\s+(?:calendar|reminders?|plan|schedule)\b/i;
const DOING = /^(?:please\s+)?(?:write|draft|reply|respond|send|forward|compose|email|mail|archive|delete|label|move|mark|schedule|add|create|book|set up|cancel|reschedule|block|plan|remind)\b/i;

/** "Email from the bank", "Latest mail from Asha", "Emails about the venue": a look-up written as a noun phrase. */
const NOUN_ASK = /^(?:(?:the|my)\s+)?(?:(?:latest|last|recent|newest|new|unread|important|any)\s+)*(?:e-?mails?|mails?|messages?)\s+(?:from|by|about|regarding|re|on|with|today|yesterday|this|last)\b/i;
/** "Central Bank's last email", "pull up Asha's emails": the sender comes before the word email. */
function possessive(t: string): RegExpExecArray | null {
  const core = t
    .trim()
    .replace(/^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?/i, "")
    .replace(/^(?:pull up|bring up|show|find|get|open|see|check|read|give)\s+(?:me\s+)?/i, "")
    .replace(/^(?:what(?:'s| is| was)|which is|who sent)\s+/i, "")
    .replace(/^the\s+/i, "");
  const m = /^([A-Za-z0-9][\w.&@'’-]*(?:\s+[A-Za-z0-9][\w.&@'’-]*){0,3}?)\s+(?:(?:last|latest|most recent|newest|recent|new|unread)\s+)?(?:e-?mails?|mails?|messages?)\s*(?:please)?\s*[?.!]*$/i.exec(core);
  if (!m || /^(?:my|our|your|me|a|an|any|all|new|unread|important|starred|latest|last|recent|newest|most recent|the|this|that|these|those)$/i.test(m[1].trim())) return null;
  // "y last email", "ny last email": a typo for "my", not a sender. Real short names keep their 's ("Al's email").
  if (m[1].trim().length <= 2 && !/['’]s$/.test(m[1].trim())) return null;
  if (/^(?:full|whole|entire|actual|complete|original|real|same|other|previous|first|that|this)\b/i.test(m[1].trim())) return null;
  if (/^(?:my|our|your|me)\b/i.test(m[1])) return null;
  return m;
}
const EMAIL_WORD = /\b(e-?mails?|mails?|inbox|gmail|messages? from)\b|\b(?:have i|did i|i)\s+(?:received|receive|get|got|gotten)\b|\banything new\b|\bnew messages?\b|\b(?:heard|anything) from\b|\b(?:sent|wrote|emailed|messaged) me\b/i;
const CAL_WORD = /\b(schedule|calendar|meetings?|events?|appointments?|agenda|calls?|busy|booked|happening|free|available|availability)\b|\bwhat(?:'s| is)? on\b|\bwhats on\b|\bmy day\b|\bplans? (?:for|today|tomorrow)\b/i;
const PRONOUN_PERSON = /^(?:this|that|the) (?:person|guy|lady|man|woman|sender|client|one)$|^(?:him|her|them|someone|somebody|anyone|they)$/i;
const ACCESS = /\b(what|which)\b.*\b(information|info|data|accounts?|things|stuff)\b.*\b(can|do|are)\s+you\b.*\b(access|see|read|have|connected)\b|\bwhat can you (see|access|read)\b|\bwhat('s| is) connected\b|\bshow me what (information |data )?you can access\b|\bwhich accounts\b/i;

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function quote(s: string) {
  const t = s.trim().replace(/["“”]/g, "");
  return /\s/.test(t) ? `"${t}"` : t;
}

const STOP_TAIL = /\s+(?:today|yesterday|this week|last week|this month|recently|please|in my inbox|in gmail|from (?:this|last) week)\s*$/i;

/** Builds a Gmail search from plain words. Returns null when the text isn't an email lookup. */
export function emailIntent(text: string, today: string): Extract<Intent, { kind: "email" | "clarify" }> | null {
  const t = text.trim();
  // "What needs my reply?", "who am I waiting on?", "anything important in my inbox?": sorted, not just listed.
  if (/\b(?:need|needs|needing|waiting (?:for|on)|owe)\b.*\b(?:repl(?:y|ies)|respon(?:se|d)|answer)|\bwhat am i waiting (?:on|for)\b|\bwho (?:do i|should i) (?:reply|respond|answer)\b|\b(?:anything|what'?s) (?:important|urgent)\b.*\b(?:inbox|e-?mails?|mail)\b/i.test(t)) {
    const q = /\btoday\b/i.test(t) ? "in:inbox newer_than:1d" : /\bweek\b/i.test(t) ? "in:inbox newer_than:7d" : "in:inbox newer_than:3d";
    return { kind: "email", query: q, label: "Your inbox", limit: 25, triage: true };
  }
  if (!EMAIL_WORD.test(t) || (DOING.test(t) && !NOUN_ASK.test(t)) || !(ASK.test(t) || NOUN_ASK.test(t) || /\?\s*$/.test(t))) return null;
  const parts: string[] = [];
  const said: string[] = [];
  const lower = t.toLowerCase();
  const fromM = /\b(?:from|by|sent by)\s+([\w.+-]+@[\w-]+(?:\.[\w-]+)+|[^?.,!]+?)(?=\s+(?:about|regarding|re|on|related|concerning|mentioning|this|last|today|yesterday|in|since|that|which|with|to)\b|[?.,!]|$)/i.exec(t);
  // "Did Ravi email me…", "Has Asha written to me…", "Anything Ravi sent me…"
  const byM = fromM ? null : /\b(?:did|has|have)\s+([\w.+-]+@[\w-]+(?:\.[\w-]+)+|[A-Za-z][\w'-]*(?:\s+[A-Z][\w'-]*)?)\s+(?:e-?mail(?:ed)?|mail(?:ed)?|messaged?|written|wrote|sent|replied|got back)\b(?:\s+(?:to\s+)?me)?/i.exec(t);
  // "Central Bank's last email", "pull up Asha's emails", "central banks latest mail"
  const ownM = fromM || byM ? null : possessive(t);
  const fromWho = fromM ?? (byM && !/^(i|you|we|anyone|anybody|someone|somebody|they|he|she|it)$/i.test(byM[1]) ? byM : null) ?? (ownM && !/^(my|our|your|the|a|an|any|all|new|unread|important|starred|latest|last|recent)$/i.test(ownM[1].trim()) ? ownM : null);
  if (fromWho && !/^(me|myself)$/i.test(fromWho[1].trim())) {
    const fromM = fromWho;
    const who = fromM[1].replace(/^(?:my|the)\s+/i, "").trim();
    if (PRONOUN_PERSON.test(who)) return { kind: "clarify", text: "Who do you mean? Tell me their name or email address, for example: “latest email from Asha”." };
    if (who && fromWho === ownM && !/['’]s$|s['’]$/.test(who) && /[a-z]{3,}s$/i.test(who)) {
      // "central banks last email": the s may be a possessive, so look for both spellings.
      const one = who.slice(0, -1);
      parts.push(`{from:${quote(who)} from:${quote(one)}}`);
      said.push(`from ${one}`);
    } else if (who) {
      parts.push(`from:${quote(who.replace(/['’]s$|['’]$/, ""))}`);
      said.push(`from ${who.replace(/['’]s$|['’]$/, "")}`);
    }
  }
  const toM = /\b(?:i sent|sent)\s+to\s+([^?.,!]+?)(?=\s+(?:about|regarding|on|this|last|today|yesterday)\b|[?.,!]|$)/i.exec(t);
  if (toM) {
    parts.push("in:sent", `to:${quote(toM[1])}`);
    said.push(`you sent to ${toM[1].trim()}`);
  } else if (/\b(?:i sent|my sent|sent mail|sent emails?)\b/i.test(t)) {
    parts.push("in:sent");
    said.push("you sent");
  }
  const aboutM = /\b(?:about|regarding|related to|relating to|on the subject of|concerning|mentioning|subject)\s+(.+?)(?=[?.!]|$)/i.exec(t);
  if (aboutM) {
    const topic = aboutM[1].replace(STOP_TAIL, "").replace(/^(?:the|my)\s+/i, "").trim();
    if (topic) {
      parts.push(quote(topic));
      said.push(`about “${topic}”`);
    }
  }
  if (/\bunread\b/.test(lower)) (parts.push("is:unread"), said.unshift("unread"));
  if (/\bimportant\b/.test(lower)) (parts.push("is:important"), said.unshift("important"));
  if (/\bstarred\b/.test(lower)) (parts.push("is:starred"), said.unshift("starred"));
  if (/\battachments?\b/.test(lower)) (parts.push("has:attachment"), said.push("with attachments"));
  const ymd = (d: string) => d.replace(/-/g, "/");
  if (/\btoday\b/.test(lower)) (parts.push(`after:${ymd(today)}`), said.push("today"));
  else if (/\byesterday\b/.test(lower)) (parts.push(`after:${ymd(addDays(today, -1))}`, `before:${ymd(today)}`), said.push("yesterday"));
  else if (/\b(this|past|last) week\b/.test(lower)) (parts.push("newer_than:7d"), said.push("in the last 7 days"));
  else if (/\b(this|past|last) month\b/.test(lower)) (parts.push("newer_than:30d"), said.push("in the last 30 days"));
  else {
    const days = /\b(?:last|past)\s+(\d{1,3})\s+days?\b/i.exec(t);
    if (days) (parts.push(`newer_than:${days[1]}d`), said.push(`in the last ${days[1]} days`));
  }
  if (/\bnew\b/.test(lower) && !/\b(today|yesterday|week|month|days?)\b/.test(lower)) {
    parts.push("newer_than:1d");
    said.push("in the last day");
  }
  const n = /\b(?:latest|last|recent|top|first)\s+(\d{1,2})\b/i.exec(t);
  const single = /\b(?:the )?(?:latest|last|most recent|newest) (?:e-?mail|mail|message)\b(?! ?s)/i.test(t);
  const limit = n ? Math.max(1, Math.min(25, Number(n[1]))) : single ? 3 : 10;
  if (!parts.length || parts.every((p) => /^(is:|newer_than|after:|before:|has:)/.test(p))) parts.unshift("in:inbox");
  const label = said.length ? `Emails ${said.join(", ")}` : "Your latest emails";
  return { kind: "email", query: parts.join(" "), label, limit };
}

// ---------- Stage 1B: explain an email, or draft a reply ----------

/** "it", "that email", "this one", "the first one": the email Nikki showed last. */
const LAST_REF = /^(?:it|this|that|these|those|this one|that one|the (?:first|top|last|latest)(?: one)?|(?:this|that|the) (?:e-?mail|mail|message|one))$/i;
const EXPLAIN_LEAD = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:summari[sz]e|explain|read(?: me)?|go through|break down|tl;?dr)\s+(.+?)[?.!\s]*$/i;
const WHAT_SAY = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:so\s+)?what\s+(?:does|did|do)\s+(.+?)\s+(?:say|said|want|mean|ask(?: for)?|need|write|wrote|tell me|say about .+)[?.!\s]*$/i;
const WHATS_IN = /^(?:hey\s+)?(?:nikki[,!]?\s+)?what(?:'s| is| was)\s+(?:in|inside)\s+(.+?)[?.!\s]*$/i;
const NEED_TO = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:do|should|must)\s+i\s+(?:need to\s+)?(?:do anything|do something|reply|respond|answer|act|take action|worry)(?:\s+(?:about|to|on|for|regarding))?\s+(.+?)[?.!\s]*$/i;
const DRAFT_LEAD = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:(?:draft|write|prepare|suggest)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:short\s+|quick\s+|polite\s+)?(?:reply|response|answer)(?:\s+(?:to|for))?|(?:help me\s+)?(?:reply|respond|answer)(?:\s+to)?)\s+(.+?)$/i;
const SAYING = /\s+(?:saying|to say|and say|that says|telling (?:them|him|her)|and tell (?:them|him|her)|that|:)\s+(.+)$/i;

/** Turns "the central bank email", "Asha's last email", "Ravi" into a Gmail search, or null for "it/that email". */
function targetQuery(target: string, today: string): { query: string | null; who: string } | null {
  const t = target.trim().replace(/[?.!,]+$/, "").replace(/^(?:to|about|on|regarding)\s+/i, "");
  if (!t) return null;
  if (LAST_REF.test(t)) return { query: null, who: "" };
  if (/\b(e-?mails?|mails?|messages?)\b/i.test(t)) {
    const i = emailIntent(`show ${t}`, today);
    if (i?.kind === "email" && i.query !== "in:inbox") return { query: i.query, who: i.label.replace(/^Emails\s*/, "") };
    if (i?.kind === "email") return { query: "in:inbox", who: "" };
    return null;
  }
  // A bare name or company: "what did Ravi say?"
  if (/^[A-Za-z0-9][\w.&@'’-]*(?:\s+[A-Za-z0-9][\w.&@'’-]*){0,3}$/.test(t) && !/\b(?:about|on|for|with|regarding|and|or|to|in|at|my|your|our|everyone|everybody|all|team|them|him|her|you|me|i|day|week|plan|tasks?|calendar|schedule|today|tomorrow|yesterday)\b/i.test(t)) {
    const who = t.replace(/['’]s$/, "");
    return { query: `from:${quote(who)}`, who: `from ${who}` };
  }
  return null;
}

/** "Show it as it is", "show me the full email", "open it": the email itself, word for word, without AI. */
const OPEN_FULL = /\b(?:as it is|word for word|in full|full text|verbatim|(?:the\s+)?(?:actual|full|whole|entire|complete|original|real)\s+(?:e-?mail|mail|message|text|thing))\b/i;
const OPEN_IT = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:open|show(?: me)?|display|pull up)\s+(?:it|that|this|that one|this one|(?:that|this|the) (?:e-?mail|mail|message))(?:\s+(?:please|again))?[?.!\s]*$/i;
export function openIntent(text: string, today: string): Extract<Intent, { kind: "email_open" }> | null {
  const t = text.trim();
  if (t.length > 200 || DOING.test(t)) return null;
  if (!OPEN_FULL.test(t) && !OPEN_IT.test(t)) return null;
  const from = /\bfrom\s+(.+?)(?=\s+(?:in full|as it is|word for word|verbatim)\b|[?.!]|$)/i.exec(t);
  if (from) {
    const q = targetQuery(`${from[1]}'s email`, today);
    if (q?.query) return { kind: "email_open", query: q.query, label: `Email ${q.who}` };
  }
  return { kind: "email_open", query: null, label: "That email" };
}

/** "What does the central bank email say?", "Summarise Asha's email", "Draft a reply to it saying I'll confirm Monday". */
export function understandIntent(text: string, today: string): Extract<Intent, { kind: "email_explain" | "email_draft" }> | null {
  const t = text.trim();
  if (t.length > 300) return null;
  const d = DRAFT_LEAD.exec(t);
  if (d) {
    let target = d[1];
    let instruction = "";
    const s = SAYING.exec(target);
    if (s) {
      instruction = s[1].trim();
      target = target.slice(0, s.index);
    }
    // "reply to Asha" needs an email to reply to; "reply to everyone about X" stays with the planner.
    const q = targetQuery(target, today);
    if (!q) return null;
    return { kind: "email_draft", query: q.query, instruction, label: q.who ? `Reply to the email ${q.who}` : "Reply" };
  }
  const m = EXPLAIN_LEAD.exec(t) ?? WHAT_SAY.exec(t) ?? WHATS_IN.exec(t) ?? NEED_TO.exec(t);
  if (!m) return null;
  const target = m[1];
  // "what does Nikki/this app/my day…" isn't about an email: only an email, a sender, or "it" after an email.
  const q = targetQuery(target, today);
  if (!q) return null;
  if (q.query && !/\b(e-?mails?|mails?|messages?|inbox)\b/i.test(t) && !WHAT_SAY.test(t) && !NEED_TO.test(t)) return null;
  if (!q.query && m.input === t && !/\b(e-?mails?|mails?|messages?)\b/i.test(t) && !EXPLAIN_LEAD.test(t) && !WHAT_SAY.test(t) && !NEED_TO.test(t)) return null;
  return { kind: "email_explain", query: q.query, question: t, label: q.who ? `Email ${q.who}` : q.query ? "Your latest email" : "That email" };
}

/**
 * Gmail reads after:/before: dates as midnight US Pacific time, so "today" in India could still be tomorrow there and
 * find nothing. Dates are turned into exact moments (seconds since 1970) at midnight in your own time zone.
 */
export function gmailDates(query: string, tz: string): string {
  return query.replace(/\b(after|before|older|newer):(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/gi, (m, op: string, y: string, mo: string, d: string) => {
    const date = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
    const at = localToUtc(date, "00:00", tz).getTime();
    if (!Number.isFinite(at)) return m;
    const word = /^(after|newer)$/i.test(op) ? "after" : "before";
    return `${word}:${Math.floor(at / 1000)}`;
  });
}

function notConnected(db: DB): ChatAnswer {
  const waiting = listGoogleAccounts(db).find((a) => a.status === "needs_reconnect");
  return {
    text: waiting ? `Google needs you to sign in again before I can read ${waiting.email}. Open Context → Accounts and tap Reconnect.` : "Gmail isn't connected yet, so I can't look at your email. You can connect it in Context → Accounts.",
    meta: { google: { kind: "notice", link: "/?view=context#accounts" } },
  };
}

export function approvalAnswer(db: DB, ap: ApprovalRequest, what: "gmail" | "calendar" | "drive" = "gmail", after = ""): ChatAnswer {
  const who = listGoogleAccounts(db).find((a) => a.id === ap.accountId)?.email ?? (what === "calendar" ? "your calendar" : what === "drive" ? "your Google Drive" : "your Gmail");
  const thing = what === "calendar" ? `the calendar of ${who}` : what === "drive" ? `the Google Drive of ${who}` : who;
  return {
    text: `Google wants your permission before Nikki can read ${thing}. Choose below; only your tap answers Google, and Nikki stays read-only.${after ? ` ${after}` : ""}`,
    meta: { google: { kind: "approval", approval: ap, accountEmail: who, source: `${what === "calendar" ? "Google Calendar" : what === "drive" ? "Google Drive" : "Gmail"} · asked by Google · nothing was read yet` } },
  };
}

/** Emails Nikki showed or explained most recently in chat, newest card first: for "what does it say?", "the second one". */
export function shownEmails(db: DB): { accountId: string; threadId: string; sender: string; subject: string; date?: string | null; senderEmail?: string | null }[] {
  const rows = db.prepare("SELECT meta FROM messages WHERE role = 'assistant' AND meta LIKE '%\"google\"%' ORDER BY seq DESC LIMIT 15").all() as { meta: string }[];
  for (const r of rows) {
    let g: Record<string, any> | undefined;
    try {
      g = JSON.parse(r.meta)?.google;
    } catch {
      continue;
    }
    if (!g) continue;
    if (["email_explain", "email_draft", "email_open"].includes(g.kind) && g.accountId && g.threadId) return [{ accountId: g.accountId, threadId: g.threadId, sender: g.sender ?? "", subject: g.subject ?? "", senderEmail: g.senderEmail ?? null }];
    if (g.kind === "email" && Array.isArray(g.items) && g.items.length) {
      return g.items.filter((i: any) => i?.accountId && i?.threadId).map((i: any) => ({ accountId: i.accountId, threadId: i.threadId, sender: i.sender ?? "", subject: i.subject ?? "", date: i.date ?? null, senderEmail: i.senderEmail ?? null }));
    }
  }
  return [];
}

/** The email shown last, or the n-th (1-based) of the list shown last. */
export function lastShownEmail(db: DB, pick = 1): { accountId: string; threadId: string } | null {
  const list = shownEmails(db);
  const e = list[Math.max(1, pick) - 1] ?? null;
  return e ? { accountId: e.accountId, threadId: e.threadId } : null;
}

const fmtDay = (d: string, today: string) =>
  d === today ? "today" : d === addDays(today, 1) ? "tomorrow" : new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${d}T12:00:00Z`));

/**
 * Other ways to write a sender search that found nothing. Gmail matches whole words, so from:(central bank) misses
 * bmcoch1292@centralbank.bank.in: try the words joined (from:centralbank), then the words anywhere in the email.
 */
export function broaderQueries(query: string): string[] {
  const m = query.match(/\bfrom:(?:\(([^)]*)\)|"([^"]*)"|(\S+))/i);
  if (!m) return [];
  const who = (m[1] ?? m[2] ?? m[3] ?? "").replace(/["()]/g, " ").trim();
  const words = who.split(/\s+/).filter((w) => w && !/^(or|and)$/i.test(w));
  if (!words.length || words.some((w) => w.includes("@"))) return [];
  const rest = query.replace(m[0], " ").replace(/\s+/g, " ").trim();
  const out: string[] = [];
  if (words.length > 1) out.push(`from:${words.join("")} ${rest}`.trim());
  out.push(`${words.length > 1 ? `"${words.join(" ")}"` : words[0]} ${rest}`.trim());
  return out.filter((q) => q !== query);
}

/** searchEmail, then the broader forms of a sender search if the first found nothing. */
async function searchWithFallback(db: DB, o: { accountId: string; query: string; limit: number; fresh?: boolean }, tz: string) {
  let r = await searchEmail(db, { accountId: o.accountId, query: gmailDates(o.query, tz), limit: o.limit, fresh: o.fresh });
  const omitted = [...r.omitted];
  let used = o.query;
  if (!r.threads.length) {
    for (const q of broaderQueries(o.query)) {
      const next = await searchEmail(db, { accountId: o.accountId, query: gmailDates(q, tz), limit: o.limit, fresh: o.fresh });
      omitted.push(...next.omitted);
      if (next.threads.length) {
        r = next;
        used = q;
        break;
      }
    }
  }
  return { ...r, omitted, used };
}

const heldBack = (omitted: { reason: string; count: number }[]) => {
  const held = omitted.reduce((n, o) => n + o.count, 0);
  return held ? ` Google held back ${held} conversation${held === 1 ? "" : "s"} for safety (${[...new Set(omitted.map((o) => reasonText(o.reason)))].join(", ")}), so I can't see ${held === 1 ? "it" : "them"}; open Gmail to check.` : "";
};

/** Conversations looked at per account to find "their latest email". */
export const PICK_SEARCH_LIMIT = 10;

/** Up to this many Gmail accounts are searched together. */
export const MAX_SEARCH_ACCOUNTS = 5;

/**
 * The accounts a request covers: all of them, or only the one you named ("in my Revivo account", an address).
 * Returns null when you named an account Nikki doesn't have, so it can say so rather than guess.
 */
export function pickAccounts(accounts: GoogleAccount[], named?: string): GoogleAccount[] | null {
  const n = (named ?? "").trim().toLowerCase().replace(/\s+account$/, "");
  if (!n || /^(all|both|every|any|all accounts|both accounts)$/.test(n)) return accounts.slice(0, MAX_SEARCH_ACCOUNTS);
  const hit = accounts.filter((a) => {
    const email = (a.email ?? "").toLowerCase();
    const label = (a.label ?? "").toLowerCase();
    return email === n || email.split("@")[0] === n || (label && (label === n || label.includes(n) || n.includes(label))) || (n.length >= 4 && email.includes(n));
  });
  return hit.length ? hit : null;
}

const accountList = (accounts: GoogleAccount[]) => accounts.map((a) => accountName(a)).join(", ");

/** Stage 1B: finds the email you mean, then explains it or drafts a reply (AI, only when you ask). */
async function understandAnswer(db: DB, intent: Extract<Intent, { kind: "email_explain" | "email_draft" | "email_open" }>, tz: string): Promise<ChatAnswer | null> {
  const today = localNow(tz).date;
  const all = usableAccounts(db, "gmail");
  if (!all.length) return notConnected(db);
  const accounts = pickAccounts(all, intent.account);
  if (!accounts) return { text: `I don't have an account called “${intent.account}”. Your connected Gmail accounts are: ${accountList(all)}.`, meta: { google: { kind: "notice" } } };
  let target: { accountId: string; threadId: string } | null = null;
  let usedQuery = intent.query ?? "";
  if (intent.query === null) {
    target = lastShownEmail(db, intent.pick ?? 1);
    if (!target) return null; // nothing shown yet: "what does it say?" is the planner's question
  } else {
    let found: EmailSummary[] = [];
    const errors: string[] = [];
    const omitted: { reason: string; count: number }[] = [];
    const tried = new Set<string>([intent.query]);
    const usedBy = new Map<string, string>();
    for (const a of accounts) {
      try {
        // "Their latest email": look at enough conversations (Gmail doesn't always list the newest first) and
        // fetch fresh, so an email that arrived a minute ago isn't missed.
        const r = await searchWithFallback(db, { accountId: a.id, query: intent.query, limit: PICK_SEARCH_LIMIT, fresh: true }, tz);
        found.push(...r.threads);
        r.threads.forEach((t) => usedBy.set(t.threadId, r.used));
        omitted.push(...r.omitted);
        if (!r.threads.length) broaderQueries(intent.query).forEach((q) => tried.add(q));
      } catch (e) {
        if (e instanceof GoogleError && e.approval) return approvalAnswer(db, e.approval);
        errors.push(`${a.email}: ${(e as Error).message}`);
      }
    }
    // Newest by the message that matters: from the person you named, never your own later reply or forward.
    found = sortNewest(found, intent.query, all.map((a) => a.email ?? ""));
    if (!found.length) {
      return {
        text: errors.length ? `I couldn't search Gmail just now. ${errors[0]}` : `I couldn't find an email ${intent.label.replace(/^(?:Email|Reply to the email)\s*/, "") || "like that"}. I searched Gmail for: ${[...tried].join(", then ")}.${heldBack(omitted)} Try their name as it appears in Gmail, or their email address.`,
        meta: { google: { kind: "notice" } },
      };
    }
    target = { accountId: found[0].accountId, threadId: found[0].threadId };
    usedQuery = usedBy.get(found[0].threadId) ?? intent.query;
  }
  const acct = all.find((a) => a.id === target!.accountId);
  const via = all.length > 1 && acct ? ` · ${accountName(acct)}` : "";
  try {
    if (intent.kind === "email_open") {
      // Word for word, no AI: the latest message in the conversation, as Gmail has it.
      const c = await getConversation(db, target.accountId, target.threadId);
      const m = latestFromSender(c.messages, usedQuery);
      const body = (m?.body || "(No text. Open it in Gmail to see it.)").trim();
      const cut = body.length > 4000;
      const head = `From: ${m?.sender ?? ""}${m?.senderEmail && m.senderEmail !== m.sender ? ` <${m.senderEmail}>` : ""}\nDate: ${m?.date ? fmtWhen(m.date, tz) : ""}\nSubject: ${c.subject}${m?.attachments.length ? `\nAttachments: ${m.attachments.map((a) => a.filename).join(", ")} (Google doesn't let Nikki open email attachments. In Gmail, use “Save to Drive” on one, then ask me to read it.)` : ""}`;
      return {
        text: `${head}\n\n${cut ? `${body.slice(0, 4000)}\n\n[…the rest is in the Email tab]` : body}`,
        meta: {
          google: {
            kind: "email_open",
            accountId: target.accountId,
            accountIds: [target.accountId],
            threadId: target.threadId,
            subject: c.subject,
            sender: m?.sender ?? "",
            link: c.link,
            messages: c.messages.length,
            fetchedAt: new Date().toISOString(),
            source: `Gmail${via} · shown as it is, no AI${c.messages.length > 1 ? ` · latest of ${c.messages.length} messages` : ""}`,
          },
        },
      };
    }
    if (intent.kind === "email_explain") {
      const { ref, insight } = await explainEmail(db, { ...target, question: intent.question, today });
      const lines = [`${ref.sender ? `${ref.sender}: ` : ""}“${ref.subject}”`, insight.summary];
      if (insight.needsReply) lines.push("They're waiting for a reply from you.");
      for (const a of insight.actions) lines.push(`• ${a.title}${a.deadline ? ` (by ${fmtDay(a.deadline, today)})` : ""}`);
      if (insight.caution) lines.push(`Careful: ${insight.caution}`);
      return {
        text: lines.join("\n"),
        meta: {
          google: {
            kind: "email_explain",
            accountId: ref.accountId,
            accountIds: [ref.accountId],
            threadId: ref.threadId,
            subject: ref.subject,
            sender: ref.sender,
            link: ref.link,
            insight,
            today,
            fetchedAt: new Date().toISOString(),
            source: `Gmail${via} · read by Nikki's AI because you asked · nothing changed in Gmail`,
          },
        },
      };
    }
    const pre = intent.attach && intent.attachLink ? await linkFor(db, intent.attach) : null;
    const { ref, draft } = await draftReply(db, { ...target, instruction: intent.instruction, today, alternative: intent.alternative, ...(pre ? { link: { title: pre.hit.title, url: pre.hit.link! } } : {}) });
    const attached0 = pre ? linkWritten(db, draft.draftId, pre, today) : intent.attach ? await attachFound(db, draft.draftId, intent.attach, today, intent.attachLink) : "";
    const attached = attached0 + missingAttachmentNote(db, draft.draftId);
    return {
      text: `Here's a draft reply to ${ref.sender || draft.to} about “${ref.subject}”.${all.length > 1 && ref.accountEmail ? ` It came to ${ref.accountEmail}, so reply from that account.` : ""}${attached} It's saved in Email → Drafts. ${sendHint(db, ref.accountId, "reply")}`,
      meta: {
        google: {
          kind: "email_draft",
          accountId: ref.accountId,
          accountIds: [ref.accountId],
          threadId: ref.threadId,
          subject: ref.subject,
          sender: ref.sender,
          link: ref.link,
          draft: attached ? { ...draft, body: getDraft(db, draft.draftId)?.body ?? draft.body, attachments: getDraft(db, draft.draftId)?.attachments ?? [] } : draft,
          ...attachAskMeta(draft.draftId, intent.attach, intent.attachLink),
          fetchedAt: new Date().toISOString(),
          source: `Written by Nikki's AI${all.length > 1 && ref.accountEmail ? ` · reply from ${ref.accountEmail}` : ""} · not sent`,
        },
      },
    };
  } catch (e) {
    if (e instanceof GoogleError && e.approval) return approvalAnswer(db, e.approval);
    if (e instanceof GoogleError || e instanceof UserFacingError) return { text: e.message, meta: { google: { kind: "notice" } } };
    throw e;
  }
}

/**
 * "…and attach the budget sheet": finds the file in Drive (accounts where you allowed it) and attaches the newest
 * match to the draft. Says which file, from where and how fresh, and what else matched, so a wrong pick is easy to
 * spot. Never fails the draft itself.
 */
/** "Please find attached" with nothing attached: say so plainly (the draft card and the send preview warn too). */
function missingAttachmentNote(db: DB, draftId: string): string {
  const d = getDraft(db, draftId);
  return d && !(d.attachments ?? []).length && mentionsAttachment(d.body ?? "") ? ` Careful: ${MISSING_ATTACHMENT}` : "";
}

/** Google's Drive question from the last attach attempt on a draft, so the draft card can show it. */
const attachAsks = new Map<string, ApprovalRequest>();
export const takeAttachAsk = (draftId: string) => {
  const a = attachAsks.get(draftId);
  attachAsks.delete(draftId);
  return a ?? null;
};

const attachAskMeta = (draftId: string, words: string | undefined, link?: boolean) => {
  const ask = takeAttachAsk(draftId);
  return ask && words ? { attachAsk: ask, attachWords: words, ...(link ? { attachLink: true } : {}) } : {};
};

/** Where a link goes in the email: before the sign-off ("Best regards, …") if there is one, else at the end. */
export function withLink(body: string, title: string, url: string): string {
  if (body.includes(url)) return body;
  const text = body.replace(/\b(please )?find attached\b/i, (_m, p: string | undefined) => `${p ? (p[0] === "P" ? "Please " : "please ") : ""}find below the link to`);
  const line = `${title}: ${url}`;
  const lines = text.replace(/\s+$/, "").split("\n");
  const signOff = lines.findLastIndex((l) => /^\s*(?:(?:with\s+)?(?:best|kind|warm|warmest)?\s*(?:regards|wishes)|thanks|thank you|many thanks|cheers|sincerely|yours(?: sincerely| truly)?|best)\b[,.!]?/i.test(l));
  // No "Regards": a bare name on its own last line (after a blank line) is the signature.
  const n = lines.length;
  const bareName = n > 2 && !lines[n - 2].trim() && /^[\p{L}][\p{L}.' -]{0,40}$/u.test(lines[n - 1].trim()) && lines[n - 1].trim().split(/\s+/).length <= 3 ? n - 1 : -1;
  const at = signOff > 0 ? signOff : bareName;
  if (at > 0) return [...lines.slice(0, at), line, "", ...lines.slice(at)].join("\n").replace(/\n{3,}/g, "\n\n");
  if (signOff > 0) return [...lines.slice(0, signOff), line, "", ...lines.slice(signOff)].join("\n").replace(/\n{3,}/g, "\n\n");
  return `${lines.join("\n")}\n\n${line}`;
}

const LINK_NOTE = " The link opens only for people who already have access to the file; Nikki can't change sharing, so use Share in Google Drive if they need access.";

/**
 * "Copy the link into the email" after a draft: puts the Drive link of each attached file into the email text and
 * removes the attached copy. Null when the draft has no attached Drive file with a link.
 */
export function linkInsteadOfFile(db: DB, draftId: string): { text: string; draft: EmailDraftRecord } | null {
  const d = getDraft(db, draftId);
  const files = (d?.attachments ?? []).filter((a) => a.link);
  if (!d || !files.length) return null;
  let body = d.body ?? "";
  for (const f of files) body = withLink(body, f.title, f.link!);
  updateDraft(db, draftId, { body });
  for (const f of files) removeAttachment(db, draftId, f.fileId);
  const names = files.map((f) => `“${f.title}”`).join(" and ");
  return {
    text: `Done: the email now has the link to ${names} instead of an attached copy.${LINK_NOTE} If you want the file attached as well, ask me to attach it again. The draft is below; nothing was sent.`,
    draft: getDraft(db, draftId)!,
  };
}

/** True when the request asks for a file's link rather than a copy ("attach the link to the dashboard"). */
export const wantsLink = (text: string) => /\blinks?\b/i.test(text) && !/\b(?:file|copy|excel|pdf|xlsx)\s+and\s+(?:the\s+)?link\b|\blink\s+and\s+(?:the\s+)?(?:file|copy)\b/i.test(text);

/**
 * "Draft an email with the link to …": finds the file BEFORE the email is written, so the drafter can put the link
 * where it belongs. Null when it can't (Drive off, Google's question, no match, an error): the draft is then written
 * first and attachFound explains what happened.
 */
export async function linkFor(db: DB, words: string): Promise<{ hit: DocHit; others: DocHit[]; unsure: string | null } | null> {
  if (!driveAccounts(db).length) return null;
  try {
    const found = await searchDocuments(db, { words: words.split(/\s+/).filter(Boolean) });
    if (!found.hits.length) return null;
    const { best, others, unsure } = chooseVersion(found.hits);
    return best?.link ? { hit: best, others, unsure } : null;
  } catch {
    return null;
  }
}

/** After the drafter wrote the email with the link: makes sure the link is there, and says which file it is. */
function linkWritten(db: DB, draftId: string, l: { hit: DocHit; others: DocHit[]; unsure: string | null }, today: string): string {
  const d = getDraft(db, draftId);
  if (d && !(d.body ?? "").includes(l.hit.link!)) updateDraft(db, draftId, { body: withLink(d.body ?? "", l.hit.title, l.hit.link!) });
  const alt = l.others.length ? ` Other matches: ${l.others.slice(0, 3).map((h) => `“${h.title}”`).join(", ")}.` : "";
  const check = l.unsure ? ` Please check it's the right version before sending: ${l.unsure}` : "";
  return ` It includes the link to “${l.hit.title}” (${sourceLine(l.hit, today)}).${LINK_NOTE}${check}${alt}`;
}

export async function attachFound(db: DB, draftId: string, words: string, today: string, asLink = false): Promise<string> {
  if (!driveAccounts(db).length) return " I couldn't attach a file: Nikki can't read Google Drive yet. Allow it under Context → Accounts (“Allow Drive”), then ask again.";
  try {
    const found = await searchDocuments(db, { words: words.split(/\s+/).filter(Boolean) });
    const ask = found.failures.find((f) => f.approval)?.approval ?? found.sharedAsks[0];
    if (ask && !found.hits.length) {
      attachAsks.set(draftId, ask);
      return ` Nothing is attached yet: Google is asking for your permission before Nikki can read Drive. Answer it on the draft below, and I'll attach the file straight after.`;
    }
    if (found.failures.length && found.failures.length >= found.searched.length) return ` Nothing is attached: ${failureText(found.failures, found.searched)}`;
    if (!found.hits.length) return ` I couldn't find a file matching “${words}” in Drive, so nothing is attached.${failureText(found.failures, found.searched)}`;
    const { best: hit, others, unsure } = chooseVersion(found.hits);
    if (!hit) return " I couldn't find that file, so nothing is attached.";
    if (asLink) {
      if (!hit.link) return ` I found “${hit.title}” but Google didn't give its link, so nothing was added.`;
      const d = getDraft(db, draftId);
      if (d) updateDraft(db, draftId, { body: withLink(d.body ?? "", hit.title, hit.link) });
      const altL = others.length ? ` Other matches: ${others.slice(0, 3).map((h) => `“${h.title}”`).join(", ")}.` : "";
      const checkL = unsure ? ` Please check it's the right version before sending: ${unsure}` : "";
      return ` I added the link to “${hit.title}” (${sourceLine(hit, today)}) to the email text.${LINK_NOTE}${checkL}${altL}`;
    }
    attachToDraft(db, draftId, hit);
    const alt = others.length ? ` ${unsure ? "Other matches" : "Not the right one? Other matches"}: ${others.slice(0, 3).map((h) => `“${h.title}”`).join(", ")}; you can swap it on the draft.` : "";
    const check = unsure ? ` Please check it's the right version before sending: ${unsure}` : "";
    return ` I attached “${hit.title}” (${sourceLine(hit, today)}).${check}${alt}`;
  } catch (e) {
    if (e instanceof UserFacingError || e instanceof GoogleError) return ` I couldn't attach the file: ${e.message}`;
    throw e;
  }
}

/** Works out which day(s) a calendar question is about. */
export function calendarIntent(text: string, today: string): Extract<Intent, { kind: "calendar" }> | null {
  const t = text.trim();
  if (!CAL_WORD.test(t) || DOING.test(t) || ABOUT_NIKKI_DOING.test(t) || !(ASK.test(t) || /\?\s*$/.test(t))) return null;
  if (EMAIL_WORD.test(t)) return null;
  const lower = t.toLowerCase();
  const wd = weekdayOf(today).toLowerCase();
  const day = (d: string, label: string) => ({ kind: "calendar" as const, from: d, to: d, label });
  if (/\bday after tomorrow\b/.test(lower)) return day(addDays(today, 2), "The day after tomorrow");
  if (/\btomorrow\b/.test(lower)) return day(addDays(today, 1), "Tomorrow");
  if (/\bnext week\b/.test(lower)) {
    const toMon = (8 - WEEKDAYS.indexOf(wd)) % 7 || 7;
    const mon = addDays(today, toMon);
    return { kind: "calendar", from: mon, to: addDays(mon, 6), label: "Next week" };
  }
  if (/\bthis week\b|\brest of the week\b/.test(lower)) {
    const toSun = (7 - WEEKDAYS.indexOf(wd)) % 7;
    return { kind: "calendar", from: today, to: addDays(today, toSun), label: "This week" };
  }
  for (let i = 0; i < 7; i++) {
    const name = WEEKDAYS[i];
    if (new RegExp(`\\b${name}\\b`).test(lower)) {
      let diff = (i - WEEKDAYS.indexOf(wd) + 7) % 7;
      if (diff === 0 && new RegExp(`\\bnext ${name}\\b`).test(lower)) diff = 7;
      const d = addDays(today, diff);
      return day(d, diff === 0 ? "Today" : name[0].toUpperCase() + name.slice(1));
    }
  }
  return day(today, "Today");
}

const FREE = /\b(?:am i|are we|i'?m|is my (?:day|afternoon|morning|evening))\s+(?:free|available|busy|booked)\b|\bfree time\b|\bavailability\b|\bany (?:free|open) (?:time|slots?)\b|\bwhen (?:am i|are we) free\b/i;
const NEXT = /\bnext (?:meeting|call|event|appointment)\b|\bwhen(?:'s| is) my next\b|\bwhat(?:'s| is) next on my (?:calendar|schedule)\b/i;

/** "Am I free tomorrow afternoon?", "free at 3pm on Friday" -> a day and a time window. */
export function freeIntent(text: string, today: string, workStart = "09:00", workEnd = "18:00"): Extract<Intent, { kind: "free" }> | null {
  if (!FREE.test(text) || DOING.test(text)) return null;
  const day = calendarIntent(text.replace(FREE, "calendar").replace(/[?.!\s]*$/, "?"), today) ?? { kind: "calendar" as const, from: today, to: today, label: "Today" };
  const lower = text.toLowerCase();
  let start = workStart;
  let end = workEnd;
  let part = "";
  const at = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (at) {
    let h = Number(at[1]);
    const ap = at[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    if (!ap && h >= 1 && h <= 7) h += 12; // "at 3" in a working day means 3 PM
    start = `${String(h).padStart(2, "0")}:${at[2] ?? "00"}`;
    end = `${String(Math.min(23, h + 1)).padStart(2, "0")}:${at[2] ?? "00"}`;
    part = ` at ${h12(start)}`;
  } else if (/\bmorning\b/.test(lower)) (start = "08:00", end = "12:00", part = " morning");
  else if (/\bafternoon\b/.test(lower)) (start = "12:00", end = "17:00", part = " afternoon");
  else if (/\bevening\b|\btonight\b/.test(lower)) (start = "17:00", end = "21:00", part = /tonight/.test(lower) ? " tonight" : " evening");
  return { kind: "free", date: day.from, start, end, label: `${day.label}${part}` };
}

/** "Brief me", "catch me up", "what does my day look like": the day's briefing. */
const BRIEF = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:can you\s+|could you\s+)?(?:give me (?:a |my )?(?:quick )?(?:briefing|brief|rundown|summary of (?:my|the) day)|brief me|catch me up|(?:my |the )?(?:morning |daily |evening )?briefing|what does (?:my |the )?(?:day|today|tomorrow)(?:'s| (?:day|schedule))? look like|what'?s (?:my )?(?:day|today|tomorrow) (?:look(?:ing)? )?like|run me through (?:my |the )?(?:day|today|tomorrow)|how does (?:my |the )?(?:day|today|tomorrow) look)\b/i;
/** "Prepare me for the board call", "prep for my 3 PM", "get me ready for my next meeting". */
const PREP = /^(?:hey\s+)?(?:nikki[,!]?\s+)?(?:please\s+)?(?:can you\s+|could you\s+|help me\s+)?(?:prep(?:are)?|get me ready|brief me)\s+(?:me\s+)?(?:for|on|ahead of|before)\s+(.+?)[?.!]*$/i;
const MEETINGISH = /\b(meeting|call|interview|session|catch.?up|board|review|1:1|one.on.one|lunch|dinner|presentation|pitch|demo|appointment|next|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;

/** Words Nikki's routing listens for. A small typing slip in one of them ("breif", "meetng", "inbx") still counts. */
const VOCAB = ["brief", "briefing", "prepare", "meeting", "meetings", "reply", "replies", "email", "emails", "inbox", "calendar", "tomorrow", "today", "schedule", "remind", "reminder", "important", "notifications", "draft", "drafts", "saved", "gmail", "weekday", "weekdays", "morning", "promised", "owes"];
/** Real words that are one letter away from a routing word and must stay as they are. */
const KEEP = new Set(["replay", "remain", "brie", "drafty", "meting", "owed", "owe", "save", "saves", "notification", "dreaft"]);
function near(a: string, b: string): number {
  // Damerau-Levenshtein distance, capped (only 0, 1, 2 matter here).
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}
export function fixTypos(text: string): string {
  return text.replace(/[A-Za-z]{4,}/g, (w) => {
    const lw = w.toLowerCase();
    if (VOCAB.includes(lw) || KEEP.has(lw)) return w;
    let best: string | null = null;
    let bestD = 9;
    for (const v of VOCAB) {
      const allowed = v.length >= 8 ? 2 : 1;
      const dist = near(lw, v);
      if (dist <= allowed && dist < bestD) (best = v), (bestD = dist);
    }
    return best ?? w;
  });
}

/** Wording only: quote marks, stray punctuation, spaces and small typing slips don't change what a message asks. */
export const plainAsk = (text: string) =>
  fixTypos(
    text
      .trim()
      .replace(/^[\s"'`\u201c\u201d\u2018\u2019\u00ab\u00bb]+|[\s"'`\u201c\u201d\u2018\u2019\u00ab\u00bb]+$/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );

export function briefingIntent(text: string, today: string): Intent | null {
  const t = plainAsk(text);
  const p = PREP.exec(t);
  if (p && MEETINGISH.test(p[1])) {
    const date = /\btomorrow\b/i.test(p[1]) ? addDays(today, 1) : /\btoday\b/i.test(p[1]) ? today : undefined;
    return { kind: "meeting_prep", subject: /\bnext\b/i.test(p[1]) && !/\b\d/.test(p[1]) ? "" : p[1].replace(/\b(my|the|our|today'?s?|tomorrow'?s?)\b/gi, " ").replace(/\s+/g, " ").trim(), ...(date ? { date } : {}) };
  }
  if (BRIEF.test(t)) return { kind: "briefing", ...(/\btomorrow\b/i.test(t) ? { date: addDays(today, 1) } : {}) };
  return null;
}

export function detectIntent(raw: string, today: string, opts: { workStart?: string; workEnd?: string } = {}): Intent | null {
  const text = plainAsk(raw);
  if (text.length > 300) return null;
  if (ACCESS.test(text)) return { kind: "access" };
  const brief = briefingIntent(text, today);
  if (brief) return brief;
  const open = openIntent(text, today);
  if (open) return open;
  const understand = understandIntent(text, today);
  if (understand) return understand;
  const email = emailIntent(text, today);
  if (email) return email;
  if (NEXT.test(text) && !DOING.test(text)) return { kind: "next_event" };
  const ok = (v?: string) => (v && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : undefined);
  const ws = ok(opts.workStart);
  const we = ok(opts.workEnd);
  const hours = ws && we && we > ws ? [ws, we] : [undefined, undefined];
  return freeIntent(text, today, hours[0], hours[1]) ?? calendarIntent(text, today);
}

export interface ChatAnswer {
  text: string;
  meta: Record<string, unknown>;
}

/** "15:00" -> "3:00 PM", matching the rest of the app. */
export const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

const fmtWhen = (iso: string | null, tz: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(d);
};

const itemOf = (r: EmailSummary, all: GoogleAccount[], accounts: GoogleAccount[]) => ({
  accountId: r.accountId,
  accountEmail: r.accountEmail,
  threadId: r.threadId,
  subject: r.subject,
  sender: r.sender,
  senderEmail: r.senderEmail,
  date: r.date,
  unread: r.unread,
  important: r.important,
  messageCount: r.messageCount,
  link: r.link,
  flagged: r.flagged.length > 0,
  ...(r.standing ? { standing: r.standing } : {}),
  ...(all.length > 1 ? { accountName: accountName(accounts.find((a) => a.id === r.accountId) ?? { label: r.accountEmail ?? "", email: r.accountEmail }) } : {}),
});

/** "What needs my reply?": the same search, sorted into needs reply / waiting / worth knowing / noise. */
/**
 * A readable sender: the person's name when the email gives one, otherwise the organisation from the address
 * ("hello@notify.railway.app" -> "Railway", "no-reply@accounts.google.com" -> "Google").
 */
export function senderName(sender: string, email?: string | null): string {
  const name = sender.replace(/<[^>]*>/, "").replace(/"/g, "").trim();
  if (name && !/@/.test(name)) return name;
  const addr = (email || name).toLowerCase();
  const host = addr.split("@")[1] ?? "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return name || addr;
  const two = parts.slice(-2).join(".");
  const org = /^(co|com|org|net|gov|ac|edu|bank)\.[a-z]{2}$/.test(two) && parts.length >= 3 ? parts[parts.length - 3] : parts[parts.length - 2];
  return org ? org.charAt(0).toUpperCase() + org.slice(1) : addr;
}

async function triageAnswer(
  db: DB,
  intent: Extract<Intent, { kind: "email" }>,
  results: EmailSummary[],
  c: { accounts: GoogleAccount[]; all: GoogleAccount[]; errors: string[]; approvals: ApprovalRequest[]; searchUrl: string; tz: string },
): Promise<ChatAnswer> {
  const today = localNow(c.tz).date;
  if (!results.length) {
    const text = c.errors.length ? `I couldn't check Gmail just now. ${c.errors[0]}` : c.approvals.length ? "Google wants your permission before I can read one of your accounts. Answer it on the account's card under Accounts, then ask again." : "Nothing in your inbox for that period, so nothing needs your reply.";
    return { text, meta: { google: { kind: "notice" } } };
  }
  const { map, aiUnavailable } = await triageThreads(db, results, { today });
  const order: Record<Bucket, number> = { needs_reply: 0, action: 1, waiting: 2, fyi: 3, noise: 4 };
  const rows = results
    .map((r) => ({ r, t: map.get(`${r.accountId}|${r.threadId}`)! }))
    .sort((a, b) => order[a.t.bucket] - order[b.t.bucket] || Number(b.t.urgent) - Number(a.t.urgent) || Number(b.r.standing === "important") - Number(a.r.standing === "important") || (Date.parse(b.r.date ?? "") || 0) - (Date.parse(a.r.date ?? "") || 0));
  // Where you wrote last, show who you're waiting on rather than your own name.
  const mine = (r: EmailSummary) => !!r.accountEmail && r.senderEmail?.toLowerCase() === r.accountEmail.toLowerCase();
  const toWhom = (r: EmailSummary) => (r.to[0] ?? "").replace(/<[^>]*>/, "").replace(/"/g, "").trim() || "them";
  const items = rows.map(({ r, t }) => ({ ...itemOf(r, c.all, c.accounts), sender: mine(r) ? `You → ${toWhom(r)}` : senderName(r.sender, r.senderEmail), triage: { bucket: t.bucket, urgent: t.urgent, reason: t.reason } }));
  const count = (b: Bucket) => rows.filter((x) => x.t.bucket === b).length;
  const line = ({ r, t }: (typeof rows)[number]) => `• ${t.urgent ? "⚠ " : ""}${r.standing === "important" ? "★ " : ""}${mine(r) ? `You → ${toWhom(r)}` : senderName(r.sender, r.senderEmail)}: “${r.subject}”${t.reason ? ` (${t.reason})` : ""}${c.all.length > 1 ? ` · ${accountName(c.accounts.find((a) => a.id === r.accountId) ?? { label: r.accountEmail ?? "", email: r.accountEmail })}` : ""}`;
  const needs = rows.filter((x) => x.t.bucket === "needs_reply");
  const todo = rows.filter((x) => x.t.bucket === "action");
  const waiting = rows.filter((x) => x.t.bucket === "waiting");
  const parts: string[] = [];
  parts.push(needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} your reply:\n${needs.slice(0, 6).map(line).join("\n")}${needs.length > 6 ? `\n…and ${needs.length - 6} more below.` : ""}` : "Nobody is waiting for a reply from you.");
  if (todo.length) parts.push(`Needs your action, not a reply (${todo.length}):\n${todo.slice(0, 3).map(line).join("\n")}`);
  if (waiting.length) parts.push(`Waiting on others (${waiting.length}):\n${waiting.slice(0, 3).map(line).join("\n")}`);
  const rest = [count("fyi") ? `${count("fyi")} worth knowing` : "", count("noise") ? `${count("noise")} newsletters or automated` : ""].filter(Boolean).join(", ");
  if (rest) parts.push(`Also: ${rest} (below).`);
  if (aiUnavailable) parts.push(`(Sorted with simple rules, not AI: ${aiUnavailable})`);
  if (c.errors.length) parts.push(`(Couldn't reach ${c.errors.length} account${c.errors.length === 1 ? "" : "s"}.)`);
  const where = c.accounts.length === 1 ? `In ${accountName(c.accounts[0])}: ` : c.all.length > 1 ? `Across your ${c.accounts.length} accounts: ` : "";
  return {
    text: `${where}${parts.join("\n\n")}`,
    meta: {
      google: {
        kind: "email",
        accountId: c.accounts.length === 1 ? c.accounts[0].id : undefined,
        accountIds: c.accounts.map((a) => a.id),
        query: intent.query,
        label: intent.label,
        items,
        more: false,
        triage: true,
        gmailSearchUrl: c.searchUrl,
        fetchedAt: new Date().toISOString(),
        source: `Gmail · read-only · sorted by ${aiUnavailable ? "simple rules" : "Nikki's AI from the sender, subject and preview"} · nothing changed in Gmail`,
      },
    },
  };
}

/** Answers an intent, or returns null to let the planner handle the message as before. */
export async function answerIntent(db: DB, intent: Intent, tz: string): Promise<ChatAnswer | null> {
  const today = localNow(tz).date;
  if (intent.kind === "access") return accessAnswer(db);
  if (intent.kind === "briefing") return dayBriefingAnswer(db, tz, intent.date);
  if (intent.kind === "meeting_prep") return meetingPrepAnswer(db, tz, intent.subject, intent.date);
  if (intent.kind === "project_update") return projectUpdateAnswer(db, tz, intent.subject);
  if (intent.kind === "email_explain" || intent.kind === "email_draft" || intent.kind === "email_open") return understandAnswer(db, intent, tz);
  if (intent.kind === "email") {
    const all = usableAccounts(db, "gmail");
    if (!all.length) return notConnected(db);
    const accounts = pickAccounts(all, intent.account);
    if (!accounts) return { text: `I don't have an account called “${intent.account}”. Your connected Gmail accounts are: ${accountList(all)}.`, meta: { google: { kind: "notice" } } };
    const results: EmailSummary[] = [];
    const errors: string[] = [];
    const omitted: { reason: string; count: number }[] = [];
    const approvals: ApprovalRequest[] = [];
    const shapes: string[] = [];
    let estimate = 0;
    let more = false;
    let searchUrl = "";
    for (const a of accounts) {
      try {
        const r = await searchWithFallback(db, { accountId: a.id, query: intent.query, limit: intent.limit }, tz);
        results.push(...r.threads);
        omitted.push(...r.omitted);
        estimate += r.estimate ?? 0;
        if (r.shape) shapes.push(r.shape);
        more ||= r.more;
        searchUrl ||= r.gmailSearchUrl;
      } catch (e) {
        if (e instanceof GoogleError && e.approval) approvals.push(e.approval);
        else errors.push(`${a.email}: ${(e as Error).message}`);
      }
    }
    if (approvals.length && !results.length) return approvalAnswer(db, approvals[0]);
    results.splice(0, results.length, ...sortNewest(results, intent.query));
    if (intent.triage) return triageAnswer(db, intent, results.slice(0, intent.limit), { accounts, all, errors, approvals, searchUrl, tz });
    const items = results.slice(0, intent.limit).map((r) => ({
      accountId: r.accountId,
      accountEmail: r.accountEmail,
      threadId: r.threadId,
      subject: r.subject,
      sender: r.sender,
      senderEmail: r.senderEmail,
      date: r.date,
      unread: r.unread,
      important: r.important,
      messageCount: r.messageCount,
      link: r.link,
      flagged: r.flagged.length > 0,
      ...(r.standing ? { standing: r.standing } : {}),
      ...(all.length > 1 ? { accountName: accountName(accounts.find((a) => a.id === r.accountId) ?? { label: r.accountEmail ?? "", email: r.accountEmail }) } : {}),
    }));
    const where = accounts.length === 1 ? ` (${accountName(accounts[0])})` : all.length > 1 ? ` (${accounts.length === all.length ? "all your accounts" : accountList(accounts)})` : "";
    let text: string;
    const held = omitted.reduce((n, o) => n + o.count, 0);
    const heldText = heldBack(omitted);
    if (errors.length && !items.length) text = `I couldn't search Gmail just now. ${errors[0]}`;
    else if (!items.length) text = `I didn't find any emails for that${where}. I searched Gmail for: ${intent.query}.${heldText}${!held && shapes.length ? ` (Google's reply contained: ${shapes.join(" | ")}${estimate ? `; it estimated ${estimate} match${estimate === 1 ? "" : "es"}` : ""}.)` : ""}`;
    else {
      const top = items.slice(0, 3).map((i) => `• ${i.standing === "important" ? "★ " : ""}${i.sender}: “${i.subject}”${i.date ? ` (${fmtWhen(i.date, tz)})` : ""}${i.accountName ? ` · ${i.accountName}` : ""}`).join("\n");
      text = `${intent.label}${where}: ${items.length}${more ? "+" : ""} conversation${items.length === 1 ? "" : "s"}.\n${top}${items.length > 3 ? "\n…and more below." : ""}`;
    }
    if (items.length && held) text += `\n(${heldText.trim()})`;
    if (errors.length && items.length) text += `\n(Couldn't reach ${errors.length} account${errors.length === 1 ? "" : "s"}.)`;
    return {
      text,
      meta: {
        google: {
          kind: "email",
          accountId: accounts.length === 1 ? accounts[0].id : undefined,
          accountIds: accounts.map((a) => a.id),
          query: intent.query,
          label: intent.label,
          items,
          more,
          gmailSearchUrl: searchUrl,
          fetchedAt: new Date().toISOString(),
          source: "Gmail · read-only · looked up directly, no AI",
        },
      },
    };
  }
  if (intent.kind === "clarify") return { text: intent.text, meta: { google: { kind: "notice" } } };
  // Calendar questions: answered from every calendar source Nikki has (Google Calendar, calendar links, meetings
  // added in Nikki), with each source's freshness and any source that isn't available right now.
  const cal = await calendarSources(db, tz);
  if (!cal.google) return null; // no Google calendar connected: the planner answers exactly as before
  const notes = cal.problems;
  if (intent.kind === "next_event") {
    const now = localNow(tz);
    const { timed } = eventsBetween(db, now.date, addDays(now.date, 14));
    const next = timed.find((m) => m.date > now.date || m.end > now.time);
    const item = next ? toItem(next, cal) : null;
    const when = item ? `${item.date === now.date ? "today" : item.date === addDays(now.date, 1) ? "tomorrow" : `on ${weekdayOf(item.date)} ${item.date.slice(8)}`} at ${h12(item.start)}` : "";
    const text = item
      ? `${item.start <= now.time && item.date === now.date ? "Happening now" : "Your next one is"}: ${item.title}, ${when} (until ${h12(item.end)}).`
      : "Nothing on your calendar in the next two weeks.";
    return { text: withNotes(text, notes), meta: { google: { kind: "calendar", from: now.date, to: addDays(now.date, 14), label: "Next", items: item ? [item] : [], allDay: [], planBlocks: [], sources: cal.sources, unavailable: notes, fetchedAt: new Date().toISOString(), source: "Your calendars · looked up directly, no AI", today } } };
  }
  if (intent.kind === "free") {
    const { timed, allDay } = eventsBetween(db, intent.date, intent.date);
    const now = localNow(tz);
    const busy: { start: string; end: string; title: string }[] = timed.map((m) => ({ start: m.start, end: m.end, title: m.title }));
    for (const b of currentPlan(db, intent.date)?.blocks ?? []) if (b.kind === "focus" || b.kind === "task") busy.push({ start: b.start, end: b.end, title: `${b.title} (your plan)` });
    let from = intent.start;
    if (intent.date === now.date && now.time > from) from = now.time;
    const clash = busy.filter((b) => b.end > from && b.start < intent.end).sort((a, b) => a.start.localeCompare(b.start));
    const gaps: string[] = [];
    let cursor = from;
    for (const b of clash) {
      if (b.start > cursor && toMin(b.start) - toMin(cursor) >= 15) gaps.push(`${h12(cursor)}–${h12(b.start)}`);
      if (b.end > cursor) cursor = b.end;
    }
    if (intent.end > cursor && toMin(intent.end) - toMin(cursor) >= 15) gaps.push(`${h12(cursor)}–${h12(intent.end)}`);
    let text: string;
    if (from >= intent.end) text = `That time has already passed today.`;
    else if (!clash.length) text = `Yes, ${intent.label.toLowerCase()} (${h12(from)}–${h12(intent.end)}) is free.`;
    else if (!gaps.length) text = `No, ${intent.label.toLowerCase()} is fully booked: ${clash.map((c) => `${h12(c.start)}–${h12(c.end)} ${c.title}`).join("; ")}.`;
    else text = `Partly. ${intent.label}: busy ${clash.map((c) => `${h12(c.start)}–${h12(c.end)} ${c.title}`).join("; ")}. Free ${gaps.join(", ")}.`;
    if (allDay.length) text += `\nAll day: ${allDay.map((a) => a.title).join(", ")}.`;
    return {
      text: withNotes(text, notes),
      meta: { google: { kind: "calendar", from: intent.date, to: intent.date, label: intent.label, items: timed.filter((m) => m.end > intent.start && m.start < intent.end).map((m) => toItem(m, cal)), allDay: allDay.map((a) => ({ id: a.id, date: a.date, title: a.title, link: a.link })), planBlocks: [], sources: cal.sources, unavailable: notes, fetchedAt: new Date().toISOString(), source: "Your calendars · looked up directly, no AI", today } },
    };
  }
  const { timed, allDay } = eventsBetween(db, intent.from, intent.to);
  const items = timed.map((m) => toItem(m, cal));
  const planBlocks: { date: string; start: string; end: string; title: string }[] = [];
  for (let d = intent.from; d <= intent.to; d = addDays(d, 1)) {
    const p = currentPlan(db, d);
    for (const b of p?.blocks ?? []) if (b.kind === "focus" || b.kind === "task") planBlocks.push({ date: d, start: b.start, end: b.end, title: b.title });
  }
  const oneDay = intent.from === intent.to;
  const when = oneDay ? (intent.label === "Today" ? "today" : intent.label === "Tomorrow" ? "tomorrow" : `on ${intent.label}`) : intent.label.toLowerCase();
  let text: string;
  if (!items.length && !allDay.length) text = `Nothing on your calendar ${when}.`;
  else {
    const lines = items.slice(0, 6).map((i) => `• ${oneDay ? "" : `${weekdayOf(i.date).slice(0, 3)} `}${h12(i.start)}–${h12(i.end)} ${i.title}`);
    text = `${items.length} event${items.length === 1 ? "" : "s"} ${when}${allDay.length ? ` plus ${allDay.length} all-day` : ""}:\n${lines.join("\n")}${items.length > 6 ? "\n…and more below." : ""}`;
  }
  return {
    text: withNotes(text, notes),
    meta: {
      google: {
        kind: "calendar",
        from: intent.from,
        to: intent.to,
        label: intent.label,
        items,
        allDay: allDay.map((a) => ({ id: a.id, date: a.date, title: a.title, link: a.link })),
        planBlocks: planBlocks.slice(0, 20),
        sources: cal.sources,
        unavailable: notes,
        fetchedAt: new Date().toISOString(),
        source: "Your calendars · looked up directly, no AI",
        today,
      },
    },
  };
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const withNotes = (text: string, notes: string[]) => (notes.length ? `${text}\n(${notes.join(" ")})` : text);

type Sources = Awaited<ReturnType<typeof calendarSources>>;

/** Labels an event by where it came from: the connected Google account, a calendar link, or Nikki itself. */
function toItem(m: ReturnType<typeof eventsBetween>["timed"][number], cal: Sources) {
  let source: string;
  if (m.feedId?.startsWith("google:")) {
    const email = cal.accountEmails.get(m.accountId ?? "") ?? "";
    source = `Google Calendar${m.calendarName && m.calendarId?.toLowerCase() !== email.toLowerCase() ? ` · ${m.calendarName}` : ""}`;
  } else if (m.source === "calendar") source = `Calendar link${cal.feedNames.get(m.feedId ?? "") ? ` (${cal.feedNames.get(m.feedId ?? "")})` : ""}`;
  else source = "Added in Nikki";
  return { id: m.id, date: m.date, title: m.title, start: m.start, end: m.end, source, link: m.link, location: m.location };
}

/** Every calendar source, refreshed if stale, with plain notes about any that can't be read right now. */
async function calendarSources(db: DB, tz: string) {
  const google = listGoogleAccounts(db).filter((a) => a.services.includes("calendar") || a.status === "needs_reconnect");
  const feeds = getFeeds(db);
  const problems: string[] = [];
  const sources: { label: string; updatedAt: string | null; ok: boolean }[] = [];
  for (const a of google) {
    if (a.status === "needs_reconnect") {
      problems.push(`Google Calendar for ${a.email} needs you to sign in again, so its events may be out of date.`);
      continue;
    }
    if (a.status !== "connected") continue;
    const unavailable = a.syncStatus === "unavailable";
    const retryAfter = unavailable ? UNAVAILABLE_RETRY_MS : STALE_MS;
    if (!a.lastSyncAt || Date.now() - Date.parse(a.lastSyncAt) > retryAfter) await syncGoogleCalendar(db, a.id, tz);
    const fresh = listGoogleAccounts(db).find((x) => x.id === a.id)!;
    const ok = fresh.syncStatus === "ok";
    sources.push({ label: `Google Calendar (${fresh.email})`, updatedAt: ok ? fresh.lastSyncAt : null, ok });
    if (!ok) problems.push(fresh.syncStatus === "unavailable" ? `Google Calendar isn't available for ${fresh.email} yet${feeds.length ? "; your calendar link is still used" : ""}.` : `Couldn't refresh Google Calendar just now: ${fresh.lastError ?? "unknown problem"}.`);
  }
  for (const f of feeds) {
    sources.push({ label: `Calendar link (${f.name})`, updatedAt: f.lastSyncAt, ok: !f.lastError });
    if (f.lastError) problems.push(`Calendar link “${f.name}” couldn't update: ${f.lastError}`);
  }
  const accountEmails = new Map(listGoogleAccounts(db).map((a) => [a.id, a.email ?? ""]));
  return { google: google.length > 0, sources, problems, accountEmails, feedNames: new Map(feeds.map((f) => [f.id, f.name])) };
}

function accessAnswer(db: DB): ChatAnswer {
  const accounts = listGoogleAccounts(db).filter((a) => a.status !== "revoked");
  const spaces = new Map(listSpaces(db).map((s) => [s.id, s.name]));
  const lines = accounts.length
    ? accounts.map((a) => {
        const what = a.services.map((s) => (s === "gmail" ? "read and search Gmail" : "read Google Calendar")).join(" and ");
        const status = a.status === "connected" ? `I can ${what || "nothing yet"}` : a.status === "needs_reconnect" ? "needs you to sign in again" : "not connected";
        return `• ${a.email ?? a.label} (${spaces.get(a.spaceId) ?? a.spaceId}): ${status}.`;
      })
    : ["• No Google account is connected yet."];
  const text = [
    "Here's what I can access:",
    "• Everything you've told me in Nikki: tasks, plans, projects, goals, reminders and notes.",
    ...lines,
    "I can't send, reply, delete, archive, label or mark email as read, and I can't change your calendar. Agents can't use your Google accounts.",
  ].join("\n");
  return { text, meta: { google: { kind: "access", accounts: accounts.map((a) => ({ id: a.id, email: a.email, status: a.status, services: a.services, space: spaces.get(a.spaceId) ?? a.spaceId, lastSyncAt: a.lastSyncAt })), link: "/?view=context#accounts" } } };
}

export const isGoogleError = (e: unknown): e is GoogleError => e instanceof GoogleError;

/**
 * A new email (not a reply). Nikki never guesses the sending account: with more than one Gmail account and none
 * named, it asks which one first.
 */
export async function composeAnswer(db: DB, o: { to: string; about: string; account?: string; attach?: string; attachLink?: boolean }, tz: string): Promise<ChatAnswer> {
  const all = usableAccounts(db, "gmail");
  if (!all.length) return notConnected(db);
  const picked = o.account ? pickAccounts(all, o.account) : all.length === 1 ? all : null;
  if (o.account && !picked) return { text: `I don't have an account called “${o.account}”. Your accounts are ${accountList(all)}.`, meta: { google: { kind: "reply" } } };
  if (!picked || picked.length !== 1) {
    const names = all.map((a) => accountName(a));
    return {
      text: `Which account should this email come from: ${names.join(" or ")}?`,
      meta: { google: { kind: "reply" }, composeProposal: { to: o.to, about: o.about, ...(o.attach ? { attach: o.attach } : {}), ...(o.attachLink ? { attachLink: true } : {}) }, quickReplies: names.slice(0, 4) },
    };
  }
  const acc = picked[0];
  try {
    const today = localNow(tz).date;
    const pre = o.attach && o.attachLink ? await linkFor(db, o.attach) : null;
    let d = await composeEmail(db, { accountId: acc.id, fromEmail: acc.email, to: o.to, about: o.about, today, ...(pre ? { link: { title: pre.hit.title, url: pre.hit.link! } } : {}) });
    const attached = (pre ? linkWritten(db, d.id, pre, today) : o.attach ? await attachFound(db, d.id, o.attach, today, o.attachLink) : "") + missingAttachmentNote(db, d.id);
    if (attached) d = getDraft(db, d.id) ?? d;
    return {
      text: `Here's a draft${o.to ? ` to ${o.to}` : ""}, from ${accountName(acc)}.${attached} It's saved in Email → Drafts. ${sendHint(db, acc.id, "new")}${d.to ? "" : " Add the recipient's address in Drafts."}`,
      meta: {
        google: {
          kind: "email_draft",
          accountId: acc.id,
          accountIds: [acc.id],
          threadId: null,
          subject: d.subject,
          sender: "",
          link: null,
          draft: { to: d.to, subject: d.subject, body: d.body, from: acc.email, draftId: d.id, gmailAllowed: d.gmailAllowed, sendAllowed: d.sendAllowed, attachments: d.attachments },
          ...attachAskMeta(d.id, o.attach, o.attachLink),
          fetchedAt: new Date().toISOString(),
          source: `Written by Nikki's AI · from ${acc.email ?? accountName(acc)} · not sent`,
        },
      },
    };
  } catch (e) {
    if (e instanceof UserFacingError) return { text: e.message, meta: { google: { kind: "reply" } } };
    throw e;
  }
}
