import { clockIso, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { logActivity } from "../system/activity.js";
import { accessToken, accountName, googleAccount, markNeedsReconnect } from "./accounts.js";
import { draftHash, draftRow, getDraft, replaceDraftText, type DraftRow, type EmailDraftRecord } from "./drafts.js";
import { getConversation } from "./gmail.js";
import { arr, callDraftTool, GoogleError } from "./mcp.js";
import { loadAttachments } from "./attachments.js";

/**
 * Save to Gmail Drafts. Puts a Nikki draft into the Drafts folder of the Gmail account it belongs to, so you can send
 * it from Gmail yourself. Nikki never sends.
 *
 * - Only on an account where you allowed drafts (service "gmail_drafts", granted on Google's screen when you tapped
 *   "Allow drafts"). The sending account is always the draft's own account: never guessed, never switched.
 * - First save creates the draft (a reply joins its conversation). Later saves update the same Gmail draft.
 * - Before updating, Nikki reads the Gmail draft back. If it was changed in Gmail since Nikki saved it, nothing is
 *   overwritten: you choose to keep Gmail's version (copied into Nikki; Nikki's text becomes an earlier version) or
 *   to replace it. If it's gone from Gmail (sent or deleted there), Nikki says so and doesn't recreate it by itself.
 */

export type SaveOutcome = "created" | "updated" | "unchanged" | "copied_from_gmail";

/** "Asha Rao <a@x.com>, b@y.com" -> ["a@x.com", "b@y.com"] (Google wants plain addresses). */
export const plainAddresses = (s: string | null | undefined) =>
  (s ?? "")
    .split(/,\s*/)
    .map((p) => (p.match(/<([^<>]+)>/)?.[1] ?? p).trim())
    .filter(Boolean);

const safeDraftUrl = (u: unknown) => {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" && url.hostname === "mail.google.com" ? url.toString() : null;
  } catch {
    return null;
  }
};

const unwrap = (r: Record<string, any>) => (r && typeof r.draft === "object" && r.draft ? r.draft : r) as Record<string, any>;
const gone = (e: unknown) => e instanceof GoogleError && e.code === "server" && /not ?found|404|no draft|does not exist|invalid.*draft/i.test(e.message);

export function draftsAllowed(db: DB, accountId: string) {
  const acc = googleAccount(db, accountId);
  return !!acc && acc.status === "connected" && acc.services.includes("gmail_drafts");
}

export async function saveToGmail(db: DB, id: string, opts: { onConflict?: "replace" | "keep_gmail" } = {}): Promise<{ outcome: SaveOutcome; draft: EmailDraftRecord; note?: string }> {
  const d = draftRow(db, id);
  if (!d) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  const acc = googleAccount(db, d.account_id);
  if (!acc || acc.status === "revoked") throw new UserFacingError("This draft's Gmail account is disconnected, so it can't be saved there. Copy the text instead.", 409, "account_disconnected");
  if (acc.status !== "connected") throw new UserFacingError(`${accountName(acc)} needs you to sign in again (Accounts → Reconnect).`, 409, "needs_reconnect");
  if (!acc.services.includes("gmail_drafts")) {
    throw new UserFacingError(`Nikki isn't allowed to save drafts in ${accountName(acc)} yet. Allow it under Accounts → ${accountName(acc)} → "Allow saving drafts".`, 403, "drafts_not_allowed");
  }
  if (d.status === "done") throw new UserFacingError("This draft is marked as sent. Mark it as a draft again first.", 409, "draft_done");
  const to = plainAddresses(d.to_addr);
  if (!to.length) throw new UserFacingError("Add who it's to first.", 400, "no_recipient");
  if (!d.body.trim()) throw new UserFacingError("The draft is empty.", 400, "empty_draft");

  const tool = (name: "create_draft" | "update_draft" | "get_draft", args: Record<string, unknown>) =>
    callDraftTool({ db, accountId: acc.id, product: "gmail", tool: name, args, token: (force) => accessToken(db, acc.id, force) }).catch(async (e) => {
      if (e instanceof GoogleError && e.code === "auth") await markNeedsReconnect(db, acc.id, e.message);
      if (e instanceof GoogleError && e.code === "approval_needed" && e.approval) {
        throw new GoogleError(`Google wants your permission first. Answer it on ${accountName(acc)}'s card under Accounts, then tap Save to Gmail again.`, "approval_needed", 409, e.approval);
      }
      throw e;
    });
  const fields: Record<string, unknown> & { cc: string[]; bcc: string[] } = { to, cc: plainAddresses(d.cc), bcc: plainAddresses(d.bcc), subject: d.subject, body: d.body };
  // Drive files are read only when they're about to be written to Gmail (checked unchanged since you attached them).
  const withFiles = async () => {
    const files = await loadAttachments(db, d.attachments);
    if (files.length) fields.attachments = files;
  };
  const record = (outcome: SaveOutcome, note?: string) => ({ outcome, draft: getDraft(db, id)!, ...(note ? { note } : {}) });

  if (d.gmail_draft_id) {
    let current: Record<string, any>;
    try {
      current = unwrap(await tool("get_draft", { draftId: d.gmail_draft_id, messageFormat: "PLAIN_TEXT" }));
    } catch (e) {
      if (!gone(e)) throw e;
      db.prepare("UPDATE email_drafts SET gmail_draft_id = NULL, gmail_message_id = NULL, gmail_saved_hash = NULL, gmail_saved_at = NULL, gmail_draft_url = NULL, updated_at = ? WHERE id = ?").run(clockIso(), id);
      logActivity(db, "system", "email.gmail_draft_gone", acc.id, { draft: id });
      throw new UserFacingError("This draft is no longer in Gmail's Drafts: it was sent or deleted in Gmail. Nikki's copy is kept. Tap Save to Gmail again if you want a new Gmail draft.", 409, "gmail_draft_gone");
    }
    const editedInGmail = !!d.gmail_message_id && !!current.messageId && String(current.messageId) !== d.gmail_message_id;
    if (editedInGmail && opts.onConflict === "keep_gmail") {
      const subject = String(current.subject ?? d.subject).slice(0, 300);
      const body = String(current.plaintextBody ?? "").slice(0, 10_000) || d.body;
      replaceDraftText(db, id, { subject, body });
      const fresh = draftRow(db, id)!;
      db.prepare("UPDATE email_drafts SET gmail_message_id = ?, gmail_saved_hash = ?, gmail_saved_at = ? WHERE id = ?").run(String(current.messageId), draftHash(fresh), clockIso(), id);
      logActivity(db, "user", "email.gmail_draft_copied", acc.id, { draft: id });
      return record("copied_from_gmail", "Gmail's version is now in Nikki. Your previous text is kept under Earlier versions.");
    }
    if (editedInGmail && opts.onConflict !== "replace") {
      throw new UserFacingError("This draft was changed in Gmail after Nikki saved it. Saving now would replace those changes. Choose: keep Gmail's version, or replace it with Nikki's.", 409, "gmail_draft_edited");
    }
    if (!editedInGmail && d.gmail_saved_hash === draftHash(d)) return record("unchanged");
    await withFiles();
    const r = unwrap(await tool("update_draft", { draftId: d.gmail_draft_id, ...fields }));
    store(db, d, r);
    logActivity(db, "user", "email.draft_updated_in_gmail", acc.id, { draft: id, replaced: editedInGmail });
    // Gmail's update keeps a field you emptied (its merge rule), so say so rather than pretend it's gone.
    const stale = (["cc", "bcc"] as const).filter((k) => !fields[k].length && arr(current[`${k}Recipients`]).length);
    return record("updated", stale.length ? `Gmail keeps the old ${stale.map((k) => (k === "cc" ? "Cc" : "Bcc")).join(" and ")} when it's emptied. Remove it in Gmail before sending.` : undefined);
  }

  let replyToMessageId: string | undefined;
  if (d.kind !== "new" && d.thread_id) {
    const c = await getConversation(db, acc.id, d.thread_id);
    replyToMessageId = c.messages.at(-1)?.id || undefined;
    if (!replyToMessageId) throw new UserFacingError("Nikki couldn't find the email this replies to, so it didn't save it to Gmail.", 409, "no_reply_target");
  }
  await withFiles();
  const r = unwrap(await tool("create_draft", { ...fields, ...(replyToMessageId ? { replyToMessageId } : {}) }));
  if (!r.id) throw new UserFacingError("Gmail didn't confirm the draft was saved. Check Gmail's Drafts before trying again.", 502, "gmail_unconfirmed");
  store(db, d, r);
  logActivity(db, "user", "email.draft_saved_to_gmail", acc.id, { draft: id, reply: !!replyToMessageId });
  return record("created");
}

function store(db: DB, d: DraftRow, r: Record<string, any>) {
  db.prepare("UPDATE email_drafts SET gmail_draft_id = ?, gmail_message_id = ?, gmail_saved_hash = ?, gmail_saved_at = ?, gmail_draft_url = COALESCE(?, gmail_draft_url) WHERE id = ?").run(
    String(r.id ?? d.gmail_draft_id),
    r.messageId ? String(r.messageId) : null,
    draftHash(d),
    clockIso(),
    safeDraftUrl(r.viewUrl),
    d.id,
  );
}

/** You turned drafts off for an account: Nikki stops using the permission at once. */
export function stopGmailDrafts(db: DB, accountId: string) {
  const acc = googleAccount(db, accountId);
  if (!acc) throw new UserFacingError("That account doesn't exist.", 404, "not_found");
  const services = acc.services.filter((s) => s !== "gmail_drafts" && s !== "gmail_send"); // sending needs the drafts permission
  db.prepare("UPDATE connected_accounts SET services = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(services), clockIso(), accountId);
  logActivity(db, "user", "account.drafts_permission_stopped", accountId, {}, acc.spaceId);
}
