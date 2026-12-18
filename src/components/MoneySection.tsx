import { useState } from "react";
import type { AppState, MoneyAsk } from "../../shared/types";
import type { AppActions } from "../App";
import { dayWord, monthWord, rupees, STATUS_WORD, typedRupees } from "../money";

/**
 * Home's Money section: where your money stands now, what's safe to spend, the next bills, this month against the plan,
 * and how each goal is doing. Every figure comes from Nikki's calculator on the server. Nikki's one most useful
 * question sits at the bottom with a way to answer it right there. Tap "Open Money" for the full page.
 */
export function MoneySection({ state, actions, onOpen }: { state: AppState; actions: AppActions; onOpen: () => void }) {
  const m = state.money;
  if (!m?.active) return null;
  const today = state.today;
  const ask = m.asks[0];
  const s = m.safe;
  return (
    <section className="dash-card money" aria-label="Money">
      <div className="dash-card-head">
        <span>
          <h2 className="dash-title">Money</h2>
          <p className="dash-sub">{m.plan ? `${m.plan.name}. ` : ""}Worked out by Nikki from what you've told her; nothing here moves money.</p>
        </span>
        <button className="chip-link" onClick={onOpen}>Open Money</button>
      </div>

      <div className="money-figures">
        <div className={`money-figure ${m.cash?.stale ? "stale" : ""}`}>
          <span className="money-label">Cash</span>
          <strong>{m.cash ? rupees(m.cash.amount) : "Not known yet"}</strong>
          <span className="money-note">{m.cash ? `as of ${dayWord(m.cash.asOfDate, today)}${m.cash.stale ? " · out of date" : ""}` : "Tell Nikki your balance"}</span>
        </div>
        <div className={`money-figure ${s && (s.shortfall > 0 || s.ifEmiDue?.shortfall) ? "warn" : ""}`}>
          <span className="money-label">Safe to spend</span>
          <strong>{s ? (s.shortfall > 0 ? `Short ${rupees(s.shortfall)}` : rupees(s.spendable)) : "Unknown"}</strong>
          <span className="money-note">
            {s ? `until ${dayWord(s.horizonEnd, today)}${s.ifEmiDue ? (s.ifEmiDue.shortfall > 0 ? ` · if the EMI is due: short ${rupees(s.ifEmiDue.shortfall)}` : "") : ""}` : "needs your balance"}
          </span>
        </div>
        {m.month && (
          <div className="money-figure">
            <span className="money-label">{monthWord(m.month.month)}</span>
            <strong>{rupees(m.month.income)} in · {rupees(m.month.spend)} out</strong>
            <span className="money-note">{m.month.targetIncome !== null ? `plan: ${rupees(m.month.targetIncome)} in` : "no plan target this month"}{m.month.debtPaid ? ` · ${rupees(m.month.debtPaid)} to debts` : ""}</span>
          </div>
        )}
      </div>

      {m.nextBills.length > 0 && (
        <ul className="money-bills" aria-label="Next bills">
          {m.nextBills.map((b, i) => (
            <li key={i}>
              <span>{b.title}{b.conditional ? " (unless relief holds)" : ""}</span>
              <span>{rupees(b.amount)}</span>
              <span className="muted">{dayWord(b.date, today)}</span>
            </li>
          ))}
        </ul>
      )}

      {m.goals.length > 0 && (
        <ul className="money-goals" aria-label="Goals">
          {m.goals.map((g) => (
            <li key={g.id} className={`goal s-${g.status}`} title={g.line}>
              <span className="goal-name">{g.name}</span>
              <span className="goal-status">{STATUS_WORD[g.status] ?? g.status}</span>
            </li>
          ))}
        </ul>
      )}

      {ask && <AskRow ask={ask} actions={actions} />}
    </section>
  );
}

/** Nikki's question with the answer right beside it (a balance, the bank's reply, a day of the month). */
export function AskRow({ ask, actions }: { ask: MoneyAsk; actions: AppActions }) {
  const [v, setV] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (url: string, body: unknown) => {
    setBusy(true);
    try {
      const ok = await actions.mutate("POST", url, body);
      if (ok) {
        await actions.mutate("GET", "/api/state");
        setV("");
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="money-ask">
      <p className="money-ask-q">{ask.text}</p>
      {ask.kind === "balance" && (
        <form
          className="row gap"
          onSubmit={(e) => {
            e.preventDefault();
            const n = typedRupees(v);
            if (!n) return actions.toast({ text: "Type the amount, for example 80,000.", tone: "error" });
            void run("/api/money/balance", { amount: n });
          }}
        >
          <input className="input" inputMode="decimal" placeholder="₹ total in your bank accounts" value={v} onChange={(e) => setV(e.target.value)} aria-label="Bank balance in rupees" />
          <button className="btn small primary" disabled={busy || !v.trim()}>Save</button>
        </form>
      )}
      {ask.kind === "bank" && (
        <div className="row gap wrap">
          <button className="btn small" disabled={busy} onClick={() => void run("/api/money/relief", { status: "approved", written: true })}>Approved, in writing</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "approved", written: false })}>Approved, not in writing</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "pending" })}>Still waiting</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "denied" })}>Refused</button>
        </div>
      )}
      {(ask.kind === "salary_day" || ask.kind === "card_day") && ask.id && (
        <form
          className="row gap"
          onSubmit={(e) => {
            e.preventDefault();
            const d = Number(v);
            if (!Number.isInteger(d) || d < 1 || d > 31) return actions.toast({ text: "Type a day from 1 to 31.", tone: "error" });
            void run("/api/money/due-day", { id: ask.id, day: d });
          }}
        >
          <input className="input narrow" inputMode="numeric" placeholder="Day, e.g. 1" value={v} onChange={(e) => setV(e.target.value)} aria-label="Day of the month" />
          <button className="btn small primary" disabled={busy || !v.trim()}>Save</button>
        </form>
      )}
    </div>
  );
}
