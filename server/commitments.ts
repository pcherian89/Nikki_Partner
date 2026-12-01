import { clockIso, getTask, newId, updateTask, type DB } from "./db.js";
import { UserFacingError } from "./errors.js";
import { addDays, weekdayOf } from "./time.js";
import { logActivity } from "./system/activity.js";

/**
 * Commitments both ways (Release 2): what you owe people, and what people owe you.
 *
 * Added in conversation ("I promised Asha the headcount by Thursday", "Ravi owes me the deck by Friday") after you
 * confirm, or on Today. Briefings list the ones due soon; when one passes its date, Nikki tells you once. Nothing is
 * sent to anyone: following up stays your decision.
 */

export type Direction = "mine" | "theirs";
export interface Commitment {
  id: string;
  direction: Direction;
  what: string;
  who: string;
  due: string | null;
  status: "open" | "done" | "dropped";
  source: "chat" | "email" | "manual";
  link: string | null;
  createdAt: string;
  doneAt: string | null;
  /** The task this promise belongs to (one responsibility): finishing the task closes it, a new deadline moves it. */
  taskId: string | null;
}

type Row = { id: string; direction: Direction; what: string; who: string; due: string | null; status: Commitment["status"]; source: Commitment["source"]; link: string | null; created_at: string; done_at: string | null; task_id?: string | null };
const toC = (r: Row): Commitment => ({ id: r.id, direction: r.direction, what: r.what, who: r.who, due: r.due, status: r.status, source: r.source, link: r.link, createdAt: r.created_at, doneAt: r.done_at, taskId: r.task_id ?? null });

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function addCommitment(db: DB, c: { direction: Direction; what: string; who?: string; due?: string | null; source?: Commitment["source"]; link?: string | null; taskId?: string | null }): Commitment {
  const what = c.what.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!what) throw new UserFacingError("Say what the commitment is.", 400, "commitment_empty");
  if (c.direction !== "mine" && c.direction !== "theirs") throw new UserFacingError("A commitment is either yours or someone else's.", 400, "commitment_direction");
  const due = c.due && ISO.test(c.due) ? c.due : null;
  // The same open commitment is never tracked twice: a repeat only updates its date.
  const same = findSameCommitment(db, c.direction, what, c.who ?? "");
  if (same) {
    if (due && due !== same.due) editCommitment(db, same.id, { due });
    if (c.taskId && !same.taskId) linkCommitmentToTask(db, same.id, c.taskId);
    return getCommitment(db, same.id)!;
  }
  const id = newId("cmt");
  const now = clockIso();
  db.prepare("INSERT INTO commitments (id, direction, what, who, due, status, source, link, created_at, updated_at, task_id) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)").run(
    id,
    c.direction,
    what,
    (c.who ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    due,
    c.source ?? "chat",
    c.link ?? null,
    now,
    now,
    c.taskId ?? null,
  );
  logActivity(db, "user", "commitment.added", id, { direction: c.direction });
  return getCommitment(db, id)!;
}

const norm = (t: string) => t.toLowerCase().replace(/\b(?:the|a|an|my|our|his|her|their)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

/** An open commitment with the same direction, person and wording, if one exists. */
export function findSameCommitment(db: DB, direction: Direction, what: string, who: string): Commitment | null {
  const w = norm(what);
  const p = norm(who);
  return listCommitments(db).find((x) => x.status === "open" && x.direction === direction && norm(x.who) === p && norm(x.what) === w) ?? null;
}

export function linkCommitmentToTask(db: DB, id: string, taskId: string | null) {
  db.prepare("UPDATE commitments SET task_id = ?, updated_at = ? WHERE id = ?").run(taskId, clockIso(), id);
}

export const getCommitment = (db: DB, id: string) => {
  const r = db.prepare("SELECT * FROM commitments WHERE id = ?").get(id) as Row | undefined;
  return r ? toC(r) : null;
};

export function listCommitments(db: DB, o: { includeClosed?: boolean } = {}): Commitment[] {
  const order = "ORDER BY status != 'open', due IS NULL, due, created_at";
  const rows = o.includeClosed
    ? (db.prepare(`SELECT * FROM commitments WHERE status = 'open' OR updated_at >= ? ${order}`).all(new Date(Date.parse(clockIso()) - 7 * 864e5).toISOString()) as Row[])
    : (db.prepare(`SELECT * FROM commitments WHERE status = 'open' ${order}`).all() as Row[]);
  return rows.map(toC);
}
export const openCommitments = (db: DB) => listCommitments(db);

export function setCommitmentStatus(db: DB, id: string, status: "open" | "done" | "dropped"): Commitment {
  const c = getCommitment(db, id);
  if (!c) throw new UserFacingError("That commitment no longer exists.", 404, "commitment_missing");
  db.prepare("UPDATE commitments SET status = ?, done_at = ?, updated_at = ? WHERE id = ?").run(status, status === "open" ? null : clockIso(), clockIso(), id);
  // One responsibility: keeping your promise finishes its task too (and so its reminders), and the reverse.
  if (c.direction === "mine" && c.taskId) {
    const t = getTask(db, c.taskId);
    if (t && status === "done" && t.status !== "done") updateTask(db, t.id, { status: "done" });
    if (t && status === "open" && t.status === "done") updateTask(db, t.id, { status: "open" });
  }
  logActivity(db, "user", `commitment.${status}`, id, {});
  return getCommitment(db, id)!;
}

export function editCommitment(db: DB, id: string, patch: { what?: string; who?: string; due?: string | null }): Commitment {
  const c = getCommitment(db, id);
  if (!c) throw new UserFacingError("That commitment no longer exists.", 404, "commitment_missing");
  const what = patch.what !== undefined ? patch.what.replace(/\s+/g, " ").trim().slice(0, 200) || c.what : c.what;
  const who = patch.who !== undefined ? patch.who.trim().slice(0, 80) : c.who;
  const due = patch.due === undefined ? c.due : patch.due && ISO.test(patch.due) ? patch.due : null;
  db.prepare("UPDATE commitments SET what = ?, who = ?, due = ?, updated_at = ? WHERE id = ?").run(what, who, due, clockIso(), id);
  return getCommitment(db, id)!;
}

export const deleteCommitment = (db: DB, id: string) => db.prepare("DELETE FROM commitments WHERE id = ?").run(id).changes > 0;

const dayWord = (d: string, today: string) => (d === today ? "today" : d === addDays(today, 1) ? "tomorrow" : d < today ? `${weekdayOf(d)} ${Number(d.slice(8))} (overdue)` : `${weekdayOf(d)} ${Number(d.slice(8))}`);

/** "You owe Asha: the headcount, due Thursday 3" / "Ravi owes you: the deck, due today". */
export function commitmentLine(c: Commitment, today: string): string {
  const due = c.due ? `, due ${dayWord(c.due, today)}` : "";
  return c.direction === "mine" ? `You owe ${c.who || "someone"}: ${c.what}${due}` : `${c.who || "Someone"} owes you: ${c.what}${due}`;
}
