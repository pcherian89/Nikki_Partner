import { recentMessages, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { localNow } from "../time.js";
import { accountName, googleAccount, usableAccounts } from "./accounts.js";
import { attachToDraft, removeAttachment, sendFormat } from "./attachments.js";
import { cleanAddresses, getDraft, moveDraftAccount, updateDraft, type EmailDraftRecord } from "./drafts.js";
import { chooseVersion, driveAccounts, failureText, searchDocuments, sourceLine, type DocHit } from "./drive.js";
import { draftsAllowed, saveToGmail } from "./gmailDrafts.js";
import { GoogleError, type ApprovalRequest } from "./mcp.js";
import { reviseDraft, type DraftFile } from "./understand.js";

/**
 * One drafting workflow for files in emails, used by new emails, replies and changes asked for in chat.
 *
 * - A file is found in Drive BEFORE the email is written, so the email is written around it in one AI step: a link
 *   (the live file, for people who already have access) where it belongs, or a copy attached and mentioned as such.
 * - Ordinary code then checks the result: the copy really is attached, the real link really is in the text (never an
 *   invented one), and nothing is described as attached that isn't.
 * - Nothing is sent and Drive sharing is never changed.
 */

export type FileMode = "link" | "file" | "both";
export interface Found {
  hit: DocHit;
  others: DocHit[];
  unsure: string | null;
}
export type FindResult = { ok: true; found: Found } | { ok: false; problem: string; ask?: ApprovalRequest };

export const LINK_NOTE = " The link opens only for people who already have access to the file; Nikki can't change sharing, so use Share in Google Drive if they need access.";

/** Finds the file you mean, saying honestly why not when it can't (Drive off, Google's question, a failure, no match). */
export async function findFile(db: DB, words: string): Promise<FindResult> {
  if (!driveAccounts(db).length) return { ok: false, problem: "Nikki can't read Google Drive yet. Allow it under Context → Accounts (“Allow Drive”), then ask again." };
  try {
    const found = await searchDocuments(db, { words: words.split(/\s+/).filter(Boolean) });
    const ask = found.failures.find((f) => f.approval)?.approval ?? found.sharedAsks[0];
    if (ask && !found.hits.length) return { ok: false, problem: "Google is asking for your permission before Nikki can read those Drive files. Answer it on the draft below, and I'll add the file straight after.", ask };
    if (found.failures.length && found.failures.length >= found.searched.length) return { ok: false, problem: failureText(found.failures, found.searched).trim() };
    if (!found.hits.length) return { ok: false, problem: `I couldn't find a file matching “${words}” in Drive.${failureText(found.failures, found.searched)}` };
    const { best, others, unsure } = chooseVersion(found.hits);
    if (!best) return { ok: false, problem: `I couldn't find a file matching “${words}” in Drive.` };
    return { ok: true, found: { hit: best, others, unsure } };
  } catch (e) {
    if (e instanceof UserFacingError || e instanceof GoogleError) return { ok: false, problem: `I couldn't search Drive: ${e.message}` };
    throw e;
  }
}

/** What the drafter is told about a file. A link is only ever the one Google gave. */
export const draftFile = (hit: DocHit, mode: FileMode): DraftFile => ({ title: hit.title, url: mode === "file" ? null : hit.link, attached: mode !== "link", kind: hit.kind });

/**
 * Deterministic fallback only (the AI is unavailable or left the link out): the link goes on its own line before the
 * sign-off, or at the end.
 */
export function withLink(body: string, title: string, url: string): string {
  if (body.includes(url)) return body;
  const line = `${title}: ${url}`;
  const lines = body.replace(/\s+$/, "").split("\n");
  const signOff = lines.findLastIndex((l) => /^\s*(?:(?:with\s+)?(?:best|kind|warm|warmest)?\s*(?:regards|wishes)|thanks|thank you|many thanks|cheers|sincerely|yours(?: sincerely| truly)?|best)\b[,.!]?/i.test(l));
  const n = lines.length;
  const bareName = n > 2 && !lines[n - 2].trim() && /^[\p{L}][\p{L}.' -]{0,40}$/u.test(lines[n - 1].trim()) && lines[n - 1].trim().split(/\s+/).length <= 3 ? n - 1 : -1;
  const at = signOff > 0 ? signOff : bareName;
  if (at > 0) return [...lines.slice(0, at), line, "", ...lines.slice(at)].join("\n").replace(/\n{3,}/g, "\n\n");
  return `${lines.join("\n")}\n\n${line}`;
}

/** Removes a link (and a line that only introduced it) from the text, when the file is no longer linked. */
export function withoutLink(body: string, url: string): string {
  if (!body.includes(url)) return body;
  return body
    .split("\n")
    .map((l) => (l.includes(url) ? l.replace(url, "").replace(/[:\s–-]+$/, "").trim() : l))
    .filter((l, i, all) => !(l === "" && all[i - 1] === ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Drive links already in an email's text (docs.google.com / drive.google.com), as written. */
export const linksIn = (body: string) => [...new Set(body.match(/https:\/\/(?:docs|drive)\.google\.com\/[^\s)>\]"']+/g) ?? [])];

const alsoFound = (f: Found) => (f.others.length ? ` Other matches: ${f.others.slice(0, 3).map((h) => `“${h.title}”`).join(", ")}; tell me if you meant one of those.` : "");
const versionCheck = (f: Found) => (f.unsure ? ` Please check it's the right version before sending: ${f.unsure}` : "");

/**
 * After the email was written with the file in mind: attaches the copy where asked, makes sure the real link is in the
 * text where asked, and says plainly what went with the email.
 */
export function applyFiles(db: DB, draftId: string, f: Found, mode: FileMode, today: string): string {
  const { hit } = f;
  const notes: string[] = [];
  let attached = false;
  let linked = false;
  if (mode !== "link") {
    try {
      attachToDraft(db, draftId, hit);
      attached = true;
    } catch (e) {
      if (!(e instanceof UserFacingError)) throw e;
      notes.push(`I couldn't attach “${hit.title}”: ${e.message}`);
    }
  }
  if (mode !== "file") {
    if (!hit.link) notes.push(`Google didn't give a link for “${hit.title}”, so no link is included.`);
    else {
      const d = getDraft(db, draftId);
      if (d && !d.body.includes(hit.link)) updateDraft(db, draftId, { body: withLink(d.body, hit.title, hit.link) });
      linked = true;
    }
  }
  const src = `“${hit.title}” (${sourceLine(hit, today)})`;
  const what = attached && linked ? `I attached ${src} and included its link.` : attached ? `I attached ${src}.` : linked ? `It includes the link to ${src}.` : "";
  // A Google file goes as a copy of how it looks now; say so, since the link would show later changes.
  const fmt = attached && hit.mimeType.startsWith("application/vnd.google-apps.") ? sendFormat(hit.mimeType, hit.title) : null;
  const snapshot = fmt ? ` It goes as ${fmt.sendMime === "application/pdf" ? "a PDF" : "an Excel file"} of how it looks now; later changes won't show in it${linked ? ", but they will in the link" : ""}.` : "";
  return ` ${[what, ...notes].filter(Boolean).join(" ")}${snapshot}${linked ? LINK_NOTE : ""}${versionCheck(f)}${alsoFound(f)}`;
}

/** Google's Drive question from the last attempt on a draft, so the draft card can show it. */
const attachAsks = new Map<string, ApprovalRequest>();
export const rememberAsk = (draftId: string, ask: ApprovalRequest) => attachAsks.set(draftId, ask);
export const takeAttachAsk = (draftId: string) => {
  const a = attachAsks.get(draftId);
  attachAsks.delete(draftId);
  return a ?? null;
};

/** The draft card's "add the file" (also after Google's question is answered): no rewording, the file is added as asked. */
export async function attachFound(db: DB, draftId: string, words: string, today: string, mode: FileMode = "file"): Promise<string> {
  const r = await findFile(db, words);
  if (!r.ok) {
    if (r.ask) rememberAsk(draftId, r.ask);
    return ` Nothing was added: ${r.problem}`;
  }
  return applyFiles(db, draftId, r.found, mode, today);
}

/** "Draft an email to Ravi" with only a name: the address from your own email, when exactly one person matches. */
export function addressFor(db: DB, name: string): { email: string | null; choices: string[] } {
  const n = name.trim();
  if (/@/.test(n)) return { email: cleanAddresses(n) || null, choices: [] };
  if (n.length < 2) return { email: null, choices: [] };
  const like = `%${n.replace(/[%_]/g, "")}%`;
  const rows = db
    .prepare(
      `SELECT sender AS name, lower(sender_email) AS email FROM inbox_seen WHERE sender LIKE ? AND sender_email LIKE '%@%'
       UNION SELECT reply_to_sender AS name, lower(to_addr) AS email FROM email_drafts WHERE reply_to_sender LIKE ? AND to_addr LIKE '%@%' AND to_addr NOT LIKE '%,%'`,
    )
    .all(like, like) as { name: string; email: string }[];
  const emails = [...new Set(rows.map((r) => r.email.replace(/^.*<([^>]+)>.*$/, "$1").trim()).filter((e) => /^[^\s@]+@[^\s@]+$/.test(e)))];
  return emails.length === 1 ? { email: emails[0], choices: [] } : { email: null, choices: emails.slice(0, 4) };
}

/** What you asked to change in a draft, as understood from chat. Empty fields mean "leave it". */
export interface DraftEdit {
  instruction: string;
  to: string;
  cc: string;
  subject: string;
  /** The sending account you named (already matched to one of your accounts). */
  accountId?: string;
  fileMode: "" | FileMode | "none";
  /** Words for a file not already in this draft ("attach the budget sheet too"). */
  attach: string;
  saveGmail: boolean;
}

export interface DraftEditResult {
  text: string;
  draft: EmailDraftRecord;
  /** Files linked in the text, so a later "attach it instead" knows which file "it" is. */
  linked: DocHit[];
  ask?: ApprovalRequest;
}

/**
 * Changes a draft the way you asked in chat, keeping everything you didn't ask to change. Recipient, subject,
 * account and files are changed by ordinary code; wording is changed by one AI step, and only when needed.
 */
export async function editDraft(db: DB, draftId: string, e: DraftEdit, ctx: { tz: string; linked: DocHit[]; shown: DocHit[] }): Promise<DraftEditResult> {
  const today = localNow(ctx.tz).date;
  let d = getDraft(db, draftId);
  if (!d) throw new UserFacingError("I can't find that draft any more. It may have been deleted in Drafts.", 404, "not_found");
  if (d.status !== "draft") throw new UserFacingError("That email is marked as sent, so I didn't change it. Ask me for a new draft instead.", 409, "draft_done");
  const done: string[] = [];
  const notes: string[] = [];
  let ask: ApprovalRequest | undefined;

  // Sending account.
  if (e.accountId && e.accountId !== d.accountId) {
    const acc = googleAccount(db, e.accountId);
    if (d.kind === "reply") notes.push(`A reply has to come from the account the email was sent to (${d.accountName}), so I kept that.`);
    else if (acc) {
      const moved = moveDraftAccount(db, draftId, e.accountId);
      done.push(`it now comes from ${accountName(acc)}${acc.email && accountName(acc) !== acc.email ? ` (${acc.email})` : ""}`);
      if (moved.keptGmailCopy) notes.push(`The copy already saved in ${d.accountName}'s Gmail Drafts is still there; delete it in Gmail if you don't need it.`);
      d = getDraft(db, draftId)!;
    }
  }

  // Recipients: an address as given, or the one address your own email shows for that name.
  const recipient = (raw: string, field: "to" | "cc") => {
    const parts = raw.split(/[,;]|\band\b/).map((p) => p.trim()).filter(Boolean);
    const out: string[] = [];
    for (const p of parts) {
      const a = addressFor(db, p);
      if (a.email) out.push(a.email);
      else notes.push(a.choices.length ? `I found more than one address for ${p} (${a.choices.join(", ")}); tell me which, or add it in the draft.` : `I don't have an email address for ${p}; add it in the draft${field === "cc" ? " (CC)" : ""}.`);
    }
    return out.join(", ");
  };
  if (e.to.trim()) {
    const to = recipient(e.to, "to");
    if (to) {
      updateDraft(db, draftId, { to });
      done.push(`it's to ${to}`);
    }
  }
  if (e.cc.trim()) {
    const cc = recipient(e.cc, "cc");
    if (cc) {
      updateDraft(db, draftId, { cc: [d.cc, cc].filter(Boolean).join(", ") });
      done.push(`CC ${cc}`);
    }
  }
  if (e.subject.trim()) {
    updateDraft(db, draftId, { subject: e.subject.trim() });
    done.push(`the subject is “${e.subject.trim()}”`);
  }
  d = getDraft(db, draftId)!;

  // Files: which file "it" is (a new one you named, else the one already with this draft, else the one I last showed).
  let target: Found | null = null;
  const removed: string[] = [];
  const mode = e.fileMode || (e.attach ? "file" : "");
  if (mode) {
    if (e.attach.trim()) {
      const r = await findFile(db, e.attach);
      if (r.ok) target = r.found;
      else {
        notes.push(`${r.problem} The files are unchanged.`);
        ask = r.ask;
      }
    } else {
      const known = [...d.attachments.map((a) => ctx.linked.find((h) => h.id === a.fileId) ?? ({ id: a.fileId, accountId: a.accountId, account: a.account, title: a.title, mimeType: a.mimeType, kind: a.kind, modifiedTime: a.modifiedTime, link: a.link } as DocHit)), ...ctx.linked.filter((h) => h.link && d!.body.includes(h.link))];
      const hit = known[0] ?? (mode !== "none" ? ctx.shown[0] : undefined);
      if (hit) target = { hit, others: [], unsure: null };
      else if (mode !== "none") notes.push("I'm not sure which file you mean. Tell me its name and I'll add it.");
    }
  }
  const files: DraftFile[] = [];
  const linked: DocHit[] = ctx.linked.filter((h) => h.link && d!.body.includes(h.link));
  if (mode === "none") {
    for (const a of d.attachments) {
      removeAttachment(db, draftId, a.fileId);
      removed.push(a.title);
    }
    for (const h of linked.splice(0)) removed.push(h.title);
    if (removed.length) done.push(`removed ${removed.map((t) => `“${t}”`).join(" and ")}`);
  } else if (target && mode) {
    const { hit } = target;
    const isAttached = d.attachments.some((a) => a.fileId === hit.id);
    if (mode === "link" && isAttached) removeAttachment(db, draftId, hit.id);
    if (mode === "file" && hit.link && d.body.includes(hit.link)) {
      const i = linked.findIndex((h) => h.id === hit.id);
      if (i >= 0) linked.splice(i, 1);
    }
    files.push(draftFile(hit, mode));
    if (mode !== "file" && hit.link && !linked.some((h) => h.id === hit.id)) linked.push(hit);
  }

  // Wording: one AI step when you asked for a change in wording, or when files changed and the text must match.
  const reword = !!e.instruction.trim() || files.length > 0 || removed.length > 0;
  if (reword) {
    try {
      d = await reviseDraft(db, draftId, { instruction: e.instruction, files, removed, today });
      if (e.instruction.trim()) done.push("I changed the wording as asked");
    } catch (err) {
      if (!(err instanceof UserFacingError)) throw err;
      notes.push(`I couldn't change the wording this time (${err.message.replace(/\.$/, "")}), so the text is as before${files.length ? " apart from the file changes" : ""}.`);
    }
  }
  // Ordinary code checks the files match what you asked, whatever the AI wrote.
  let fileText = "";
  if (target && mode && mode !== "none") {
    const { hit } = target;
    if (mode === "file") {
      const now = getDraft(db, draftId)!;
      if (hit.link && now.body.includes(hit.link)) updateDraft(db, draftId, { body: withoutLink(now.body, hit.link) });
    }
    fileText = applyFiles(db, draftId, target, mode, today).trim();
  }
  for (const t of removed) {
    const h = ctx.linked.find((x) => x.title === t);
    const now = getDraft(db, draftId)!;
    if (h?.link && now.body.includes(h.link)) updateDraft(db, draftId, { body: withoutLink(now.body, h.link) });
  }

  // Save to Gmail Drafts, only when you asked, and only when you allowed it for this account.
  let saved = "";
  if (e.saveGmail) {
    d = getDraft(db, draftId)!;
    if (!draftsAllowed(db, d.accountId)) saved = ` It isn't in Gmail yet: Nikki isn't allowed to save drafts in ${d.accountName}. Allow it under Context → Accounts (“Allow saving drafts”), or copy it into Gmail yourself.`;
    else {
      try {
        const r = await saveToGmail(db, draftId);
        saved = r.outcome === "copied_from_gmail" ? ` ${r.note ?? "The draft in Gmail was changed there, so I kept Gmail's version."}` : r.outcome === "unchanged" ? " It was already saved in Gmail Drafts, unchanged." : ` Saved in ${d.accountName}'s Gmail Drafts. Not sent.`;
      } catch (err) {
        if (!(err instanceof UserFacingError) && !(err instanceof GoogleError)) throw err;
        saved = ` It isn't saved in Gmail: ${err.message}`;
      }
    }
  }

  d = getDraft(db, draftId)!;
  const head = done.length ? `Done: ${done.join("; ")}.` : fileText || saved ? "" : "I didn't change anything.";
  const text = [head, fileText, ...notes, saved.trim()].filter(Boolean).join(" ") + (d.gmailOutOfDate ? " The copy in Gmail Drafts is now out of date; tap “Save to Gmail Drafts” to update it." : "") + " Nothing was sent.";
  return { text: text.replace(/\s+/g, " ").trim(), draft: d, linked: linked.filter((h) => h.link && d!.body.includes(h.link)), ...(ask ? { ask } : {}) };
}

/** Which accounts can send a new email (for "use my other account"). */
export const otherAccounts = (db: DB, currentId: string) => usableAccounts(db, "gmail").filter((a) => a.id !== currentId);

/**
 * The draft you're working on in chat: the latest draft Nikki showed in the last few messages (so "make it shorter",
 * "use the link instead" or "save it" need no name). Null when there isn't one, or it was sent or deleted.
 */
export function currentDraft(db: DB): { draftId: string; google: Record<string, unknown>; linked: DocHit[] } | null {
  const msgs = recentMessages(db, 8).filter((m) => m.role === "assistant").reverse();
  for (const m of msgs.slice(0, 4)) {
    const g = (m.meta as { google?: Record<string, unknown> } | undefined)?.google;
    const id = (g?.draft as { draftId?: string } | undefined)?.draftId;
    if (g?.kind === "email_draft" && id) {
      const d = getDraft(db, id);
      if (!d || d.status !== "draft") return null;
      return { draftId: id, google: g, linked: Array.isArray(g.linkedFiles) ? (g.linkedFiles as DocHit[]) : [] };
    }
  }
  return null;
}
