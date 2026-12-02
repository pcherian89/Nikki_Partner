import { clockIso, getTask, recentMessages, type DB } from "./db.js";
import { UserFacingError } from "./errors.js";
import { addDays, currentInstant, localNow } from "./time.js";
import { commitmentLine, listCommitments } from "./commitments.js";
import { accountName, usableAccounts } from "./google/accounts.js";
import { addRule, findFolders, listRules, removeRule as removeDriveRule, ruleLine, type RuleKind } from "./google/driveRules.js";
import { listPreferences, removePreference } from "./google/preferences.js";
import { reviewHeadline } from "./handling.js";
import { MAX_THREADS_ON_REQUEST, filteredRecently, getFinding, listFindings, reviewInbox, reviewSummary, sinceSummary, type Finding } from "./inbox.js";

/**
 * The inbox questions in chat (final release), answered by code from your records except "check my emails now",
 * which runs one review (the same as a scheduled one, as chat use):
 * - "check my emails now"
 * - "what am I forgetting?" / "what's slipping?"
 * - "what has changed since yesterday?"
 * - "show me what you filtered out"
 * - "why is this important?" (about the item Nikki just showed)
 * - "don't ignore my bank" (removes a matching "ignore" setting)
 * Each answer says where it came from and how fresh it is.
 */

export const CHECK_NOW = /^\s*(?:(?:please|can you|could you|nikki,?)\s+)*(?:check|review|go through|scan|look through)\s+(?:my\s+|the\s+)?(?:new\s+)?(?:e-?mails?|inbox|gmail|mail)(?:\s+(?:now|again|for me|please|quickly|right now))*\s*[.!?]*\s*$/i;
export const FORGETTING = /\bwhat am i (?:forgetting|missing)\b|\bwhat (?:have|might) i (?:forgotten|missed)\b|\bam i forgetting (?:anything|something)\b|\bwhat'?s slipping\b|\banything slipping\b/i;
export const CHANGED = /\bwhat(?:'s| has| have)? changed(?:\s+(?:since\b.*|today|overnight|recently|while i was (?:away|out)|this morning|this week|in the last week|last week))?\s*[?.!]*\s*$|\bwhat'?s (?:new|happened) since\b|\bwhat happened (?:since|while i was)\b/i;
export const FILTERED = /\b(?:what|which emails?) (?:did )?you (?:filter(?:ed)?(?: out)?|set aside|ignore[d]?|hide|hid|skip(?:ped)?)\b|\bshow (?:me )?(?:what you |the )?(?:filtered|set aside|ignored)\b|\bwhat (?:was|got) filtered\b/i;
export const WHY = /^\s*why (?:is|was) (?:this|that|it) (?:important|urgent|flagged|there)\b|^\s*why did you (?:add|flag|create) (?:this|that|it)\b/i;
export const AWAY = /\bwhat came in\b|\bwhat did you (?:find|organi[sz]e|add|pick up)\b|\bwhile i was (?:away|out)\b|\bwhat'?s new (?:in|from) (?:my )?e-?mail\b/i;
export const UNIGNORE = /\b(?:don'?t|do not|stop|never) ignor(?:e|ing)\s+(.{2,60}?)\s*[.!]?\s*$/i;

// Drive folder rules: "ignore my Personal folder", "use the Revivo folder for Revivo", "keep the Family folder out of briefings".
export const FOLDER_IGNORE = /\b(?:ignore|skip|never (?:use|read)|don'?t (?:use|read|look (?:in|at)|search))\s+(?:my\s+|the\s+|this\s+)?(.{2,60}?)\s+folder\s*[.!]?\s*$/i;
export const FOLDER_ONLY = /\buse (?:my\s+|the\s+|this\s+)?(.{2,60}?)\s+folder (?:for|when it'?s about|for anything about)\s+(.{2,40}?)\s*[.!]?\s*$/i;
export const FOLDER_ROUTINE = /\b(?:keep|leave)\s+(?:my\s+|the\s+|this\s+)?(.{2,60}?)\s+folder out of (?:routine |my )?(?:briefings?|updates?|reviews?)\b|\b(?:don'?t use|not)\s+(?:my\s+|the\s+|this\s+)?(.{2,60}?)\s+folder in (?:routine |my )?(?:briefings?|updates?)\b/i;
export const FOLDER_LIST = /\b(?:what|which) folders? (?:are you|do you) (?:ignoring|using|skipping)\b|\b(?:show|list) (?:me )?(?:my )?folder rules\b/i;
export const FOLDER_UNDO = /\bstop ignoring (?:my\s+|the\s+)?(.{2,60}?)\s+folder\b|\bremove the (?:rule for (?:my\s+|the\s+)?)?(.{2,60}?)\s+folder rule\b/i;
const isFolderAsk = (t: string) => FOLDER_IGNORE.test(t) || FOLDER_ONLY.test(t) || FOLDER_ROUTINE.test(t) || FOLDER_LIST.test(t) || FOLDER_UNDO.test(t);

export const isInboxAsk = (t: string) => t.length <= 300 && (CHECK_NOW.test(t) || AWAY.test(t) || FORGETTING.test(t) || CHANGED.test(t) || FILTERED.test(t) || WHY.test(t) || UNIGNORE.test(t) || isFolderAsk(t));

type Answer = { text: string; meta: Record<string, unknown> };
const at = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)).replace(/\b(am|pm)\b/, (x) => x.toUpperCase());
const lastReview = (db: DB) => sinceSummary(db, clockIso()).last;
const freshness = (db: DB, tz: string) => {
  const l = lastReview(db);
  return l ? `Email last reviewed ${at(l.at, tz)}${l.missed.length ? ` (not complete: ${l.missed.join("; ")})` : ""}.` : "No email review has run yet.";
};

function findingLine(f: Finding, tz: string): string {
  const src = `“${f.subject}” from ${f.sender}, ${f.account}`;
  const sure = f.confidence === "high" ? "" : f.confidence === "low" ? ", not sure: check it" : ", fairly sure";
  return `• ${reviewHeadline(f)} (${src}${sure})`;
}

export async function inboxChatAnswer(db: DB, text: string, tz: string): Promise<Answer | null> {
  if (isFolderAsk(text)) return folderAnswer(db, text);
  if (CHECK_NOW.test(text)) return checkNow(db, tz);
  if (WHY.test(text)) return whyAnswer(db, tz);
  if (AWAY.test(text) && !CHANGED.test(text)) return awayAnswer(db, tz);
  if (FILTERED.test(text)) return filteredAnswer(db, tz);
  if (FORGETTING.test(text)) return forgettingAnswer(db, tz);
  if (CHANGED.test(text)) return changedAnswer(db, text, tz);
  const m = UNIGNORE.exec(text);
  if (m) return unignore(db, m[1]);
  return null;
}

async function checkNow(db: DB, tz: string): Promise<Answer> {
  if (!usableAccounts(db, "gmail").length) return { text: "Gmail isn't connected, so there's nothing to check. You can connect it under Context → Accounts.", meta: { google: { kind: "notice" } } };
  let r;
  try {
    r = await reviewInbox(db, tz, { maxThreads: MAX_THREADS_ON_REQUEST });
  } catch (e) {
    return { text: `I couldn't review your email just now: ${e instanceof UserFacingError ? e.message : "something went wrong"}. Nothing was changed.`, meta: { google: { kind: "notice" } } };
  }
  const shown = r.findings.filter((f) => f.status !== "dismissed").slice(0, 8);
  const lines = shown.map((f) => findingLine(f, tz));
  const tail = shown.length ? "\n\nEverything I added is marked “from email” on Today and can be kept, finished or dismissed there. Ask “why is this important?” about any of it." : "";
  return {
    text: `${reviewSummary(r)}${lines.length ? `\n\n${lines.join("\n")}` : ""}${tail}`,
    meta: { google: { kind: "inbox_review", findings: shown.map((f) => f.id), fetchedAt: r.at, source: "Gmail (read-only), the last 2 days, new or changed conversations only · nothing in Gmail was changed" } },
  };
}

/** "What came in from email?": everything the reviews organised that you haven't looked at yet. */
function awayAnswer(db: DB, tz: string): Answer {
  const items = listFindings(db, { status: ["new"], limit: 30 });
  if (!items.length) return { text: `Nothing new from email is waiting for you. ${freshness(db, tz)}`, meta: { google: { kind: "notice" } } };
  return {
    text: `From your email, not yet looked at (${items.length}):\n${items.map((f) => findingLine(f, tz)).join("\n")}\n\nKeep, finish or dismiss them on Home. ${freshness(db, tz)}`,
    meta: { google: { kind: "inbox_review", findings: items.map((f) => f.id), source: `Your inbox reviews · ${freshness(db, tz)}` } },
  };
}

function whyAnswer(db: DB, tz: string): Answer {
  const last = recentMessages(db, 6).filter((m) => m.role === "assistant").reverse();
  const ids = last.map((m) => (m.meta as { google?: { findings?: string[] } } | undefined)?.google?.findings).find((x) => x?.length);
  const f = ids?.map((id) => getFinding(db, id)).find((x) => x && x.important) ?? (ids ? getFinding(db, ids[0]) : null);
  if (!f) return { text: "Which item do you mean? Ask me right after I show you something from your email, or open it on Today.", meta: { google: { kind: "notice" } } };
  const parts = [
    `${reviewHeadline(f)}.`,
    f.why ? `Why it matters: ${f.why}.` : "",
    f.evidence ? `The email says: “${f.evidence}”` : "",
    `Source: “${f.subject}” from ${f.sender} (${f.account}), found ${at(f.createdAt, tz)}. ${f.confidence === "high" ? "I'm confident about this." : f.confidence === "low" ? "I'm not sure about this, so please check it." : "I'm fairly sure, but check the date."}`,
    f.kind === "request" ? "It's a request: you haven't agreed to it. Dismiss it on Today if it isn't yours to do." : "",
  ].filter(Boolean);
  return { text: parts.join("\n"), meta: { google: { kind: "inbox_review", findings: [f.id], source: "Your inbox review records" } } };
}

function filteredAnswer(db: DB, tz: string): Answer {
  const rows = filteredRecently(db, 2);
  if (!rows.length) return { text: `I haven't set anything aside in the last 2 days. ${freshness(db, tz)}`, meta: { google: { kind: "notice" } } };
  const groups = new Map<string, typeof rows>();
  for (const r of rows) groups.set(r.reason, [...(groups.get(r.reason) ?? []), r]);
  const out = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([reason, list]) => `${reason[0].toUpperCase()}${reason.slice(1)} (${list.length}):\n${list.slice(0, 5).map((r) => `• ${r.sender}: ${r.subject}`).join("\n")}${list.length > 5 ? `\n• …and ${list.length - 5} more` : ""}`);
  return {
    text: `Set aside as noise in the last 2 days (still in your Gmail, untouched):\n\n${out.join("\n\n")}\n\nIf one of these matters, say “don't ignore <sender>” or “<sender> is important” and I'll read theirs from now on.`,
    meta: { google: { kind: "notice", source: `Inbox reviews · ${freshness(db, tz)}` } },
  };
}

function forgettingAnswer(db: DB, tz: string): Answer {
  const now = localNow(tz);
  const today = now.date;
  const soon = addDays(today, 2);
  const lines: string[] = [];
  const tasks = db.prepare("SELECT id, title, deadline FROM tasks WHERE deleted = 0 AND status != 'done' AND deadline IS NOT NULL AND deadline <= ? ORDER BY deadline LIMIT 12").all(soon) as { id: string; title: string; deadline: string }[];
  for (const t of tasks) lines.push(`• ${t.deadline < today ? "Overdue" : t.deadline === today ? "Due today" : "Due soon"}: ${t.title} (${t.deadline}) · task`);
  const commits = listCommitments(db);
  const taskIds = new Set(tasks.map((t) => t.id));
  for (const c of commits) {
    if (c.taskId && taskIds.has(c.taskId)) continue; // already listed as its task: one responsibility, one line
    if (c.direction === "mine" && c.due && c.due <= soon) lines.push(`• ${commitmentLine(c, today)} · your promise`);
    if (c.direction === "theirs" && c.due && c.due < today) lines.push(`• ${commitmentLine(c, today)} · waiting for: consider a nudge`);
  }
  const open = listFindings(db, { status: ["new"], limit: 40 }).filter((f) => ["request", "decision", "action"].includes(f.kind) && Date.parse(f.createdAt) < currentInstant().getTime() - 20 * 3600e3);
  for (const f of open.slice(0, 5)) {
    const t = f.taskId ? getTask(db, f.taskId) : null;
    if (t && (t.status === "done" || taskIds.has(t.id))) continue;
    lines.push(`• Not looked at yet: ${reviewHeadline(f)} (from email, ${f.account})`);
  }
  const replies = db.prepare("SELECT title FROM responsibilities WHERE status = 'active' AND kind = 'follow_up' AND json_extract(config, '$.mode') = 'my_reply' AND json_extract(config, '$.by') <= ?").all(soon) as { title: string }[];
  for (const r of replies) lines.push(`• ${r.title} · reply reminder`);
  const due = db.prepare("SELECT title FROM reminders WHERE status = 'due' ORDER BY remind_at LIMIT 5").all() as { title: string }[];
  for (const r of due) lines.push(`• Reminder you haven't cleared: ${r.title}`);
  const src = `From your tasks, commitments, reminders and inbox reviews · ${freshness(db, tz)}`;
  if (!lines.length) return { text: `Nothing looks forgotten: no overdue tasks or promises, nothing due in the next two days, and no request from email waiting on you. ${freshness(db, tz)}`, meta: { google: { kind: "notice", source: src } } };
  return { text: `Here's what might be slipping:\n${lines.slice(0, 14).join("\n")}\n\n${src}`, meta: { google: { kind: "notice", source: src } } };
}

function changedAnswer(db: DB, text: string, tz: string): Answer {
  const hours = /\bthis morning\b/i.test(text) ? Math.max(1, Number(localNow(tz).time.slice(0, 2)) - 6) : /\blast week|this week\b/i.test(text) ? 168 : 24;
  const since = new Date(currentInstant().getTime() - hours * 3600e3).toISOString();
  const out: string[] = [];
  const f = listFindings(db, { status: ["new", "kept", "done"], since, limit: 30 }).filter((x) => Date.parse(x.createdAt) >= Date.parse(since));
  if (f.length) out.push(`From your email:\n${f.slice(0, 8).map((x) => findingLine(x, tz)).join("\n")}`);
  const done = db.prepare("SELECT title FROM tasks WHERE deleted = 0 AND status = 'done' AND completed_at >= ? ORDER BY completed_at DESC LIMIT 8").all(since) as { title: string }[];
  if (done.length) out.push(`Finished:\n${done.map((t) => `• ${t.title}`).join("\n")}`);
  const added = db.prepare("SELECT title, source FROM tasks WHERE deleted = 0 AND created_at >= ? ORDER BY created_at DESC LIMIT 8").all(since) as { title: string; source: string }[];
  if (added.length) out.push(`New tasks:\n${added.map((t) => `• ${t.title}${t.source === "nikki" ? " (added by Nikki)" : ""}`).join("\n")}`);
  const closed = db.prepare("SELECT * FROM commitments WHERE status != 'open' AND done_at >= ? LIMIT 8").all(since) as { what: string; who: string; direction: string; status: string }[];
  if (closed.length) out.push(`Promises closed:\n${closed.map((c) => `• ${c.direction === "mine" ? `You → ${c.who || "someone"}` : `${c.who || "Someone"} → you`}: ${c.what} (${c.status === "done" ? "done" : "dropped"})`).join("\n")}`);
  const label = hours === 24 ? "since this time yesterday" : hours === 168 ? "in the last week" : "since this morning";
  const src = `From your tasks, commitments and inbox reviews · ${freshness(db, tz)} Calendar changes show in your briefing.`;
  if (!out.length) return { text: `Nothing has changed ${label}. ${freshness(db, tz)}`, meta: { google: { kind: "notice", source: src } } };
  return { text: `What changed ${label}:\n\n${out.join("\n\n")}\n\n${src}`, meta: { google: { kind: "notice", source: src } } };
}

function unignore(db: DB, raw: string): Answer {
  const want = raw.replace(/^(?:my|the|emails? from|mail from)\s+/i, "").replace(/\s+(?:emails?|mail|any more|anymore)$/i, "").trim().toLowerCase();
  const hits = listPreferences(db).filter((p) => p.kind === "ignore" && (p.value.includes(want) || want.includes(p.value.replace(/^@/, ""))));
  for (const p of hits) removePreference(db, p.id);
  if (hits.length) return { text: `Done. I'm no longer ignoring ${hits.map((p) => p.value).join(", ")}: their emails will be read at the next review. You can see your sender settings under Email → Senders.`, meta: { kind: "notice" } };
  return { text: `I'm not ignoring “${want}”. Notices from banks, payments, security, bookings, travel and official bodies are always kept, even when they come from no-reply addresses. To make sure, say “${want} is important”.`, meta: { kind: "notice" } };
}

// ---------- Drive folder rules ----------

async function folderAnswer(db: DB, text: string): Promise<Answer> {
  const accounts = usableAccounts(db, "drive");
  const note = (t: string) => ({ text: t, meta: { kind: "notice" } });
  if (FOLDER_LIST.test(text)) {
    const rules = listRules(db);
    return note(rules.length ? `Your folder rules:\n${rules.map((r) => `• ${ruleLine(r, accounts)}`).join("\n")}\n\nThese only limit what Nikki uses; Google's permission stays read-only. Say “stop ignoring the X folder” to remove one.` : "You have no folder rules. You can say “ignore my Personal folder”, “use the Revivo folder for Revivo” or “keep the Family folder out of briefings”.");
  }
  const undo = FOLDER_UNDO.exec(text);
  if (undo) {
    const want = (undo[1] ?? undo[2] ?? "").toLowerCase().trim();
    const hit = listRules(db).filter((r) => r.folderName.toLowerCase().includes(want));
    if (!hit.length) return note(`I don't have a rule for a folder called “${want}”. Ask “what folders are you ignoring?” to see them.`);
    for (const r of hit) removeDriveRule(db, r.id);
    return note(`Done. Removed: ${hit.map((r) => ruleLine(r, accounts)).join("; ")}.`);
  }
  if (!accounts.length) return note("Nikki can't read Google Drive yet, so there's nothing to limit. Allow it under Context → Accounts (“Allow Drive”) first.");
  const only = FOLDER_ONLY.exec(text);
  const routine = FOLDER_ROUTINE.exec(text);
  const ignore = FOLDER_IGNORE.exec(text);
  const kind: RuleKind = only ? "only_for" : routine ? "no_routine" : "ignore";
  const name = (only?.[1] ?? routine?.[1] ?? routine?.[2] ?? ignore?.[1] ?? "").trim();
  const topic = only ? only[2].replace(/^(?:the|my)\s+/i, "").trim() : null;
  const found: { acc: (typeof accounts)[number]; id: string; title: string }[] = [];
  const missed: string[] = [];
  for (const acc of accounts) {
    try {
      for (const f of await findFolders(db, acc, name)) found.push({ acc, ...f });
    } catch {
      missed.push(accountName(acc));
    }
  }
  const exact = found.filter((f) => f.title.toLowerCase() === name.toLowerCase());
  const pick = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : null;
  if (!pick) {
    if (!found.length) return note(`I couldn't find a folder called “${name}” in Google Drive${missed.length ? ` (I couldn't search ${missed.join(" and ")} this time)` : ""}. Check its exact name.`);
    return note(`Several folders match “${name}”: ${found.slice(0, 6).map((f) => `“${f.title}” (${accountName(f.acc)})`).join(", ")}. Tell me the exact name.`);
  }
  try {
    const r = await addRule(db, pick.acc, { id: pick.id, title: pick.title }, kind, topic);
    const inside = r.tree.length > 1 ? ` (and the ${r.tree.length - 1} folder${r.tree.length === 2 ? "" : "s"} inside it)` : "";
    return note(`Done. ${ruleLine(r, accounts)}${kind === "ignore" ? inside : ""}. This only limits what Nikki uses; it doesn't change anything in Drive or Google's permission. Say “what folders are you ignoring?” to see your rules.`);
  } catch (e) {
    return note(`I couldn't save that rule: ${e instanceof UserFacingError ? e.message : "Google Drive didn't answer"}.`);
  }
}
