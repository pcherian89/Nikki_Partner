import { recentMessages, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { localNow } from "../time.js";
import { askDocument, chooseVersion, failureText, readDocument, searchDocuments, SHARED_NOTE, sourceLine, type DocHit } from "./drive.js";
import { GoogleError } from "./mcp.js";
import { approvalAnswer } from "./chat.js";

/**
 * Release 4 in chat: "find the latest proposal", "summarise the Revivo budget sheet", "what commitments are in the
 * board report?". Nikki searches Drive (only accounts you allowed), and either lists what it found or reads ONE file
 * and answers from it, always naming the file, the account and when it last changed. Nothing in Drive is changed.
 */

export interface DocRoute {
  words: string[];
  type: "" | "doc" | "sheet" | "slides" | "pdf";
  question: string;
  since: string | null;
  account?: string;
  pick: number;
  /** "Send me the link to that": the link only, without reading the file (no AI step). */
  linkOnly?: boolean;
}

type Reply = { text: string; meta: Record<string, unknown> };

/** The files Nikki listed in its last message, in order ("the second one"). */
export function shownDocs(db: DB): DocHit[] {
  const last = recentMessages(db, 6)
    .filter((m) => m.role === "assistant")
    .reverse()
    .find((m) => (m.meta as { google?: { kind?: string } } | undefined)?.google?.kind === "documents");
  const items = (last?.meta as { google?: { items?: DocHit[] } } | undefined)?.google?.items;
  return Array.isArray(items) ? items.slice(0, 10) : [];
}

const list = (hits: DocHit[], today: string) => hits.map((h, i) => `${i + 1}. ${h.title} (${sourceLine(h, today)})`).join("\n");
const notice = (text: string): Reply => ({ text, meta: { google: { kind: "notice" } } });

export async function documentsAnswer(db: DB, r: DocRoute, timezone: string): Promise<Reply> {
  const today = localNow(timezone).date;
  try {
    let target: DocHit | null = null;
    let others: DocHit[] = [];
    let missed: string[] = [];
    let unsure: string | null = null;
    if (r.pick) {
      target = shownDocs(db)[r.pick - 1] ?? null;
      if (!target) return notice("I've lost track of that list. Ask me to find the file again.");
    } else {
      const found = await searchDocuments(db, { words: r.words, type: r.type, since: r.since, account: r.account });
      missed = found.missed;
      const what = r.words.join(" ") || "that";
      // Google's one-time question before Drive is read: show it as a card (only your tap answers; the search then runs).
      const ask = found.failures.find((f) => f.approval)?.approval;
      if (ask && !found.hits.length) return approvalAnswer(db, ask, "drive", "Once you allow it, I'll search again.") as Reply;
      // Your own files are searched even when Google asks about other people's shared files.
      const shared = found.sharedAsks[0];
      if (shared && !found.hits.length) return approvalAnswer(db, shared, "drive", "None of your own files match. Files other people shared with you might: allow Google's question and I'll search them too.") as Reply;
      const sharedText = shared ? `\n\n${SHARED_NOTE}` : "";
      const failed = failureText(found.failures, found.searched);
      // When Drive itself failed, say that, not "no match".
      if (found.failures.length && found.failures.length >= found.searched.length) return notice(`${failed} Nothing was changed. Context → Accounts shows Drive's status; tap “Check Drive” there after fixing it.`);
      const missedText = failed;
      if (!found.hits.length) {
        return notice(`I couldn't find a file matching “${what}” in Google Drive (${found.searched.join(" and ") || "no account"}).${missedText} Try other words, or tell me part of its title.`);
      }
      if (!r.question && !r.linkOnly) {
        return {
          text: `Here's what I found in Google Drive${shared ? " (your own files)" : ""}, best matches first:\n${list(found.hits, today)}${missedText}\n\nAsk me about any of them, for example “summarise the first one”.${sharedText}`,
          meta: { google: { kind: "documents", items: found.hits, ...(shared ? { approval: shared } : {}) } },
        };
      }
      // The version you most likely mean (final over draft, higher version over lower), and say so when unsure.
      ({ best: target, others, unsure } = chooseVersion(found.hits));
      if (!target) return notice("I couldn't find that file.");
    }
    if (r.linkOnly) {
      if (!target.link) return notice(`Google didn't give a link for “${target.title}” (${sourceLine(target, today)}). Open it from Google Drive instead.`);
      const alt = others.length ? `\nAlso found: ${others.slice(0, 3).map((h, i) => `${i + 2}. ${h.title}`).join("; ")}. Say “the second one” if you meant another.` : "";
      return {
        text: `Here's the link to “${target.title}” (${sourceLine(target, today)}):\n${target.link}\n\nIt opens for you and for anyone the file is already shared with; Nikki doesn't change sharing.${unsure ? `\nWhich version? ${unsure}` : ""}${alt}`,
        meta: { google: { kind: "documents", items: [target, ...others.slice(0, 3)], source: target.id } },
      };
    }
    const doc = await readDocument(db, target.accountId, target.id);
    if (!doc.text.trim()) return { text: `“${doc.hit.title}” has no text Nikki can read (${sourceLine(doc.hit, today)}). Open it in Google Drive instead.`, meta: { google: { kind: "documents", items: [doc.hit] } } };
    const a = await askDocument(db, { hit: doc.hit, text: doc.text, cut: doc.cut, question: r.question || "Summarise this file: what it is, the key points, and anything that needs action.", today });
    const points = a.points.length ? `\n\n${a.points.map((p) => `• ${p.what}${p.who ? ` (${p.who})` : ""}${p.due ? `, due ${p.due}` : ""}`).join("\n")}` : "";
    const caution = a.caution ? `\n\nCareful: ${a.caution}` : "";
    const cut = doc.cut ? " It's a long file, so I read only the first part." : "";
    const why = unsure ? `\nWhich version? ${unsure} I used “${doc.hit.title}”.` : "";
    const alt = others.length ? `\n${unsure ? "Other matches" : "I used the best match. Also found"}: ${others.slice(0, 3).map((h, i) => `${i + 2}. ${h.title}`).join("; ")}. Say “use the second one” to switch.` : "";
    const miss = missed.length ? `\nI couldn't search ${missed.join(" and ")} this time.` : "";
    return {
      text: `${a.answer}${points}${caution}\n\nSource: “${doc.hit.title}”, ${sourceLine(doc.hit, today)}.${cut}${why}${alt}${miss}`,
      meta: { google: { kind: "documents", items: [doc.hit, ...others.slice(0, 3)], source: doc.hit.id } },
    };
  } catch (e) {
    if (e instanceof UserFacingError) return notice(e.message);
    if (e instanceof GoogleError) return notice(`Google Drive didn't answer: ${e.message} Nothing was changed.`);
    throw e;
  }
}
