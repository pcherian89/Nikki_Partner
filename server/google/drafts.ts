import { clockIso, newId, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { accountName, googleAccount, listGoogleAccounts } from "./accounts.js";

/**
 * Stage 2: Drafts. Every reply Nikki writes is kept here until you deal with it, so you never have to look through
 * old chats. One open draft per conversation: writing a new reply to the same email updates that draft instead of
 * adding another. Drafts are stored only in Nikki (nothing goes to Gmail) and Nikki never sends them.
 *
 * Retention: drafts are written from Google data, so they follow the same rule as other Google-derived data. They
 * are removed when you disconnect the account, and 30 days after you last touched them.
 */

export type DraftStatus = "draft" | "done";

export interface EmailDraftRecord {
  id: string;
  accountId: string;
  accountEmail: string | null;
  accountName: string;
  threadId: string | null;
  to: string;
  subject: string;
  body: string;
  status: DraftStatus;
  replyToSender: string | null;
  replyToSubject: string | null;
  gmailLink: string | null;
  storedIn: "nikki" | "gmail";
  createdAt: string;
  updatedAt: string;
}

type Row = {
  id: string;
  account_id: string;
  thread_id: string | null;
  to_addr: string;
  subject: string;
  body: string;
  status: string;
  reply_to_sender: string | null;
  reply_to_subject: string | null;
  gmail_link: string | null;
  gmail_draft_id: string | null;
  created_at: string;
  updated_at: string;
};

export const DRAFT_RETENTION_DAYS = 30;

function toRecord(db: DB, r: Row): EmailDraftRecord {
  const acc = googleAccount(db, r.account_id);
  return {
    id: r.id,
    accountId: r.account_id,
    accountEmail: acc?.email ?? null,
    accountName: acc ? accountName(acc) : "Disconnected account",
    threadId: r.thread_id,
    to: r.to_addr,
    subject: r.subject,
    body: r.body,
    status: r.status === "done" ? "done" : "draft",
    replyToSender: r.reply_to_sender,
    replyToSubject: r.reply_to_subject,
    gmailLink: r.gmail_link,
    storedIn: r.gmail_draft_id ? "gmail" : "nikki",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Keeps a reply Nikki just wrote. Updates the open draft for the same conversation rather than adding a second one. */
export function keepDraft(
  db: DB,
  d: { accountId: string; threadId: string; to: string; subject: string; body: string; replyToSender: string; replyToSubject: string; link: string | null },
): EmailDraftRecord {
  const now = clockIso();
  const open = db.prepare("SELECT id FROM email_drafts WHERE account_id = ? AND thread_id = ? AND status = 'draft' ORDER BY updated_at DESC LIMIT 1").get(d.accountId, d.threadId) as { id: string } | undefined;
  const id = open?.id ?? newId("drft");
  if (open) {
    db.prepare("UPDATE email_drafts SET to_addr = ?, subject = ?, body = ?, reply_to_sender = ?, reply_to_subject = ?, gmail_link = ?, updated_at = ? WHERE id = ?").run(
      d.to.slice(0, 320), d.subject.slice(0, 300), d.body.slice(0, 10_000), d.replyToSender.slice(0, 200), d.replyToSubject.slice(0, 300), d.link, now, id,
    );
  } else {
    db.prepare(
      "INSERT INTO email_drafts (id, account_id, thread_id, to_addr, subject, body, status, reply_to_sender, reply_to_subject, gmail_link, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)",
    ).run(id, d.accountId, d.threadId, d.to.slice(0, 320), d.subject.slice(0, 300), d.body.slice(0, 10_000), d.replyToSender.slice(0, 200), d.replyToSubject.slice(0, 300), d.link, now, now);
  }
  return getDraft(db, id)!;
}

export function getDraft(db: DB, id: string): EmailDraftRecord | null {
  const r = db.prepare("SELECT * FROM email_drafts WHERE id = ?").get(id) as Row | undefined;
  return r ? toRecord(db, r) : null;
}

/** Drafts for connected accounts, open ones first, newest first. */
export function listDrafts(db: DB): EmailDraftRecord[] {
  const ids = new Set(listGoogleAccounts(db).map((a) => a.id));
  const rows = db.prepare("SELECT * FROM email_drafts ORDER BY CASE status WHEN 'draft' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200").all() as Row[];
  return rows.filter((r) => ids.has(r.account_id)).map((r) => toRecord(db, r));
}

export function updateDraft(db: DB, id: string, patch: { subject?: string; body?: string; status?: DraftStatus }): EmailDraftRecord {
  const cur = getDraft(db, id);
  if (!cur) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  db.prepare("UPDATE email_drafts SET subject = ?, body = ?, status = ?, updated_at = ? WHERE id = ?").run(
    (patch.subject ?? cur.subject).slice(0, 300),
    (patch.body ?? cur.body).slice(0, 10_000),
    patch.status ?? cur.status,
    clockIso(),
    id,
  );
  return getDraft(db, id)!;
}

export function deleteDraft(db: DB, id: string) {
  if (!db.prepare("DELETE FROM email_drafts WHERE id = ?").run(id).changes) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
}

/** Removes one account's drafts (on disconnect), or drafts untouched for 30 days. */
export function purgeDrafts(db: DB, o: { accountId?: string; olderThanDays?: number }): number {
  if (o.accountId) return db.prepare("DELETE FROM email_drafts WHERE account_id = ?").run(o.accountId).changes;
  const cutoff = new Date(Date.now() - (o.olderThanDays ?? DRAFT_RETENTION_DAYS) * 86_400_000).toISOString();
  return db.prepare("DELETE FROM email_drafts WHERE updated_at < ?").run(cutoff).changes;
}
