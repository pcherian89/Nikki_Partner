import type { DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { logActivity } from "../system/activity.js";
import { accessToken, accountName } from "./accounts.js";
import { attachmentsOf, draftRow, MAX_ATTACHMENTS, setAttachments, type DraftAttachment, type EmailDraftRecord } from "./drafts.js";
import { driveAccounts, type DocHit } from "./drive.js";
import { callReadTool, GoogleError } from "./mcp.js";

/**
 * Release 4: attach a Google Drive file to an email draft ("draft an email to Asha and attach the budget sheet").
 *
 * - Uses only what you already allowed: Drive's read-only permission to read the file, and Gmail's drafts ("compose")
 *   permission to put it in a draft or send it. No new Google permission, and nothing in Drive is changed or shared.
 * - Only the file's reference is kept with the draft. The file is read from Drive at the moment it's saved to Gmail
 *   or sent, and Nikki checks it hasn't changed since you attached it: if it has, nothing is sent until you look again.
 * - Google files are converted the way Drive's own "Download" does: Docs and Slides as PDF, Sheets as Excel.
 * - At most 3 files and 20 MB per email (Gmail's own limit is 25 MB).
 */

export const MAX_ATTACH_BYTES = 20 * 1024 * 1024;

const PDF = "application/pdf";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const EXPORTS: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": { mime: PDF, ext: "pdf" },
  "application/vnd.google-apps.presentation": { mime: PDF, ext: "pdf" },
  "application/vnd.google-apps.spreadsheet": { mime: XLSX, ext: "xlsx" },
};

/** How a Drive file is sent: Google files converted, everything else as it is. Null if it can't be attached. */
export function sendFormat(mimeType: string, title: string): { sendMime: string; filename: string } | null {
  const safe = title.replace(/[\\/:*?"<>|\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "file";
  const exp = EXPORTS[mimeType];
  if (exp) return { sendMime: exp.mime, filename: safe.toLowerCase().endsWith(`.${exp.ext}`) ? safe : `${safe}.${exp.ext}` };
  if (mimeType.startsWith("application/vnd.google-apps.")) return null; // forms, folders, shortcuts, drawings
  return { sendMime: mimeType || "application/octet-stream", filename: safe };
}

/** Attaches a file Nikki found in Drive to a draft (replacing the same file if it was already attached). */
export function attachToDraft(db: DB, draftId: string, hit: DocHit): EmailDraftRecord {
  const d = draftRow(db, draftId);
  if (!d) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  if (!driveAccounts(db).some((a) => a.id === hit.accountId)) throw new UserFacingError("Nikki isn't allowed to read Drive in that account.", 403, "drive_not_allowed");
  const fmt = sendFormat(hit.mimeType, hit.title);
  if (!fmt) throw new UserFacingError(`“${hit.title}” is a ${hit.kind}, which can't be attached. Share its link instead.`, 400, "cant_attach");
  const list = attachmentsOf(d.attachments).filter((a) => !(a.accountId === hit.accountId && a.fileId === hit.id));
  if (list.length >= MAX_ATTACHMENTS) throw new UserFacingError(`An email from Nikki can have at most ${MAX_ATTACHMENTS} attachments.`, 400, "too_many_attachments");
  const att: DraftAttachment = { accountId: hit.accountId, account: hit.account, fileId: hit.id, title: hit.title, filename: fmt.filename, mimeType: hit.mimeType, sendMime: fmt.sendMime, kind: hit.kind, modifiedTime: hit.modifiedTime, link: hit.link };
  const out = setAttachments(db, draftId, [...list, att]);
  logActivity(db, "user", "email.attachment_added", d.account_id, { draft: draftId, kind: hit.kind });
  return out;
}

export function removeAttachment(db: DB, draftId: string, fileId: string): EmailDraftRecord {
  const d = draftRow(db, draftId);
  if (!d) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  const list = attachmentsOf(d.attachments);
  if (!list.some((a) => a.fileId === fileId)) throw new UserFacingError("That file isn't attached.", 404, "not_found");
  return setAttachments(db, draftId, list.filter((a) => a.fileId !== fileId));
}

/** Uses the file as it is in Drive now (after it changed since you attached it). The email then needs approving again. */
export async function refreshAttachments(db: DB, draftId: string): Promise<EmailDraftRecord> {
  const d = draftRow(db, draftId);
  if (!d) throw new UserFacingError("That draft no longer exists.", 404, "not_found");
  const list = attachmentsOf(d.attachments);
  const next: DraftAttachment[] = [];
  for (const a of list) {
    const meta = await callFor(db, a, "get_file_metadata", { fileId: a.fileId, excludeContentSnippets: true });
    next.push({ ...a, modifiedTime: typeof meta.modifiedTime === "string" ? meta.modifiedTime : a.modifiedTime });
  }
  return setAttachments(db, draftId, next);
}

function callFor(db: DB, a: DraftAttachment, tool: string, args: Record<string, unknown>) {
  const acc = driveAccounts(db).find((x) => x.id === a.accountId);
  if (!acc) throw new UserFacingError(`Nikki can no longer read Drive in ${a.account}, so “${a.title}” can't be attached. Remove it, or allow Drive again.`, 409, "drive_not_allowed");
  return callReadTool({ db, accountId: acc.id, product: "drive", tool, args, token: (force) => accessToken(db, acc.id, force) }).catch((e) => {
    if (e instanceof GoogleError) throw new UserFacingError(`Couldn't read “${a.title}” from Drive (${accountName(acc)}): ${e.message}`, 502, "attachment_unreadable");
    throw e;
  });
}

const B64 = /^[A-Za-z0-9+/_-]+=*$/;
function base64Of(r: Record<string, any>): string {
  const v = [r.content, r.data, r.fileContent, r.base64Content, r.contentBase64, r.file?.content].find((x) => typeof x === "string" && x.length);
  const s = String(v ?? "").replace(/\s+/g, "");
  return s && B64.test(s) ? s.replace(/-/g, "+").replace(/_/g, "/") : "";
}

/**
 * The attached files, read from Drive now, ready for Gmail ({filename, mimeType, content in base64}). Refuses if a
 * file changed since you attached it (so you never send a version you didn't see), is gone, or is too big.
 */
export async function loadAttachments(db: DB, raw: string | null | undefined): Promise<{ filename: string; mimeType: string; content: string }[]> {
  const list = attachmentsOf(raw);
  const out: { filename: string; mimeType: string; content: string }[] = [];
  let total = 0;
  for (const a of list) {
    const meta = await callFor(db, a, "get_file_metadata", { fileId: a.fileId, excludeContentSnippets: true });
    if (meta.trashed === true) throw new UserFacingError(`“${a.title}” is in Drive's bin now. Remove it from the email first.`, 409, "attachment_gone");
    const now = typeof meta.modifiedTime === "string" ? meta.modifiedTime : null;
    if (a.modifiedTime && now && Date.parse(now) !== Date.parse(a.modifiedTime)) {
      throw new UserFacingError(`“${a.title}” changed in Drive after you attached it. Open the draft and tap “Use the latest version” so you can check it before it goes.`, 409, "attachment_changed");
    }
    const r = await callFor(db, a, "download_file_content", { fileId: a.fileId, ...(EXPORTS[a.mimeType] ? { exportMimeType: a.sendMime } : {}) });
    const content = base64Of(r);
    if (!content) throw new UserFacingError(`Drive didn't give Nikki the contents of “${a.title}”, so nothing was attached.`, 502, "attachment_unreadable");
    total += Math.floor((content.length * 3) / 4);
    if (total > MAX_ATTACH_BYTES) throw new UserFacingError(`The attachments are bigger than ${MAX_ATTACH_BYTES / 1024 / 1024} MB together. Share a Drive link instead.`, 413, "attachments_too_big");
    out.push({ filename: a.filename, mimeType: a.sendMime, content });
  }
  return out;
}

/** "Budget.xlsx (Google Sheet from Personal's Drive, as it was on 30 Nov)": what the send card shows. */
export function attachmentLine(a: DraftAttachment): string {
  const when = a.modifiedTime ? new Date(a.modifiedTime).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : null;
  const conv = EXPORTS[a.mimeType] ? `, sent as ${a.sendMime === PDF ? "PDF" : "Excel"}` : "";
  return `${a.filename} (${a.kind} from ${a.account}'s Drive${conv}${when ? `, last changed ${when}` : ""})`;
}
