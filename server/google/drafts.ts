import { createHash } from "node:crypto";
import { clockIso, newId, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { accountName, googleAccount } from "./accounts.js";

/**
 * Drafts: every email Nikki writes for you is kept here until you deal with it.
 *
 * - A reply to an email you already have a draft for updates that draft, and the previous text is kept as an earlier
 *   version (so asking for a revision never makes duplicates, and nothing is silently lost). "Write another version"
 *   makes a separate draft instead. New emails (not replies) never collide with each other.
 * - Drafts are stored only in Nikki unless you save one to Gmail (gmailDrafts.ts, only on an account where you allowed
 *   it). Nikki never sends them. A draft saved to Gmail keeps its Nikki copy; "Update in Gmail" saves your changes there.
 *
 * Retention (owner decision, 30 Nov 2026): drafts are your own writing, so they stay until you delete them. Google's
 * policy sets no fixed time limit. Disconnecting an account keeps its drafts, marked "account disconnected", so you
 * can copy or delete them; the account's cached email and events are still removed as before.
 */

export type DraftStatus = "draft" | "done";
export const MAX_VERSIONS = 10;

export interface DraftVersion {
  subject: string;
  body: string;
  at: string;
}

/** A Google Drive file attached to a draft. Only the reference is kept; the file is read fresh when it's used. */
export interface DraftAttachment {
  /** The Drive account it comes from (may differ from the sending account). */
  accountId: string;
  account: string;
  fileId: string;
  title: string;
  /** The name it gets in the email ("Budget.xlsx"). */
  filename: string;
  /** Drive's type, and the type it is sent as (Google files are converted: Docs and Slides to PDF, Sheets to Excel). */
  mimeType: string;
  sendMime: string;
  kind: string;
  /** When the file last changed as you attached it: if it changes later, Nikki asks you again before sending. */
  modifiedTime: string | null;
  link: string | null;
}
export const MAX_ATTACHMENTS = 3;

export function attachmentsOf(raw: string | null | undefined): DraftAttachment[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((a) => a && typeof a.fileId === "string" && typeof a.accountId === "string").slice(0, MAX_ATTACHMENTS) : [];
  } catch {
    return [];
  }
}

export interface EmailDraftRecord {
  id: string;
  kind: "reply" | "new";
  accountId: string;
  accountEmail: string | null;
  accountName: string;
  accountConnected: boolean;
  threadId: string | null;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  status: DraftStatus;
  replyToSender: string | null;
  replyToSubject: string | null;
  gmailLink: string | null;
  storedIn: "nikki" | "gmail";
  /** Gmail's own address for the saved draft. */
  gmailDraftUrl: string | null;
  gmailSavedAt: string | null;
  /** Changed in Nikki since it was last saved to Gmail. */
  gmailOutOfDate: boolean;
  /** You allowed Nikki to save drafts in this account's Gmail. */
  gmailAllowed: boolean;
  /** You turned on "Allow sending" for this account (Release 3): Send asks you to confirm each email. */
  sendAllowed: boolean;
  versions: DraftVersion[];
  attachments: DraftAttachment[];
  createdAt: string;
  updatedAt: string;
}

type Row = {
  id: string;
  kind: string | null;
  account_id: string;
  thread_id: string | null;
  to_addr: string;
  cc: string | null;
  bcc: string | null;
  subject: string;
  body: string;
  status: string;
  reply_to_sender: string | null;
  reply_to_subject: string | null;
  gmail_link: string | null;
  gmail_draft_id: string | null;
  gmail_message_id: string | null;
  gmail_saved_hash: string | null;
  gmail_saved_at: string | null;
  gmail_draft_url: string | null;
  versions: string | null;
  from_email: string | null;
  attachments?: string | null;
  created_at: string;
  updated_at: string;
};

/** A fingerprint of what would be saved to Gmail (recipients, subject, text). */
export function draftHash(r: { to_addr: string; cc: string | null; bcc: string | null; subject: string; body: string; attachments?: string | null }): string {
  // Attachments count only when there are some, so drafts without any keep the fingerprint they always had.
  const files = attachmentsOf(r.attachments).map((a) => [a.accountId, a.fileId, a.modifiedTime ?? "", a.sendMime]);
  return createHash("sha256").update(JSON.stringify([r.to_addr, r.cc ?? "", r.bcc ?? "", r.subject, r.body, ...(files.length ? [files] : [])])).digest("hex").slice(0, 32);
}

/** Replaces a draft's attachments (Nikki checks them in attachments.ts first). */
export function setAttachments(db: DB, id: string, list: DraftAttachment[]): EmailDraftRecord {
  const cur = row(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  if (cur.status === "done") throw new UserFacingError("This draft is marked as sent.", 409, "draft_done");
  db.prepare("UPDATE email_drafts SET attachments = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(list.slice(0, MAX_ATTACHMENTS)), clockIso(), id);
  return getDraft(db, id)!;
}

function versionsOf(raw: string | null): DraftVersion[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x) => x && typeof x.body === "string").slice(0, MAX_VERSIONS) : [];
  } catch {
    return [];
  }
}

function toRecord(db: DB, r: Row): EmailDraftRecord {
  const acc = googleAccount(db, r.account_id);
  const connected = !!acc && acc.status !== "revoked";
  return {
    id: r.id,
    kind: r.kind === "new" ? "new" : "reply",
    accountId: r.account_id,
    accountEmail: acc?.email ?? r.from_email ?? null,
    accountName: acc ? accountName(acc) : r.from_email ?? "Disconnected account",
    accountConnected: connected,
    threadId: r.thread_id,
    to: r.to_addr,
    cc: r.cc ?? "",
    bcc: r.bcc ?? "",
    subject: r.subject,
    body: r.body,
    status: r.status === "done" ? "done" : "draft",
    replyToSender: r.reply_to_sender,
    replyToSubject: r.reply_to_subject,
    gmailLink: r.gmail_link,
    storedIn: r.gmail_draft_id ? "gmail" : "nikki",
    gmailDraftUrl: r.gmail_draft_id ? r.gmail_draft_url : null,
    gmailSavedAt: r.gmail_draft_id ? r.gmail_saved_at : null,
    gmailOutOfDate: !!r.gmail_draft_id && r.gmail_saved_hash !== draftHash(r),
    gmailAllowed: connected && !!acc?.services.includes("gmail_drafts"),
    sendAllowed: !!acc && acc.status === "connected" && acc.services.includes("gmail_drafts") && acc.services.includes("gmail_send"),
    versions: versionsOf(r.versions),
    attachments: attachmentsOf(r.attachments),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Puts the current text on the list of earlier versions (newest first, at most 10), unless it's unchanged. */
function withPrevious(cur: Row, next: { subject: string; body: string }): string {
  const list = versionsOf(cur.versions);
  if (cur.body.trim() && (cur.body !== next.body || cur.subject !== next.subject)) list.unshift({ subject: cur.subject, body: cur.body, at: cur.updated_at });
  return JSON.stringify(list.slice(0, MAX_VERSIONS));
}

export const draftRow = (db: DB, id: string) => row(db, id);
export type DraftRow = Row;
const row = (db: DB, id: string) => db.prepare("SELECT * FROM email_drafts WHERE id = ?").get(id) as Row | undefined;
const fromEmail = (db: DB, accountId: string) => googleAccount(db, accountId)?.email ?? null;

/**
 * Keeps a reply Nikki just wrote. Updates the open draft for the same conversation (keeping the old text as an
 * earlier version) rather than adding a second one, unless you asked for another version.
 */
export function keepDraft(
  db: DB,
  d: { accountId: string; threadId: string; to: string; subject: string; body: string; replyToSender: string; replyToSubject: string; link: string | null; alternative?: boolean },
): EmailDraftRecord {
  const now = clockIso();
  const open = d.alternative
    ? undefined
    : (db.prepare("SELECT * FROM email_drafts WHERE account_id = ? AND thread_id = ? AND status = 'draft' ORDER BY updated_at DESC LIMIT 1").get(d.accountId, d.threadId) as Row | undefined);
  const id = open?.id ?? newId("drft");
  if (open) {
    db.prepare("UPDATE email_drafts SET to_addr = ?, subject = ?, body = ?, reply_to_sender = ?, reply_to_subject = ?, gmail_link = ?, versions = ?, updated_at = ? WHERE id = ?").run(
      d.to.slice(0, 320), d.subject.slice(0, 300), d.body.slice(0, 10_000), d.replyToSender.slice(0, 200), d.replyToSubject.slice(0, 300), d.link, withPrevious(open, d), now, id,
    );
  } else {
    db.prepare(
      "INSERT INTO email_drafts (id, kind, account_id, thread_id, to_addr, subject, body, status, reply_to_sender, reply_to_subject, gmail_link, from_email, created_at, updated_at) VALUES (?, 'reply', ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)",
    ).run(id, d.accountId, d.threadId, d.to.slice(0, 320), d.subject.slice(0, 300), d.body.slice(0, 10_000), d.replyToSender.slice(0, 200), d.replyToSubject.slice(0, 300), d.link, fromEmail(db, d.accountId), now, now);
  }
  return getDraft(db, id)!;
}

/** Keeps a new email (not a reply). Each one is its own draft. */
export function keepNewDraft(db: DB, d: { accountId: string; to: string; cc?: string; subject: string; body: string }): EmailDraftRecord {
  const now = clockIso();
  const id = newId("drft");
  db.prepare(
    "INSERT INTO email_drafts (id, kind, account_id, thread_id, to_addr, cc, subject, body, status, from_email, created_at, updated_at) VALUES (?, 'new', ?, NULL, ?, ?, ?, ?, 'draft', ?, ?, ?)",
  ).run(id, d.accountId, cleanAddresses(d.to), cleanAddresses(d.cc ?? ""), d.subject.slice(0, 300), d.body.slice(0, 10_000), fromEmail(db, d.accountId), now, now);
  return getDraft(db, id)!;
}

export function getDraft(db: DB, id: string): EmailDraftRecord | null {
  const r = row(db, id);
  return r ? toRecord(db, r) : null;
}

/** All drafts, open ones first, newest first. Drafts from a disconnected account are kept and marked. */
export function listDrafts(db: DB): EmailDraftRecord[] {
  const rows = db.prepare("SELECT * FROM email_drafts ORDER BY CASE status WHEN 'draft' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200").all() as Row[];
  return rows.map((r) => toRecord(db, r));
}

/** "a@x.com, b@y.com": trimmed, at most 20 addresses, no line breaks (so nothing can be smuggled into headers). */
export function cleanAddresses(raw: string): string {
  if (/[\r\n]/.test(raw)) throw new UserFacingError("Addresses can't contain line breaks.", 400, "bad_address");
  const parts = raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 20) throw new UserFacingError("That's more than 20 addresses.", 400, "bad_address");
  // "a@x.com" or "Asha Rao <a@x.com>".
  const ok = /^(?:[^<>@\r\n]{0,80}<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;
  for (const p of parts) if (p.length > 200 || !ok.test(p)) throw new UserFacingError(`“${p.slice(0, 60)}” isn't an email address.`, 400, "bad_address");
  return parts.join(", ");
}

/** Your edits. Changing the text keeps the previous text as an earlier version only when Nikki rewrote it (see rewrite). */
export function updateDraft(db: DB, id: string, patch: { subject?: string; body?: string; to?: string; cc?: string; bcc?: string; status?: DraftStatus }): EmailDraftRecord {
  const cur = row(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  db.prepare("UPDATE email_drafts SET subject = ?, body = ?, to_addr = ?, cc = ?, bcc = ?, status = ?, updated_at = ? WHERE id = ?").run(
    (patch.subject ?? cur.subject).slice(0, 300),
    (patch.body ?? cur.body).slice(0, 10_000),
    patch.to !== undefined ? cleanAddresses(patch.to) : cur.to_addr,
    patch.cc !== undefined ? cleanAddresses(patch.cc) : (cur.cc ?? ""),
    patch.bcc !== undefined ? cleanAddresses(patch.bcc) : (cur.bcc ?? ""),
    patch.status ?? cur.status,
    clockIso(),
    id,
  );
  return getDraft(db, id)!;
}

/** Replaces the text with a rewrite (Nikki's), keeping the current text as an earlier version. */
export function replaceDraftText(db: DB, id: string, next: { subject: string; body: string }): EmailDraftRecord {
  const cur = row(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  db.prepare("UPDATE email_drafts SET subject = ?, body = ?, versions = ?, updated_at = ? WHERE id = ?").run(next.subject.slice(0, 300), next.body.slice(0, 10_000), withPrevious(cur, next), clockIso(), id);
  return getDraft(db, id)!;
}

/** Brings back an earlier version (the current text becomes an earlier version in turn). */
export function restoreVersion(db: DB, id: string, index: number): EmailDraftRecord {
  const cur = row(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  const v = versionsOf(cur.versions).at(index);
  if (!v || index < 0) throw new UserFacingError("That version no longer exists.", 404, "not_found");
  return replaceDraftText(db, id, { subject: v.subject, body: v.body });
}

export function deleteDraft(db: DB, id: string) {
  if (!db.prepare("DELETE FROM email_drafts WHERE id = ?").run(id).changes) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
}

/**
 * "Use my other account" for a new email: the draft now comes from that account. If a copy was already saved in the
 * old account's Gmail Drafts, that copy is left alone (Nikki never deletes it) and the draft starts fresh in the new one.
 */
export function moveDraftAccount(db: DB, id: string, accountId: string): { keptGmailCopy: boolean } {
  const cur = row(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  if ((cur.kind ?? "reply") !== "new") throw new UserFacingError("A reply has to come from the account the email was sent to.", 409, "reply_account");
  db.prepare("UPDATE email_drafts SET account_id = ?, from_email = ?, gmail_draft_id = NULL, gmail_message_id = NULL, gmail_saved_hash = NULL, gmail_saved_at = NULL, gmail_draft_url = NULL, updated_at = ? WHERE id = ?").run(accountId, fromEmail(db, accountId), clockIso(), id);
  return { keptGmailCopy: !!cur.gmail_draft_id };
}
