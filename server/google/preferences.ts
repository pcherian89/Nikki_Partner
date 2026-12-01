import { clockIso, newId, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";

/**
 * What you've told Nikki about your email: senders that matter, senders to ignore, and topics to watch.
 * Set in chat ("treat emails from Asha as important", after you confirm) or in Email → Senders.
 *
 * These are your own settings, not Google data, so they stay when an account is disconnected. They only shape how
 * Nikki ranks and points things out; they never change anything in Gmail. An important sender is not automatically
 * urgent: Nikki still looks at deadlines and content.
 */

export const PREF_KINDS = ["important", "ignore", "topic"] as const;
export type PrefKind = (typeof PREF_KINDS)[number];

export interface EmailPreference {
  id: string;
  kind: PrefKind;
  value: string;
  note: string;
  createdAt: string;
}

/** An email address, an @domain, or a name/organisation (2 to 80 characters). Stored in lower case. */
export function normalisePrefValue(raw: string): string {
  const v = raw.trim().replace(/^from:\s*/i, "").replace(/^["'(]+|["')]+$/g, "").trim().toLowerCase();
  if (v.length < 2 || v.length > 80 || /[\r\n<>]/.test(v)) throw new UserFacingError("Give a name, an email address or an @domain (2 to 80 characters).", 400, "bad_pref");
  return v;
}

export const listPreferences = (db: DB): EmailPreference[] =>
  (db.prepare("SELECT id, kind, value, note, created_at AS createdAt FROM email_preferences ORDER BY kind, value").all() as EmailPreference[]);

export function addPreference(db: DB, kind: PrefKind, raw: string, note = ""): EmailPreference {
  if (!PREF_KINDS.includes(kind)) throw new UserFacingError("Unknown kind of preference.", 400, "bad_pref");
  const value = normalisePrefValue(raw);
  // The opposite setting for the same sender is replaced, so a sender is never both important and ignored.
  if (kind !== "topic") db.prepare("DELETE FROM email_preferences WHERE value = ? AND kind IN ('important', 'ignore') AND kind != ?").run(value, kind);
  db.prepare("INSERT INTO email_preferences (id, kind, value, note, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, value) DO UPDATE SET note = excluded.note").run(newId("pref"), kind, value, note.slice(0, 200), clockIso());
  return listPreferences(db).find((p) => p.kind === kind && p.value === value)!;
}

export function removePreference(db: DB, id: string): void {
  if (!db.prepare("DELETE FROM email_preferences WHERE id = ?").run(id).changes) throw new UserFacingError("That preference no longer exists.", 404, "not_found");
}

/** How a sender matches your preferences: "important", "ignore" or null. Matches address, @domain, or name. */
export function senderStanding(prefs: EmailPreference[], sender: string, senderEmail: string | null): "important" | "ignore" | null {
  const name = sender.toLowerCase();
  const addr = (senderEmail ?? "").toLowerCase();
  const hit = (v: string) => (v.includes("@") ? (v.startsWith("@") ? addr.endsWith(v) : addr === v) : name.includes(v) || addr.split("@")[0].includes(v.replace(/\s+/g, "")) || addr.includes(v.replace(/\s+/g, "")));
  if (prefs.some((p) => p.kind === "important" && hit(p.value))) return "important";
  if (prefs.some((p) => p.kind === "ignore" && hit(p.value))) return "ignore";
  return null;
}

/** Topics you asked Nikki to watch that appear in a subject or snippet. */
export const topicHits = (prefs: EmailPreference[], text: string) => prefs.filter((p) => p.kind === "topic" && text.toLowerCase().includes(p.value)).map((p) => p.value);

/** "Treat emails from Asha as important?" */
export function prefQuestion(kind: PrefKind, value: string): string {
  if (kind === "important") return `Treat emails from “${value}” as important? I'll star them and put them first in briefings.`;
  if (kind === "ignore") return `Ignore emails from “${value}”? I'll leave them out of briefings and alerts.`;
  return `Watch for emails about “${value}”? I'll point them out in briefings.`;
}

/** "Emails from Asha are marked important." */
export function prefSentence(kind: PrefKind, value: string): string {
  if (kind === "important") return `Emails from “${value}” are marked important.`;
  if (kind === "ignore") return `Emails from “${value}” are left out of briefings.`;
  return `I'll watch for emails about “${value}”.`;
}
