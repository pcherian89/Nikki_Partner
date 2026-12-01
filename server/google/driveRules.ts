import { clockIso, getSetting, setSetting, type DB } from "../db.js";
import { UserFacingError } from "../errors.js";
import { currentInstant } from "../time.js";
import { logActivity } from "../system/activity.js";
import { accessToken, accountName, type GoogleAccount } from "./accounts.js";
import { callReadTool } from "./mcp.js";

/**
 * Your folder rules for Drive (final release), separate from Google's permission: Google lets Nikki read the whole
 * Drive (read-only); these rules decide what Nikki actually USES.
 * - "ignore": never search or read this folder ("ignore my Personal folder").
 * - "only_for": for a topic, look only in this folder ("use the Revivo folder for Revivo").
 * - "no_routine": not in briefings, project updates or reviews, only when you ask directly ("not in routine briefings").
 * A rule covers the folder and the folders inside it (up to 60), refreshed once a day. Enforced in the search itself,
 * so nothing from an ignored folder reaches the AI, a briefing or an attachment.
 */

export type RuleKind = "ignore" | "only_for" | "no_routine";
export interface DriveRule {
  id: string;
  kind: RuleKind;
  accountId: string;
  folderId: string;
  folderName: string;
  topic: string | null;
  /** The folder and the folders inside it. */
  tree: string[];
  treeAt: string;
  createdAt: string;
}

const KEY = "drive_rules";
const MAX_TREE = 60;
const FOLDER = "application/vnd.google-apps.folder";
const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const ID = /^[\w-]{5,200}$/;

export function listRules(db: DB): DriveRule[] {
  try {
    const v = JSON.parse(getSetting(db, KEY) ?? "[]");
    return Array.isArray(v) ? (v as DriveRule[]).filter((r) => r && ID.test(r.folderId)) : [];
  } catch {
    return [];
  }
}
const save = (db: DB, rules: DriveRule[]) => setSetting(db, KEY, JSON.stringify(rules.slice(0, 30)));

const call = (db: DB, acc: GoogleAccount, args: Record<string, unknown>) => callReadTool({ db, accountId: acc.id, product: "drive", tool: "search_files", args, token: (force) => accessToken(db, acc.id, force) });
const files = (r: Record<string, unknown>) => (Array.isArray(r.files) ? (r.files as Record<string, unknown>[]) : []);

/** Folders whose name contains the words, in one account. */
export async function findFolders(db: DB, acc: GoogleAccount, name: string): Promise<{ id: string; title: string }[]> {
  const words = name.toLowerCase().split(/\s+/).filter((w) => w.length > 1 && !["folder", "my", "the", "drive"].includes(w)).slice(0, 4);
  if (!words.length) return [];
  const q = `${words.map((w) => `title contains ${quote(w)}`).join(" and ")} and mimeType = '${FOLDER}' and trashed = false`;
  return files(await call(db, acc, { query: q, pageSize: 10 }))
    .map((f) => ({ id: String(f.id ?? ""), title: String(f.title ?? f.name ?? "") }))
    .filter((f) => ID.test(f.id));
}

/** The folder and the folders inside it, breadth first, at most 60. */
async function treeOf(db: DB, acc: GoogleAccount, folderId: string): Promise<string[]> {
  const out = [folderId];
  for (let i = 0; i < out.length && out.length < MAX_TREE; i++) {
    const kids = files(await call(db, acc, { query: `parentId = ${quote(out[i])} and mimeType = '${FOLDER}' and trashed = false`, pageSize: 50 }));
    for (const k of kids) if (typeof k.id === "string" && ID.test(k.id) && !out.includes(k.id) && out.length < MAX_TREE) out.push(k.id);
  }
  return out;
}

export async function addRule(db: DB, acc: GoogleAccount, folder: { id: string; title: string }, kind: RuleKind, topic: string | null): Promise<DriveRule> {
  if (!ID.test(folder.id)) throw new UserFacingError("That folder can't be used.", 400, "bad_folder");
  const tree = await treeOf(db, acc, folder.id);
  const rule: DriveRule = { id: `dr_${Date.now().toString(36)}`, kind, accountId: acc.id, folderId: folder.id, folderName: folder.title.slice(0, 120), topic: topic ? topic.toLowerCase().slice(0, 60) : null, tree, treeAt: clockIso(), createdAt: clockIso() };
  // One rule per folder and kind (and topic): a repeat replaces it. "ignore" and "only_for" on the same folder can't both hold.
  const rest = listRules(db).filter((r) => !(r.folderId === folder.id && (r.kind === kind || (kind === "ignore" && r.kind === "only_for") || (kind === "only_for" && r.kind === "ignore"))));
  save(db, [...rest, rule]);
  logActivity(db, "user", "drive.rule_added", acc.id, { kind });
  return rule;
}

export function removeRule(db: DB, id: string) {
  const rules = listRules(db);
  if (!rules.some((r) => r.id === id)) throw new UserFacingError("That folder rule no longer exists.", 404, "not_found");
  save(db, rules.filter((r) => r.id !== id));
}

/** Keeps each rule's folder list fresh (once a day); a folder that can't be listed keeps its old list. */
export async function refreshRules(db: DB, accounts: GoogleAccount[]) {
  const rules = listRules(db);
  let changed = false;
  for (const r of rules) {
    if (currentInstant().getTime() - Date.parse(r.treeAt) < 864e5) continue;
    const acc = accounts.find((a) => a.id === r.accountId);
    if (!acc) continue;
    try {
      r.tree = await treeOf(db, acc, r.folderId);
      r.treeAt = clockIso();
      changed = true;
    } catch {
      /* keep the old list */
    }
  }
  if (changed) save(db, rules);
}

/**
 * The extra query clauses for one account's search. `words` are the search words (for "only_for" topics);
 * `routine` is true for briefings, project updates and reviews.
 */
export function ruleClauses(rules: DriveRule[], accountId: string, words: string[], routine: boolean): string[] {
  const mine = rules.filter((r) => r.accountId === accountId);
  const out: string[] = [];
  const excluded = mine.filter((r) => r.kind === "ignore" || (routine && r.kind === "no_routine")).flatMap((r) => r.tree);
  // Drive MCP's search terms: parentId (= and !=) for a folder's direct children, so each folder in the tree is named.
  for (const id of [...new Set(excluded)]) out.push(`parentId != ${quote(id)}`);
  const lower = words.map((w) => w.toLowerCase());
  const only = mine.filter((r) => r.kind === "only_for" && r.topic && r.topic.split(/\s+/).every((t) => lower.includes(t)));
  if (only.length) out.push(`(${[...new Set(only.flatMap((r) => r.tree))].map((id) => `parentId = ${quote(id)}`).join(" or ")})`);
  return out;
}

/** "Only for Revivo" rules in OTHER accounts mean this account isn't searched for that topic. */
export function topicHeldElsewhere(rules: DriveRule[], accountId: string, words: string[]): boolean {
  const lower = words.map((w) => w.toLowerCase());
  return rules.some((r) => r.kind === "only_for" && r.accountId !== accountId && r.topic && r.topic.split(/\s+/).every((t) => lower.includes(t))) && !rules.some((r) => r.kind === "only_for" && r.accountId === accountId && r.topic && r.topic.split(/\s+/).every((t) => lower.includes(t)));
}

export function ruleLine(r: DriveRule, accounts: GoogleAccount[]): string {
  const acc = accounts.find((a) => a.id === r.accountId);
  const where = `“${r.folderName}”${acc ? ` (${accountName(acc)})` : ""}`;
  if (r.kind === "ignore") return `Ignore ${where} and the folders inside it`;
  if (r.kind === "only_for") return `For ${r.topic}, look only in ${where}`;
  return `Leave ${where} out of briefings, project updates and reviews (still used when you ask about it)`;
}
