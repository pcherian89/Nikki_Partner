import { useState } from "react";
import type { AppState, MoneyAsk } from "../../shared/types";
import type { AppActions } from "../App";
import { dayWord, monthWord, rupees, typedRupees } from "../money";

/**
 * Home's Money section: only the numbers, at a glance. Cash, what's spare until your next income, this month in and out, a one-line
 * count of how the goals are doing and how many answers Nikki needs. Bills, goals and Nikki's questions in full live on
 * the Money page ("Open Money"). Before anything is loaded or told, it says so instead of showing ₹0, which would wrongly
 * mean you have no money.
 */
export function MoneySection({ state, onOpen }: { state: AppState; actions: AppActions; onOpen: () => void }) {
  const m = state.money;
  if (!m || state.workspace !== "personal") return null;
  const today = state.today;
  if (!m.active) {
    return (
      <section className="dash-card money" aria-label="Money">
        <div className="dash-card-head">
          <span>
            <h2 className="dash-title">Money</h2>
            <p className="dash-sub">Nothing yet. Load your plan file and tell Nikki your balance, and your numbers appear here.</p>
          </span>
          <button className="chip-link" onClick={onOpen}>Open Money</button>
        </div>
      </section>
    );
  }
  const s = m.safe;
  // A balance more than 3 days old can't be worked from: no shortfall or limit, just a request for today's balance.
  const old = !!s && !s.trusted;
  const short = s && !old ? s.shortfall > 0 : false;
  const emiShort = s && !old ? s.ifEmiDue?.shortfall ?? 0 : 0;
  const safeTone = !s || old ? "none" : short ? "bad" : emiShort > 0 ? "warn" : "good";
  const count = (k: string[]) => m.goals.filter((g) => k.includes(g.status)).length;
  const bad = count(["off_track", "at_risk", "blocked"]);
  const good = count(["on_track", "ahead", "achieved"]);
  const rest = m.goals.length - bad - good;
  const goalBits = [bad ? `${bad} need${bad === 1 ? "s" : ""} attention` : "", good ? `${good} on track` : "", rest ? `${rest} not yet started` : ""].filter(Boolean);
  return (
    <section className="dash-card money" aria-label="Money">
      <div className="dash-card-head">
        <h2 className="dash-title">Money</h2>
        <button className="chip-link" onClick={onOpen}>Open Money</button>
      </div>

      <div className="money-figures">
        <button type="button" className={`money-figure tone-cash ${m.cash ? "" : "empty"} ${m.cash?.stale ? "stale" : ""}`} onClick={onOpen}>
          <span className="money-label">{old ? "Last balance" : "You have"}</span>
          <strong>{m.cash ? rupees(m.cash.amount) : "Not told yet"}</strong>
          <span className="money-note">{m.cash ? (old ? `from ${dayWord(m.cash.asOfDate, today)} · tell Nikki today's` : cashNote(m.cash, today)) : "tell Nikki your balance"}</span>
        </button>
        <button type="button" className={`money-figure tone-${safeTone}`} onClick={onOpen}>
          <span className="money-label">Spending limit</span>
          <strong>{old ? "Needs today's balance" : s?.limit ? (s.limit.total > 0 ? `${rupees(s.limit.perDay)} a day` : "Essentials only") : "Not known yet"}</strong>
          <span className="money-note">{old ? (s!.planPerDay > 0 ? `your plan allows about ${rupees(s!.planPerDay)} a day` : "tell Nikki your balance") : s?.limit ? `until ${dayWord(s.horizonEnd, today)}${s.limit.total > 0 ? ` · ${rupees(s.limit.total)} in all` : ""}${short ? ` · short ${rupees(s.shortfall)}` : emiShort > 0 ? " · EMI not covered if due" : ""}` : "needs your balance"}</span>
        </button>
        {m.month && (
          <button type="button" className="money-figure tone-month" onClick={onOpen}>
            <span className="money-label">{monthWord(m.month.month)}: what you told Nikki</span>
            <strong>
              <span className="money-in">{rupees(m.month.income)} in</span> · <span className="money-out">{rupees(m.month.spend)} out</span>
            </strong>
            <span className="money-note">{m.month.untold ? `your bank balance also went ${m.month.untold > 0 ? "up" : "down"} ${rupees(Math.abs(m.month.untold))} more than this` : m.month.targetIncome !== null ? `plan: ${rupees(m.month.targetIncome)} in` : "money in and out you told Nikki about, not your bank"}</span>
          </button>
        )}
      </div>

      {(goalBits.length > 0 || m.review || m.nextPlan) && (
        <p className="money-glance">
          {goalBits.length > 0 && (
            <span>
              Goals: {bad > 0 && <b className="money-bad">{bad} need{bad === 1 ? "s" : ""} attention</b>}
              {bad > 0 && goalBits.length > 1 ? " · " : ""}
              {goalBits.filter((b) => !b.endsWith("attention")).join(" · ")}
            </span>
          )}
          {(m.review || m.nextPlan) && (
            <button type="button" className="money-needs" onClick={onOpen}>
              {[
                m.review ? "weekly review" : "",
                m.nextPlan ? "next 30 days to approve" : "",
              ].filter(Boolean).join(" · ")} →
            </button>
          )}
        </p>
      )}
    </section>
  );
}

/** Nikki's question with the answer right beside it (a balance, the bank's reply, a day of the month). */
export function AskRow({ ask, actions }: { ask: MoneyAsk; actions: AppActions }) {
  const [v, setV] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (url: string, body: unknown, done: string) => {
    setBusy(true);
    try {
      const ok = await actions.mutate("POST", url, body);
      if (ok) {
        await actions.mutate("GET", "/api/state");
        setV("");
        actions.toast({ text: done });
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
            void run("/api/money/balance", { amount: n }, "Saved. Your numbers are updated.");
          }}
        >
          <input className="input" inputMode="decimal" placeholder="₹ total in your bank accounts" value={v} onChange={(e) => setV(e.target.value)} aria-label="Bank balance in rupees" />
          <button className="btn small primary" disabled={busy || !v.trim()}>Save</button>
        </form>
      )}
      {ask.kind === "bank" && (
        <div className="row gap wrap">
          <button className="btn small" disabled={busy} onClick={() => void run("/api/money/relief", { status: "approved", written: true }, "Noted: relief approved in writing. The EMI is left out while it holds.")}>Approved, in writing</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "approved", written: false }, "Noted. Nikki will ask in 3 days whether it has come in writing.")}>Approved, not in writing</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "pending" }, "Noted: still waiting. Nikki will ask again in 3 days.")}>Still waiting</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/relief", { status: "denied" }, "Noted: relief refused. The full EMI now counts in your numbers.")}>Refused</button>
        </div>
      )}
      {ask.kind === "bill_paid" && ask.id && (
        <div className="row gap wrap">
          <button className="btn small" disabled={busy} onClick={() => void run("/api/money/bill-paid", { id: ask.id, paid: true }, "Marked paid. Your numbers are updated.")}>Yes, paid</button>
          <button className="btn small ghost" disabled={busy} onClick={() => void run("/api/money/bill-paid", { id: ask.id, paid: false }, "OK. It still counts as due; Nikki will ask again in 3 days.")}>Not yet</button>
        </div>
      )}
      {ask.kind === "month_close" && ask.id && (
        <form
          className="row gap"
          onSubmit={(e) => {
            e.preventDefault();
            const n = typedRupees(v);
            if (n === null || n === undefined) return actions.toast({ text: "Type the balance, for example 60,000.", tone: "error" });
            void run("/api/money/close-month", { month: ask.id, closing: n }, "Month closed. Compare it with the plan under The plan.");
          }}
        >
          <input className="input" inputMode="decimal" placeholder="₹ balance at month end" value={v} onChange={(e) => setV(e.target.value)} aria-label="Bank balance at the end of the month" />
          <button className="btn small primary" disabled={busy || !v.trim()}>Close the month</button>
        </form>
      )}
      {(ask.kind === "salary_day" || ask.kind === "card_day") && ask.id && (
        <form
          className="row gap"
          onSubmit={(e) => {
            e.preventDefault();
            const d = Number(v);
            if (!Number.isInteger(d) || d < 1 || d > 31) return actions.toast({ text: "Type a day from 1 to 31.", tone: "error" });
            void run("/api/money/due-day", { id: ask.id, day: d }, "Saved. Your bills now use that day.");
          }}
        >
          <input className="input narrow" inputMode="numeric" placeholder="Day, e.g. 1" value={v} onChange={(e) => setV(e.target.value)} aria-label="Day of the month" />
          <button className="btn small primary" disabled={busy || !v.trim()}>Save</button>
        </form>
      )}
    </div>
  );
}

/** "today's balance", or how the figure was reached when money moved after the balance ("₹40,000 balance + ₹2,000 in since"). */
export function cashNote(c: { amount: number; asOfDate: string; balance?: number; afterIn?: number; afterOut?: number }, today: string): string {
  const when = c.asOfDate === today ? "today's balance" : `balance from ${dayWord(c.asOfDate, today)}`;
  if (c.balance === undefined || c.balance === c.amount) return when;
  const parts = [`${rupees(c.balance)} ${when}`];
  if (c.afterIn) parts.push(`+ ${rupees(c.afterIn)} in since`);
  if (c.afterOut) parts.push(`− ${rupees(c.afterOut)} out since`);
  return parts.join(" ");
}
