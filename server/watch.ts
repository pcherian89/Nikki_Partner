import type { DB } from "./db.js";
import { listTasks } from "./db.js";
import { moneyState } from "./money/summary.js";
import { listProjects } from "./projects.js";

/**
 * The Watchman (27 Dec, "one brain, six skills"): what is slipping today, in at most three plain lines, written by
 * code. Plan steps that keep moving, milestones past their date, follow-ups due, and a balance too old to trust.
 * Read by the chat (nikki_knows.watch), the morning briefing and the morning money note, so all three say the same.
 */
export function watchLines(db: DB, today: string): string[] {
  const out: string[] = [];
  const projects = new Map(listProjects(db).filter((p) => p.status === "active").map((p) => [p.id, p]));
  try {
    const m = moneyState(db, today);
    if (m.active && m.cash && m.cash.ageDays > 3) out.push(`Your balance is ${m.cash.ageDays} days old. Tell me today's so the money numbers are right.`);
  } catch {
    /* money not set up */
  }
  const late = [...projects.values()].flatMap((p) => p.milestones.filter((ms) => ms.status === "open" && ms.targetDate && ms.targetDate < today).map((ms) => ({ p, ms })));
  if (late.length) out.push(`${late[0].p.title}: “${late[0].ms.title}” was due ${late[0].ms.targetDate}. Move the date or ask me for a new plan.${late.length > 1 ? ` (${late.length - 1} more late)` : ""}`);
  const slipping = listTasks(db).filter((t) => t.status === "open" && t.projectId && projects.has(t.projectId) && t.rolloverCount >= 2);
  if (slipping.length) out.push(`“${slipping[0].title}” has moved ${slipping[0].rolloverCount} times. Break it down, give it a fixed time, or drop it?`);
  try {
    const due = db
      .prepare("SELECT what, who, direction FROM commitments WHERE status = 'open' AND due IS NOT NULL AND due <= ? ORDER BY due LIMIT 5")
      .all(today) as { what: string; who: string; direction: string }[];
    if (due.length) {
      const d = due[0];
      out.push(d.direction === "in" ? `Follow up with ${d.who || "them"}: “${d.what.slice(0, 80)}” was due by now.` : `You promised ${d.who || "someone"}: “${d.what.slice(0, 80)}” is due.`);
    }
  } catch {
    /* no promises table in this workspace */
  }
  return out.slice(0, 3);
}
