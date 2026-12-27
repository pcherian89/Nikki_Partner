import type { ProjectMeasure } from "../shared/types.js";
import { clockIso, DB, newId } from "./db.js";
import { UserFacingError } from "./errors.js";
import { isValidDate } from "./time.js";

/**
 * The numbers that show a plan is working (27 Dec, "one plan page for every plan"): Nikki proposes them with the plan
 * ("Longest run, km, target 21.1"), and you report values in chat ("ran 6 km today") or on the plan's page. The
 * latest value is the reading; progress runs from the first value (or the stated start) to the target. Code does
 * the arithmetic; the AI only names the measure and passes the number you said.
 */
type Row = { id: string; project_id: string; name: string; unit: string; target: number | null; start_value: number | null; position: number };

export function addMeasure(db: DB, projectId: string, m: { name: string; unit?: string; target?: number | null; start?: number | null }): ProjectMeasure {
  const name = m.name.trim().slice(0, 80);
  if (!name) throw new UserFacingError("Give the number a name, like “Longest run”.");
  const dup = db.prepare("SELECT id FROM project_measures WHERE project_id = ? AND lower(name) = lower(?)").get(projectId, name) as { id: string } | undefined;
  if (dup) return listMeasures(db, projectId).find((x) => x.id === dup.id)!;
  const pos = (db.prepare("SELECT COALESCE(MAX(position), -1) AS p FROM project_measures WHERE project_id = ?").get(projectId) as { p: number }).p + 1;
  const id = newId("pm");
  db.prepare("INSERT INTO project_measures (id, project_id, name, unit, target, start_value, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    projectId,
    name,
    (m.unit ?? "").trim().slice(0, 20),
    Number.isFinite(m.target as number) ? m.target : null,
    Number.isFinite(m.start as number) ? m.start : null,
    pos,
    clockIso(),
  );
  return listMeasures(db, projectId).find((x) => x.id === id)!;
}

export function removeMeasure(db: DB, id: string) {
  db.prepare("DELETE FROM measure_values WHERE measure_id = ?").run(id);
  db.prepare("DELETE FROM project_measures WHERE id = ?").run(id);
}

/** Saves a reading. Returns the value's id (for Undo) and the measure as it now stands. */
export function logMeasure(db: DB, measureId: string, value: number, date: string, note = ""): { valueId: string; measure: ProjectMeasure } {
  const m = db.prepare("SELECT * FROM project_measures WHERE id = ?").get(measureId) as Row | undefined;
  if (!m) throw new UserFacingError("That number isn't tracked any more.", 404, "not_found");
  if (!Number.isFinite(value)) throw new UserFacingError("That isn't a number.");
  if (!isValidDate(date)) throw new UserFacingError("That date isn't valid.");
  const valueId = newId("mv");
  db.prepare("INSERT INTO measure_values (id, measure_id, value, date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(valueId, measureId, value, date, note.slice(0, 200), clockIso());
  return { valueId, measure: listMeasures(db, m.project_id).find((x) => x.id === measureId)! };
}

export function unlogMeasure(db: DB, valueId: string) {
  db.prepare("DELETE FROM measure_values WHERE id = ?").run(valueId);
}

export function listMeasures(db: DB, projectId: string): ProjectMeasure[] {
  const rows = db.prepare("SELECT * FROM project_measures WHERE project_id = ? ORDER BY position").all(projectId) as Row[];
  return rows.map((r) => {
    const vals = db.prepare("SELECT value, date FROM measure_values WHERE measure_id = ? ORDER BY date, created_at").all(r.id) as { value: number; date: string }[];
    const latest = vals.at(-1) ?? null;
    const start = r.start_value ?? vals[0]?.value ?? null;
    let pct: number | null = null;
    if (r.target !== null && latest && start !== null && r.target !== start) pct = Math.max(0, Math.min(100, Math.round(((latest.value - start) / (r.target - start)) * 100)));
    else if (r.target !== null && latest && r.target === start) pct = latest.value === r.target ? 100 : 0;
    return { id: r.id, name: r.name, unit: r.unit, target: r.target, start, latest: latest?.value ?? null, latestDate: latest?.date ?? null, count: vals.length, pct, history: vals.slice(-12) };
  });
}

/** "6 km", "21.1", "68.5kg" → 6, 21.1, 68.5. */
export function numberIn(text: string): number | null {
  const m = text.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}
