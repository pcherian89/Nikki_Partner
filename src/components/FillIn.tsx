import { useState } from "react";
import type { AppState, FillInKind, Task } from "../../shared/types";
import type { AppActions } from "../App";
import { FormSheet } from "./TaskList";
import { rupees, typedRupees } from "../money";

/**
 * Fill in: a task that asks for facts Nikki keeps takes the answer right there (27 Dec, Pothen). Saving writes the facts
 * into the money record, ticks the matching plan step and, unless you untick the box, marks the task done.
 */

type Row = { name: string; owed: string; apr: string; minimum: string; dueDay: string };

const fromPaise = (p: number | null) => (p === null ? "" : String(Math.round(p / 100)));

export function fillInFor(state: AppState, taskId: string): FillInKind | null {
  return state.money?.fillIns?.find((f) => f.taskId === taskId)?.kind ?? null;
}

export function FillInSheet({ task, kind, state, actions, onClose }: { task: Task | null; kind: FillInKind; state: AppState; actions: AppActions; onClose: () => void }) {
  const known = state.money?.cards ?? [];
  const [rows, setRows] = useState<Row[]>(
    known.length
      ? known.map((c) => ({ name: c.name, owed: fromPaise(c.owed), apr: c.apr === null ? "" : String(c.apr), minimum: fromPaise(c.minimum), dueDay: c.dueDay ? String(c.dueDay) : "" }))
      : [0, 1, 2].map(() => ({ name: "", owed: "", apr: "", minimum: "", dueDay: "" })),
  );
  const [balance, setBalance] = useState("");
  const [markDone, setMarkDone] = useState(!!task);
  const [busy, setBusy] = useState(false);
  const set = (i: number, k: keyof Row, v: string) => setRows((r) => r.map((x, j) => (j === i ? { ...x, [k]: v } : x)));

  const finish = async (ok: boolean, done: string) => {
    if (!ok) return;
    await actions.mutate("GET", "/api/state");
    actions.toast({ text: done });
    onClose();
  };

  const saveCards = async () => {
    const cards = [];
    for (const r of rows) {
      if (!r.name.trim()) continue;
      const owed = r.owed.trim() ? typedRupees(r.owed) : null;
      const minimum = r.minimum.trim() ? typedRupees(r.minimum) : null;
      const apr = r.apr.trim() ? Number(r.apr.replace("%", "")) : null;
      const dueDay = r.dueDay.trim() ? Number(r.dueDay) : null;
      if ((r.owed.trim() && !owed) || (r.minimum.trim() && !minimum)) return actions.toast({ text: `Check the amounts for ${r.name}, for example 45,000.`, tone: "error" });
      if (apr !== null && !(apr >= 0 && apr <= 100)) return actions.toast({ text: `The APR for ${r.name} should be a percentage, like 42.`, tone: "error" });
      if (dueDay !== null && !(Number.isInteger(dueDay) && dueDay >= 1 && dueDay <= 31)) return actions.toast({ text: `The due day for ${r.name} should be 1 to 31.`, tone: "error" });
      cards.push({ name: r.name.trim(), owed, apr, minimum, dueDay });
    }
    if (!cards.length) return actions.toast({ text: "Add at least one card's name.", tone: "error" });
    setBusy(true);
    try {
      await finish(await actions.mutate("POST", "/api/money/cards", { cards, taskId: task?.id ?? null, markDone }), markDone ? "Cards saved, money updated, task done." : "Cards saved and your money updated.");
    } finally {
      setBusy(false);
    }
  };

  const saveBalance = async () => {
    const n = typedRupees(balance);
    if (!n) return actions.toast({ text: "Type the amount, for example 80,000.", tone: "error" });
    setBusy(true);
    try {
      const ok = await actions.mutate("POST", "/api/money/balance", { amount: n });
      if (ok && markDone && task) await actions.mutate("POST", "/api/money/fill-in/done", { taskId: task.id, kind: "balance", markDone: true });
      await finish(ok, "Balance saved. Your numbers are updated.");
    } finally {
      setBusy(false);
    }
  };

  const bank = async (body: Record<string, unknown>, closes: boolean, done: string) => {
    setBusy(true);
    try {
      const ok = await actions.mutate("POST", "/api/money/relief", body);
      if (ok && closes && markDone && task) await actions.mutate("POST", "/api/money/fill-in/done", { taskId: task.id, kind: "bank", markDone: true });
      await finish(ok, done);
    } finally {
      setBusy(false);
    }
  };

  const doneBox = task && (
    <label className="row gap center-y small fill-in-done">
      <input type="checkbox" checked={markDone} onChange={(e) => setMarkDone(e.target.checked)} />
      Also mark “{task.title.length > 60 ? `${task.title.slice(0, 57)}…` : task.title}” done
    </label>
  );

  return (
    <FormSheet title={kind === "cards" ? "Your cards" : kind === "balance" ? "Today's bank balance" : "The bank's answer"} onClose={onClose}>
      {kind === "cards" && (
        <div className="fill-in">
          <p className="muted small">What you owe on each card is debt, never counted as cash. Leave a box empty if you don't know it yet. Use the bank's name, like “SBI”, never the card number. You can also just tell Nikki, like “I owe SBI 40,000, minimum 2,000”.</p>
          {rows.map((r, i) => (
            <fieldset key={i} className="fill-in-card">
              <legend className="sr-only">Card {i + 1}</legend>
              <label className="fill-in-field"><span className="tiny muted">Bank</span><input className="input" placeholder="e.g. SBI" value={r.name} onChange={(e) => set(i, "name", e.target.value)} /></label>
              <label className="fill-in-field"><span className="tiny muted">Total you owe (₹)</span><input className="input" inputMode="decimal" placeholder="e.g. 40,000" value={r.owed} onChange={(e) => set(i, "owed", e.target.value)} /></label>
              <label className="fill-in-field"><span className="tiny muted">Minimum to pay (₹)</span><input className="input" inputMode="decimal" placeholder="e.g. 2,000" value={r.minimum} onChange={(e) => set(i, "minimum", e.target.value)} /></label>
              <label className="fill-in-field"><span className="tiny muted">Due on day</span><input className="input" inputMode="numeric" placeholder="e.g. 10" value={r.dueDay} onChange={(e) => set(i, "dueDay", e.target.value)} /></label>
            </fieldset>
          ))}
          <button type="button" className="link small" onClick={() => setRows((r) => [...r, { name: "", owed: "", apr: "", minimum: "", dueDay: "" }])}>+ Another card</button>
          {doneBox}
          <div className="row gap">
            <button className="btn primary" disabled={busy} onClick={() => void saveCards()}>Save cards</button>
            <button className="btn ghost" onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {kind === "balance" && (
        <div className="fill-in">
          <p className="muted small">The total in your bank accounts today. Nikki works out what's spare and your daily limit from it.{state.money?.cash ? ` Last time: ${rupees(state.money.cash.amount)}.` : ""}</p>
          <input className="input" inputMode="decimal" placeholder="₹ in your bank today" value={balance} onChange={(e) => setBalance(e.target.value)} aria-label="Bank balance today in rupees" />
          {doneBox}
          <div className="row gap">
            <button className="btn primary" disabled={busy || !balance.trim()} onClick={() => void saveBalance()}>Save</button>
            <button className="btn ghost" onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {kind === "bank" && (
        <div className="fill-in">
          <p className="muted small">What has the bank said about pausing your education loan EMI? The task is done once the answer is final (approved in writing, or refused).</p>
          {doneBox}
          <div className="row gap wrap">
            <button className="btn small" disabled={busy} onClick={() => void bank({ status: "approved", written: true }, true, "Noted: approved in writing. The EMI is left out while it holds.")}>Approved, in writing</button>
            <button className="btn small ghost" disabled={busy} onClick={() => void bank({ status: "approved", written: false }, false, "Noted. Nikki will ask in 3 days whether it has come in writing.")}>Approved, not in writing</button>
            <button className="btn small ghost" disabled={busy} onClick={() => void bank({ status: "pending" }, false, "Noted: still waiting. Nikki will ask again in 3 days.")}>Still waiting</button>
            <button className="btn small ghost" disabled={busy} onClick={() => void bank({ status: "denied" }, true, "Noted: refused. The full EMI now counts in your numbers.")}>Refused</button>
          </div>
        </div>
      )}
    </FormSheet>
  );
}

/** The card register from the Money page, with no task attached. */
export function CardsSheet({ state, actions, onClose }: { state: AppState; actions: AppActions; onClose: () => void }) {
  return <FillInSheet task={null} kind="cards" state={state} actions={actions} onClose={onClose} />;
}
