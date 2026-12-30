import { clockIso, createTask, getSetting, getTask, setSetting, updateTask, type DB } from "../db.js";
import { setItemArea } from "../areas.js";
import { createReminder } from "../reminders.js";
import { suggestReminderTime } from "../autoRemind.js";
import { rupees } from "./amount.js";
import { addDaysIso } from "./calc.js";
import { getMoratorium, listOccurrences, markBillPaid, undoEntry } from "./ledger.js";

/**
 * Bills you pay become tasks with a reminder (22 Dec, Pothen: a card due date should be a reminder and a task).
 * Two days before a bill is due, "Pay <bill> (₹amount) by <date>" goes on Today with Nikki's reminder that day.
 * Ticking the task marks the bill paid (your cash goes down); saying "Yes, paid" to the bill ticks the task. One bill,
 * one task, one reminder: never made twice, and a task you delete isn't put back.
 */
export const BILL_LEAD_DAYS = 2;
const KEY = "bill_tasks";
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

function readMap(db: DB): Record<string, string> {
  try {
    return JSON.parse(getSetting(db, KEY) ?? "{}");
  } catch {
    return {};
  }
}

export function syncBillTasks(db: DB, today: string, tz: string): number {
  const map = readMap(db);
  const relief = getMoratorium(db);
  let made = 0;
  for (const b of listOccurrences(db)) {
    if (b.direction !== "out" || b.status !== "open" || !b.dueDate || b.dueDate < today || b.dueDate > addDaysIso(today, BILL_LEAD_DAYS)) continue;
    if (map[b.id]) continue;
    // The loan EMI only once the bank has refused the pause (otherwise it isn't something to pay yet).
    if (b.condition === "moratorium" && relief.status !== "denied") continue;
    const left = b.amount === null ? null : b.amount - b.paid;
    if (left !== null && left <= 0) continue;
    const title = `Pay ${b.title}${left ? ` (${rupees(left)})` : ""} by ${day(b.dueDate)}`;
    const task = createTask(db, {
      title,
      type: "action",
      status: "open",
      priority: "high",
      plannedDate: today,
      deadline: b.dueDate,
      notes: "Added by Nikki from your bills. Tick it when it's paid: Nikki marks the bill paid and lowers your cash.",
      source: "nikki",
    } as never);
    setItemArea(db, `task:${task.id}`, "personal");
    const when = suggestReminderTime(db, tz, today) ?? (b.dueDate > today ? { date: b.dueDate, time: "09:00" } : null);
    if (when) {
      try {
        createReminder(db, { title, taskId: task.id, when, source: "nikki" }, tz);
      } catch {
        /* no time left today: the task itself is on Today */
      }
    }
    map[b.id] = task.id;
    made++;
  }
  if (made) setSetting(db, KEY, JSON.stringify(map));
  return made;
}

/**
 * Keeps each bill and its task in step, both ways: task ticked → bill paid; bill marked paid → task ticked; and a task
 * you untick after it paid the bill puts the bill back to unpaid (27 Dec: before, Nikki ticked it again and you could
 * never reopen it).
 */
/** A payment you took back (Undo) left its bill due again: its "Pay …" task, ticked by that payment, opens again too. */
export function reopenBillTask(db: DB, billId: string): void {
  const taskId = readMap(db)[billId];
  const bill = db.prepare("SELECT status FROM fin_due WHERE id = ?").get(billId) as { status: string } | undefined;
  const task = taskId ? getTask(db, taskId) : null;
  if (bill?.status === "open" && task?.status === "done" && !readPaidByTask(db)[billId]) updateTask(db, taskId, { status: "open" });
}

export function settleBillTasks(db: DB, today: string): void {
  const map = readMap(db);
  const byTask = readPaidByTask(db);
  let changed = false;
  for (const [billId, taskId] of Object.entries(map)) {
    const bill = db.prepare("SELECT status FROM fin_due WHERE id = ?").get(billId) as { status: string } | undefined;
    const task = getTask(db, taskId);
    if (!bill || !task) continue;
    if (task.status === "done" && bill.status === "open") {
      markBillPaid(db, billId, today);
      byTask[billId] = true;
      changed = true;
    } else if (bill.status === "paid" && task.status !== "done") {
      if (byTask[billId]) {
        // You reopened the task: the payment it recorded is taken back, so the bill counts as due again.
        const entries = db.prepare("SELECT id FROM fin_entries WHERE due_id = ? AND status = 'active' AND kind = 'debt_payment'").all(billId) as { id: string }[];
        if (entries.length) for (const e of entries) undoEntry(db, e.id);
        else db.prepare("UPDATE fin_due SET paid_paise = 0, status = 'open', updated_at = ? WHERE id = ?").run(clockIso(), billId);
        delete byTask[billId];
        changed = true;
      } else updateTask(db, taskId, { status: "done" });
    }
  }
  if (changed) setSetting(db, PAID_BY_TASK, JSON.stringify(byTask));
}

const PAID_BY_TASK = "bill_paid_by_task";
function readPaidByTask(db: DB): Record<string, boolean> {
  try {
    return JSON.parse(getSetting(db, PAID_BY_TASK) || "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}
