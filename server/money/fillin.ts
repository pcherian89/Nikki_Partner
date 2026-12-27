import type { DB } from "../db.js";
import type { FillInKind } from "../../shared/types.js";
import { finishTask } from "../timer.js";
import { setMilestone } from "./health.js";

/**
 * Tasks that take your answer right on the task (27 Dec, Pothen: "i should be able to write in all the balances for
 * all 3 cards and it should update my balance"). A task whose words ask for facts Nikki keeps (card balances and APRs,
 * today's bank balance, the bank's reply about the EMI pause) gets a Fill in button. Saving the form writes those facts
 * into the money record, ticks the matching goal step and, if you say so, marks the task done, all in one go.
 */

export function fillInKind(title: string): FillInKind | null {
  const t = title.toLowerCase();
  if (/\bcards?\b[^.;]*\b(?:balances?|aprs?|statements?|register|due dates?|minimums?)\b|\baprs?\b/.test(t)) return "cards";
  if (/\bmoratorium\b|\bemi (?:relief|pause|holiday)\b|\bnext emi date\b|\bbank'?s? (?:reply|answer|written terms)\b/.test(t)) return "bank";
  if (/\b(?:bank )?balance\b/.test(t) && !/\bcard\b/.test(t)) return "balance";
  return null;
}

/** Open tasks on the list now or in the next two weeks that take an answer. */
export function listFillIns(db: DB, today: string): { taskId: string; kind: FillInKind }[] {
  const until = new Date(`${today}T00:00:00Z`);
  until.setUTCDate(until.getUTCDate() + 14);
  const rows = db
    .prepare("SELECT id, title FROM tasks WHERE deleted = 0 AND status = 'open' AND (planned_date IS NULL OR planned_date <= ?) ORDER BY created_at")
    .all(until.toISOString().slice(0, 10)) as { id: string; title: string }[];
  const out: { taskId: string; kind: FillInKind }[] = [];
  for (const r of rows) {
    const kind = fillInKind(r.title);
    if (kind) out.push({ taskId: r.id, kind });
  }
  return out;
}

/** The goal step that matches what you just filled in (e.g. "Card register"), marked verified. */
export function verifyMatchingMilestone(db: DB, kind: FillInKind, today: string, note: string): string | null {
  const re = kind === "cards" ? /card (?:register|statements?|balances?)/i : kind === "bank" ? /written|terms|moratorium|relief/i : null;
  if (!re) return null;
  const rows = db.prepare("SELECT id, contract FROM fin_goals ORDER BY position").all() as { id: string; contract: string }[];
  for (const g of rows) {
    const ms = (JSON.parse(g.contract) as { metric_contracts?: { milestone_id: string; metric: string; unit?: string }[] }).metric_contracts ?? [];
    const m = ms.find((x) => re.test(x.metric) && (x.unit ?? "verified") === "verified");
    if (m) {
      setMilestone(db, g.id, m.milestone_id, { verified: true }, today, note);
      return m.milestone_id;
    }
  }
  return null;
}

/** After a fill-in is saved: the task done (when you said so) and the goal step verified. */
export function completeFillIn(db: DB, taskId: string | null, kind: FillInKind, markDone: boolean, today: string): { taskDone: boolean; milestone: string | null } {
  let taskDone = false;
  if (taskId && markDone) {
    const open = db.prepare("SELECT 1 FROM tasks WHERE id = ? AND deleted = 0 AND status = 'open'").get(taskId);
    if (open) {
      finishTask(db, taskId);
      taskDone = true;
    }
  }
  // The bank's answer verifies the "written terms" step only when it is in writing, which the relief route decides.
  const milestone = kind === "cards" ? verifyMatchingMilestone(db, kind, today, "From the card register you filled in.") : null;
  return { taskDone, milestone };
}
