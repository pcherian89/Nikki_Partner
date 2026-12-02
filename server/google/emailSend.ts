import { placeholdersIn, placeholderWarning } from "../../shared/types.js";
import { z } from "zod";
import { clockIso, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { AwaitingProvider, DefiniteFailure, proposeAction, registerActionHandler, type Action } from "../system/actions.js";
import { logActivity } from "../system/activity.js";
import { accessToken, accountName, googleAccount, markNeedsReconnect, type GoogleAccount, type Service } from "./accounts.js";
import { attachmentsOf, draftHash, draftRow, MAX_ATTACHMENTS, type DraftRow } from "./drafts.js";
import { attachmentLine, loadAttachments } from "./attachments.js";
import { getConversation } from "./gmail.js";
import { plainAddresses, saveToGmail } from "./gmailDrafts.js";
import { arr, callReadTool, callWriteTool, GoogleError } from "./mcp.js";

/**
 * Release 3: sending an email you approved. Nothing is ever sent on its own.
 *
 * - Only from an account where you turned on "Allow sending" (service "gmail_send", on top of the drafts permission:
 *   Google's "compose" access already covers sending, so no new Google permission is asked for; Nikki enforces it).
 * - Only a draft you can see, from its own account (never guessed or switched), to exactly the recipients, subject and
 *   text on the confirmation. The approval is tied to that exact content: change one letter and it must be approved
 *   again. Sending also asks for your password (once every 15 minutes), like every step that reaches other people.
 * - Attachments only from your Drive (Release 4, attachments.ts): read fresh at sending and refused if a file changed
 *   after you approved. No forwarding (Google's forward needs wider access). Never more than 20 recipients.
 * - Never "sent" unless Google confirms it: Nikki reads Sent mail back. If the answer was lost (a restart, no network),
 *   Nikki looks in Sent before ever trying again, so an email is never sent twice.
 */

export const MAX_RECIPIENTS = 20;
const email = z.string().max(200).regex(/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/);
const SendSchema = z
  .object({
    accountId: z.string().min(1).max(80),
    draftId: z.string().min(1).max(80),
    /** The draft's fingerprint when you approved it: if the draft changes afterwards, nothing is sent. */
    draftHash: z.string().length(32),
    from: z.string().max(200),
    to: z.array(email).min(1).max(MAX_RECIPIENTS),
    cc: z.array(email).max(MAX_RECIPIENTS),
    bcc: z.array(email).max(MAX_RECIPIENTS),
    subject: z.string().max(300),
    body: z.string().min(1).max(10_000),
    /** A reply goes into its conversation. */
    replyThreadId: z.string().max(80).nullable(),
    /** Drive files attached, as they were when you approved (Release 4). */
    attachments: z.array(z.object({ fileId: z.string().max(200), filename: z.string().max(200), modifiedTime: z.string().max(40).nullable() }).strict()).max(MAX_ATTACHMENTS).optional(),
  })
  .strict();
export type EmailSend = z.infer<typeof SendSchema>;

export const sendAllowed = (acc: GoogleAccount | null | undefined) => !!acc && acc.status === "connected" && acc.services.includes("gmail_drafts") && acc.services.includes("gmail_send");

/** Turns sending on or off for one account (on needs the drafts permission first; Nikki checks your password first). */
export function setSending(db: DB, accountId: string, on: boolean) {
  const acc = googleAccount(db, accountId);
  if (!acc) throw new UserFacingError("That account doesn't exist.", 404, "not_found");
  if (on && !acc.services.includes("gmail_drafts")) throw new UserFacingError(`Allow saving drafts in ${accountName(acc)} first: Google's permission for drafts is the one that also covers sending.`, 409, "drafts_first");
  const services: Service[] = acc.services.filter((s) => s !== "gmail_send");
  if (on) services.push("gmail_send");
  db.prepare("UPDATE connected_accounts SET services = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(services), clockIso(), accountId);
  logActivity(db, "user", on ? "account.sending_allowed" : "account.sending_stopped", accountId, {}, acc.spaceId);
}

/** What will be sent, checked, as one action waiting for your tap. */
export function proposeSend(db: DB, draftId: string): { action: Action; summary: EmailSend; accountLabel: string } {
  const d = draftRow(db, draftId);
  if (!d) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  const acc = googleAccount(db, d.account_id);
  if (!acc || acc.status === "revoked") throw new UserFacingError("This draft's Gmail account is disconnected, so it can't be sent from Nikki. Copy the text instead.", 409, "account_disconnected");
  if (acc.status !== "connected") throw new UserFacingError(`${accountName(acc)} needs you to sign in again (Accounts → Reconnect).`, 409, "needs_reconnect");
  if (!sendAllowed(acc)) throw new UserFacingError(`Sending isn't turned on for ${accountName(acc)}. You can save it to Gmail Drafts and send it there, or turn on “Allow sending” under Accounts → ${accountName(acc)}.`, 403, "sending_not_allowed");
  if (d.status === "done") throw new UserFacingError("This draft is already marked as sent.", 409, "draft_done");
  const to = plainAddresses(d.to_addr);
  const cc = plainAddresses(d.cc);
  const bcc = plainAddresses(d.bcc);
  if (!to.length) throw new UserFacingError("Add who it's to first.", 400, "no_recipient");
  if (!d.body.trim()) throw new UserFacingError("The draft is empty.", 400, "empty_draft");
  const gaps = placeholdersIn(`${d.subject ?? ""}\n${d.body}`);
  if (gaps.length) throw new UserFacingError(placeholderWarning(gaps), 409, "draft_incomplete");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new UserFacingError(`Nikki sends to at most ${MAX_RECIPIENTS} people at once.`, 400, "too_many");
  const bad = [...to, ...cc, ...bcc].find((x) => !email.safeParse(x).success);
  if (bad) throw new UserFacingError(`“${bad}” isn't a complete email address.`, 400, "bad_address");
  const p: EmailSend = { accountId: acc.id, draftId: d.id, draftHash: draftHash(d), from: acc.email ?? accountName(acc), to, cc, bcc, subject: d.subject, body: d.body, replyThreadId: d.kind !== "new" && d.thread_id ? d.thread_id : null };
  const files = attachmentsOf(d.attachments);
  if (files.length) p.attachments = files.map((a) => ({ fileId: a.fileId, filename: a.filename, modifiedTime: a.modifiedTime }));
  SendSchema.parse(p);
  const action = proposeAction(db, {
    kind: "google.email_send",
    title: `Send “${d.subject || "(no subject)"}” to ${to.join(", ")} from ${p.from}`,
    spaceId: acc.spaceId,
    params: p as unknown as Record<string, unknown>,
    // One action per exact draft content: tapping Send twice shows the same one, never two sends.
    idempotencyKey: `send:${d.id}:${p.draftHash}`,
  });
  return { action, summary: p, accountLabel: accountName(acc) };
}

/** Everything you see before tapping "Send now": the exact email, and the message it answers (read live from Gmail). */
export interface SendPreview {
  from: string;
  accountLabel: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  reply: boolean;
  /** Drive files attached: name, where from, how it's sent and when it last changed. */
  attachments: string[];
  /** The latest message in the conversation from someone else (null for a new email, or if Gmail couldn't be read). */
  replyingTo: { sender: string; senderEmail: string | null; date: string | null; subject: string; body: string; attachments: string[]; earlier: number } | null;
  /** True when this is a reply but the conversation couldn't be read just now. */
  conversationUnavailable: boolean;
}

export async function sendPreview(db: DB, p: EmailSend): Promise<SendPreview> {
  const acc = googleAccount(db, p.accountId);
  let replyingTo: SendPreview["replyingTo"] = null;
  let unavailable = false;
  if (p.replyThreadId) {
    const c = await getConversation(db, p.accountId, p.replyThreadId).catch(() => null);
    const msgs = c?.messages ?? [];
    const me = (acc?.email ?? p.from).toLowerCase();
    const theirs = [...msgs].reverse().find((m) => (m.senderEmail ?? "").toLowerCase() !== me) ?? msgs[msgs.length - 1];
    if (theirs) replyingTo = { sender: theirs.sender || theirs.senderEmail || "", senderEmail: theirs.senderEmail, date: theirs.date, subject: theirs.subject, body: theirs.body.slice(0, 8000), attachments: theirs.attachments.map((a) => a.filename), earlier: Math.max(0, msgs.length - 1) };
    else unavailable = true;
  }
  return { from: p.from, accountLabel: acc ? accountName(acc) : p.from, to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject, body: p.body, reply: !!p.replyThreadId, attachments: attachmentsOf(draftRow(db, p.draftId)?.attachments).map(attachmentLine), replyingTo, conversationUnavailable: unavailable };
}

const callRead = (db: DB, acc: GoogleAccount, tool: string, args: Record<string, unknown>) =>
  callReadTool({ db, accountId: acc.id, product: "gmail", tool, args, token: (force) => accessToken(db, acc.id, force) });

/** Looks in Sent mail for this email (sent at or after `since`). */
async function findSent(db: DB, acc: GoogleAccount, p: EmailSend, since: string): Promise<{ id: string; threadId: string } | null> {
  const subj = p.subject.replace(/"/g, "").slice(0, 120);
  const r = await callRead(db, acc, "search_threads", { query: `in:sent to:${p.to[0]}${subj ? ` subject:"${subj}"` : ""}`, pageSize: 5 });
  const after = Date.parse(since) - 2 * 60_000;
  for (const t of arr<Record<string, any>>(r.threads)) {
    for (const m of arr<Record<string, any>>(t.messages)) {
      const labels = arr<string>(m.labelIds);
      const when = Date.parse(String(m.date ?? m.internalDate ?? ""));
      const toList = arr<string>(m.toRecipients).join(" ").toLowerCase();
      if (labels.includes("SENT") && (Number.isNaN(when) || when >= after) && toList.includes(p.to[0].toLowerCase())) return { id: String(m.id ?? ""), threadId: String(t.id ?? m.threadId ?? "") };
    }
  }
  return null;
}

async function finish(db: DB, acc: GoogleAccount, p: EmailSend, since: string, providerResult: Record<string, any> | null) {
  const found = await findSent(db, acc, p, since).catch(() => null);
  const confirmedByGoogle = !!(providerResult && (providerResult.id || providerResult.messageId || providerResult.threadId));
  // Nikki's copy is marked as sent (kept, so you can see what went).
  db.prepare("UPDATE email_drafts SET status = 'done', updated_at = ? WHERE id = ?").run(clockIso(), p.draftId);
  logActivity(db, "user", "email.sent", acc.id, { draft: p.draftId, verified: !!found, reply: !!p.replyThreadId }, acc.spaceId);
  return {
    messageId: found?.id ?? (providerResult?.id ? String(providerResult.id) : null),
    threadId: found?.threadId ?? (providerResult?.threadId ? String(providerResult.threadId) : null),
    verified: !!found,
    ...(found ? {} : { note: confirmedByGoogle ? "Google said it was sent, but it isn't showing in Sent mail yet." : "Please check Sent mail in Gmail." }),
  };
}

async function execute(db: DB, p: EmailSend, ctx: { actionId: string }) {
  const acc = googleAccount(db, p.accountId);
  if (!acc || acc.status !== "connected") throw new DefiniteFailure("This email's account isn't connected now, so nothing was sent.");
  if (!sendAllowed(acc)) throw new DefiniteFailure(`Sending is turned off for ${accountName(acc)}, so nothing was sent.`);
  const d: DraftRow | undefined = draftRow(db, p.draftId);
  if (!d) throw new DefiniteFailure("The draft was deleted, so nothing was sent.");
  if (d.status === "done") throw new DefiniteFailure("This draft is already marked as sent, so it wasn't sent again.");
  if (draftHash(d) !== p.draftHash || d.account_id !== p.accountId) throw new DefiniteFailure("The draft changed after you approved it, so nothing was sent. Check it and tap Send again.");
  if (placeholdersIn(`${d.subject ?? ""}\n${d.body}`).length) throw new DefiniteFailure(`${placeholderWarning(placeholdersIn(`${d.subject ?? ""}\n${d.body}`))} Nothing was sent.`);
  const since = (db.prepare("SELECT created_at FROM actions WHERE id = ?").get(ctx.actionId) as { created_at: string } | undefined)?.created_at ?? clockIso();
  // Never twice: if this email is already in Sent (an earlier try that did go through), it isn't sent again.
  const already = await findSent(db, acc, p, since).catch(() => null);
  if (already) return { ...(await finish(db, acc, p, since, null)), already: true };

  let args: Record<string, unknown>;
  if (d.gmail_draft_id) {
    // It's also in Gmail Drafts: bring that draft up to date (never over changes made in Gmail), then send that one,
    // so no copy is left behind in Drafts to be sent twice.
    try {
      await saveToGmail(db, d.id);
    } catch (e) {
      throw new DefiniteFailure(`${e instanceof Error ? e.message : "Gmail's draft couldn't be checked"} Nothing was sent.`);
    }
    const fresh = draftRow(db, d.id);
    if (!fresh?.gmail_draft_id) throw new DefiniteFailure("The Gmail copy of this draft is gone, so nothing was sent. Tap Send again to send Nikki's copy.");
    args = { draftId: fresh.gmail_draft_id };
  } else {
    args = { to: p.to, subject: p.subject, body: p.body };
    try {
      const files = await loadAttachments(db, d.attachments);
      if (files.length) args.attachments = files;
    } catch (e) {
      throw new DefiniteFailure(`${e instanceof Error ? e.message : "The attachment couldn't be read."} Nothing was sent.`);
    }
    if (p.cc.length) args.cc = p.cc;
    if (p.bcc.length) args.bcc = p.bcc;
    if (p.replyThreadId) {
      // The reply joins its conversation; check it's still there first.
      const c = await getConversation(db, acc.id, p.replyThreadId).catch(() => null);
      if (!c?.messages.length) throw new DefiniteFailure("Nikki couldn't find the conversation this replies to, so nothing was sent.");
      args.replyThreadId = p.replyThreadId;
    }
  }
  let r: Record<string, any>;
  try {
    r = await callWriteTool({ db, accountId: acc.id, product: "gmail", tool: "send_message", args, token: (force) => accessToken(db, acc.id, force) });
  } catch (e) {
    if (e instanceof GoogleError && e.code === "approval_needed" && e.approval) throw new AwaitingProvider(e.message, e.approval as unknown as Record<string, unknown>);
    if (e instanceof GoogleError && e.code === "auth") {
      await markNeedsReconnect(db, acc.id, e.message);
      throw new DefiniteFailure(`${accountName(acc)} needs you to sign in again, so nothing was sent.`);
    }
    if (e instanceof GoogleError && ["forbidden", "server", "not_allowed", "quota", "limit"].includes(e.code)) throw new DefiniteFailure(e.message);
    throw e; // no answer: stays "not sure" and is checked in Sent mail, never resent blindly
  }
  return finish(db, acc, p, since, r);
}

registerActionHandler<EmailSend>({
  kind: "google.email_send",
  label: "Send an email",
  noun: "Email",
  approveLabel: "Send now",
  consequence: "Sends this exact email from the account shown. It can't be unsent. Nikki checks Sent mail afterwards.",
  level: "consequential",
  external: true,
  schema: SendSchema as unknown as z.ZodType<EmailSend>,
  execute: (db, p, ctx) => execute(db, p, ctx),
  afterProviderApproval: async (db, p, result) => {
    const acc = googleAccount(db, p.accountId);
    if (!acc) throw new DefiniteFailure("The account is gone.");
    return finish(db, acc, p, clockIso(), result as Record<string, any> | null);
  },
  reconcile: async (db, a) => {
    const p = a.params as unknown as EmailSend;
    const acc = googleAccount(db, p.accountId);
    if (!acc || acc.status !== "connected") return "unknown";
    const found = await findSent(db, acc, p, a.createdAt).catch(() => undefined);
    if (found === undefined) return "unknown";
    if (found) {
      db.prepare("UPDATE email_drafts SET status = 'done', updated_at = ? WHERE id = ?").run(clockIso(), p.draftId);
      return "succeeded";
    }
    return "unknown"; // not in Sent yet: Inbox asks you rather than guessing
  },
});

/** "Did you send the email to Asha?": from the send record, never from a guess. */
export function emailSendStatus(db: DB, subject: string): string | null {
  const words = subject.toLowerCase().split(/\W+/).filter((w) => w.length > 2 && !["the", "did", "you", "send", "sent", "email", "mail", "reply", "that", "this", "has", "have", "gone"].includes(w));
  const rows = db.prepare("SELECT title, status, error, result FROM actions WHERE kind = 'google.email_send' ORDER BY created_at DESC LIMIT 20").all() as { title: string; status: string; error: string | null; result: string | null }[];
  const pick = rows.find((r) => !words.length || words.some((w) => r.title.toLowerCase().includes(w)));
  if (!pick) return null;
  const res = pick.result ? (JSON.parse(pick.result) as Record<string, unknown>) : {};
  const what = pick.title.replace(/^Send /, "");
  switch (pick.status) {
    case "succeeded":
      return res.verified ? `Yes. Sent ${what}, and I can see it in Sent mail.` : `Google said it was sent (${what}), but I can't see it in Sent mail yet. ${res.note ?? ""}`.trim();
    case "pending":
      return `Not yet. It's waiting for you to tap “Send now”: ${what}.`;
    case "waiting":
      return `Not yet. Google asked you a question first; answer it and it's sent: ${what}.`;
    case "failed":
      return `No, it wasn't sent: ${pick.error ?? "Google refused"}.`;
    case "uncertain":
      return `I'm not sure. The answer from Google was lost; check Sent mail in Gmail and tell me in Inbox: ${what}.`;
    case "rejected":
    case "cancelled":
    case "expired":
      return `No. It wasn't sent: ${what}.`;
    default:
      return `It's being sent now: ${what}.`;
  }
}


/** What to say under a new draft: how it can be sent, for this account. */
export function sendHint(db: DB, accountId: string, kind: "reply" | "new"): string {
  return sendAllowed(googleAccount(db, accountId))
    ? "When you're happy with it, tap “Send…” on the draft or say “send it”: I'll show you exactly what goes and send only after you tap “Send now”."
    : kind === "reply"
      ? "Nikki doesn't send from this account: copy it, open the conversation in Gmail, paste and send it yourself."
      : "Nikki doesn't send from this account: copy it into Gmail and send it yourself.";
}
