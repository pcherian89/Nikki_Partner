import { useCallback, useEffect, useState } from "react";
import type { AppState, MoneyDetail } from "../../shared/types";
import type { AppActions } from "../App";
import { api } from "../api";
import { dayWord, monthWord, rupees, STATUS_WORD, typedRupees } from "../money";
import { AskRow } from "./MoneySection";

/**
 * The Money page: everything behind Home's Money section. Where your cash stands and why, your goals, upcoming bills and
 * income, your accounts and this month's entries (each can be undone), the plan and its baseline, and the plan file.
 * Nothing here moves real money; it's your record, kept by you and Nikki.
 */
export function MoneyView({ state, actions }: { state: AppState; actions: AppActions }) {
  const [d, setD] = useState<MoneyDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const today = state.today;
  const load = useCallback(async () => {
    try {
      setD((await api<{ money: MoneyDetail }>("GET", "/api/money")).money);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, state.money]);
  useEffect(() => {
    document.body.classList.add("area-open");
    return () => document.body.classList.remove("area-open");
  }, []);

  const call = async (url: string, body?: unknown) => {
    try {
      const r = await api<{ money: MoneyDetail }>("POST", url, body);
      setD(r.money);
      void actions.mutate("GET", "/api/state");
      return true;
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
      return false;
    }
  };

  const head = (title: string, sub: string) => (
    <span>
      <h3 className="h3">{title}</h3>
      <p className="section-sub">{sub}</p>
    </span>
  );

  if (failed) return <div className="dash area-view money-view"><p className="muted">Couldn't load your money. Try again in a moment.</p></div>;
  if (!d) return <div className="dash area-view money-view"><p className="muted">Loading…</p></div>;
  const s = d.safe;

  return (
    <div className="dash area-view money-view" data-area="money">
      <div className="area-head">
        <h1 className="h2">Money</h1>
        <p className="muted small">{d.plan ? `${d.plan.name}, ${dayWord(d.plan.start, today)} to ${dayWord(d.plan.end, today)}. ` : ""}Your record of balances, bills and spending. Nikki does the sums; she never moves money, borrows or pays anything.</p>
      </div>

      {d.asks.length > 0 && (
        <section className="card area-section money-asks" aria-label="Nikki needs from you">
          {head("Nikki needs from you", "The few things she can't see herself. Each answer updates your numbers straight away.")}
          {d.asks.map((a) => (
            <AskRow key={a.kind} ask={a} actions={actions} />
          ))}
        </section>
      )}

      <section className="card area-section" aria-label="Where you stand">
        {head("Where you stand", "Cash now, and what's free once bills, living costs and money set aside are covered")}
        <div className="money-figures">
          <div className={`money-figure tone-cash ${d.cash ? "" : "empty"} ${d.cash?.stale ? "stale" : ""}`}>
            <span className="money-label">Cash</span>
            <strong>{d.cash ? rupees(d.cash.amount) : "Not known yet"}</strong>
            <span className="money-note">{d.cash ? `as of ${dayWord(d.cash.asOfDate, today)}${d.cash.stale ? ", out of date" : ""}` : "Add your balance above"}</span>
          </div>
          <div className={`money-figure tone-${!s ? "none" : s.shortfall > 0 ? "bad" : (s.ifEmiDue?.shortfall ?? 0) > 0 ? "warn" : "good"}`}>
            <span className="money-label">Safe to spend</span>
            <strong>{s ? (s.shortfall > 0 ? `Short ${rupees(s.shortfall)}` : rupees(s.spendable)) : "Unknown"}</strong>
            <span className="money-note">{s ? `until ${dayWord(s.horizonEnd, today)} (${s.horizonReason === "next income" ? "your next income" : "30 days; your salary date isn't known"})` : "needs your balance"}</span>
          </div>
        </div>
        {s && (
          <ul className="money-lines">
            <li><span>Cash</span><span>{rupees(d.cash!.amount)}</span></li>
            {s.lines.map((l, i) => (
              <li key={i}><span>− {l.label}{l.date ? ` (${dayWord(l.date, today)})` : ""}</span><span>{rupees(l.amount)}</span></li>
            ))}
            <li className="total"><span>Free to spend</span><span>{s.shortfall > 0 ? `short ${rupees(s.shortfall)}` : rupees(s.spendable)}</span></li>
            {s.ifEmiDue && (
              <li className="warn"><span>If the education loan EMI ({rupees(s.ifEmiDue.emi)}) is due after all</span><span>{s.ifEmiDue.shortfall > 0 ? `short ${rupees(s.ifEmiDue.shortfall)}` : rupees(s.ifEmiDue.spendable)}</span></li>
            )}
          </ul>
        )}
        {d.cash?.missing.length ? <p className="muted small">Not included: {d.cash.missing.join(", ")} (no balance yet).</p> : null}
      </section>

      {d.goals.length > 0 && (
        <section className="card area-section" aria-label="Goals">
          {head("Goals", "Judged on evidence, never on tasks ticked. Nothing shows as on track without it.")}
          <ul className="dash-list">
            {d.goals.map((g) => (
              <li key={g.id} className={`dash-row goal-row s-${g.status}`}>
                <span className="dash-row-main">
                  <span className="dash-row-title">{g.name}</span>
                  <span className="dash-row-detail">{g.line}</span>
                </span>
                <span className="goal-status">{STATUS_WORD[g.status] ?? g.status}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card area-section" aria-label="Bills and income">
        {head("Bills and income coming up", "From your plan and what you've told Nikki. Expected income never counts as cash until it arrives.")}
        <ul className="dash-list">
          {d.upcoming.map((u) => (
            <li key={u.id} className="dash-row">
              <span className="dash-row-main">
                <span className="dash-row-title">{u.direction === "in" ? "In: " : ""}{u.title}{u.conditional ? ` (${d.loanRelief.status === "approved" ? "relief approved" : "unless relief holds"})` : ""}</span>
                <span className="dash-row-detail">{u.amount !== null ? rupees(u.amount) : "amount not known"} · {u.date ? dayWord(u.date, today) : `${u.month ? monthWord(u.month) : ""}, day not known yet`}{u.confirmed ? "" : " · estimate"}</span>
              </span>
            </li>
          ))}
        </ul>
        {!d.upcoming.length && <p className="muted small">No bills or income recorded yet. Tell Nikki, for example “electricity bill ₹2,000 due on 5 Jan”.</p>}
        <p className="muted small">Loan relief: {d.loanRelief.status === "approved" ? `approved${d.loanRelief.until ? ` until ${dayWord(d.loanRelief.until, today)}` : ""}${d.loanRelief.written ? ", in writing" : ", not yet in writing"}` : d.loanRelief.status === "denied" ? "refused" : d.loanRelief.status === "pending" ? "waiting for the bank" : "not known"}. Living costs: {rupees(d.livingMonthly)} a month.</p>
      </section>

      <AddEntry onAdd={(b) => call("/api/money/entry", b)} onBalance={(b) => call("/api/money/balance", b)} />

      <section className="card area-section" aria-label="Accounts">
        {head("Accounts and balances", "Short names only; Nikki never stores account or card numbers")}
        <ul className="dash-list">
          {d.totalSnapshot && <BalanceRow label="All bank accounts together" b={d.totalSnapshot} today={today} call={call} />}
          {d.accounts.map((a) => (a.balance ? <BalanceRow key={a.id} label={`${a.alias} (${a.kind})`} b={a.balance} today={today} call={call} /> : (
            <li key={a.id} className="dash-row"><span className="dash-row-main"><span className="dash-row-title">{a.alias} ({a.kind})</span><span className="dash-row-detail">No balance yet</span></span></li>
          )))}
        </ul>
        {!d.totalSnapshot && !d.accounts.length && <p className="muted small">No balances yet.</p>}
      </section>

      <section className="card area-section" aria-label="Entries">
        {head("Money in and out", "This month and the last few before it. Undo keeps a record that it was removed.")}
        <ul className="dash-list">
          {d.entries.map((e) => (
            <li key={e.id} className="dash-row">
              <span className="dash-row-main">
                <span className="dash-row-title">{e.kind === "receipt" ? "+" : e.kind === "transfer" ? "⇄" : "−"} {rupees(e.amount)} · {e.kind === "debt_payment" ? `paid to ${e.toAccount ?? "debt"}` : e.kind === "transfer" ? `${e.account ?? "account"} to ${e.toAccount ?? "account"}` : e.note || e.category}</span>
                <span className="dash-row-detail">{dayWord(e.date, today)}{e.account && e.kind !== "transfer" ? ` · ${e.account}` : ""}{e.inSnapshot ? " · already in that day's balance" : ""}</span>
              </span>
              <button className="btn tiny ghost quiet" onClick={() => void call(`/api/money/entries/${e.id}/undo`)}>Undo</button>
            </li>
          ))}
        </ul>
        {!d.entries.length && <p className="muted small">Nothing yet. Tell Nikki “I spent ₹500 on fuel” or use the form above.</p>}
      </section>

      {d.planProgress && (
        <section className="card area-section" aria-label="The plan">
          {head("The plan", "Each step joins your task list 14 days ahead, in its area. Finish, move or remove it there as usual.")}
          <p className="small">{d.planProgress.done} of {d.planProgress.total} steps done · {d.planProgress.onList} on your task list · {d.planProgress.sessions} coaching sessions (provisional)</p>
          {d.planProgress.nextUp.length > 0 && (
            <ul className="dash-list">
              {d.planProgress.nextUp.map((i) => (
                <li key={i.id} className="dash-row"><span className="dash-row-main"><span className="dash-row-title">{i.title}</span><span className="dash-row-detail">{dayWord(i.date, today)}</span></span></li>
              ))}
            </ul>
          )}
          {d.baseline && (
            <>
              <p className="muted small">Original plan (locked, never edited): {d.baseline.conditionalOn}</p>
              <ul className="money-baseline">
                {d.baseline.months.map((b) => (
                  <li key={b.month}><span>{monthWord(b.month)}</span><span>in {rupees(b.income)}</span><span>month end {rupees(b.closing)}</span></li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      <section className="card area-section" aria-label="Plan file">
        {head(d.plan ? "Load an updated plan file" : "Load your plan", "Checked first; nothing is saved until you confirm. Loading again never duplicates anything.")}
        <PlanFileLoader actions={actions} onLoaded={() => void load()} />
      </section>

      <DeleteMoney call={call} />
    </div>
  );
}

function BalanceRow({ label, b, today, call }: { label: string; b: { amount: number; asOfDate: string; snapshotId: string }; today: string; call: (url: string, body?: unknown) => Promise<boolean> }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState("");
  return (
    <li className="dash-row">
      <span className="dash-row-main">
        <span className="dash-row-title">{label}: {rupees(b.amount)}</span>
        <span className="dash-row-detail">as of {dayWord(b.asOfDate, today)}</span>
      </span>
      {edit ? (
        <form className="row gap" onSubmit={async (e) => { e.preventDefault(); const n = typedRupees(v); if (n && (await call(`/api/money/balances/${b.snapshotId}/correct`, { amount: n }))) setEdit(false); }}>
          <input inputMode="decimal" placeholder="Correct amount" value={v} onChange={(e) => setV(e.target.value)} aria-label="Correct balance" />
          <button className="btn tiny primary">Save</button>
          <button type="button" className="btn tiny ghost" onClick={() => setEdit(false)}>Cancel</button>
        </form>
      ) : (
        <span className="row gap">
          <button className="btn tiny ghost quiet" onClick={() => setEdit(true)}>Correct</button>
          <button className="btn tiny ghost quiet" onClick={() => void call(`/api/money/balances/${b.snapshotId}/undo`)}>Remove</button>
        </span>
      )}
    </li>
  );
}

function AddEntry({ onAdd, onBalance }: { onAdd: (b: unknown) => Promise<boolean>; onBalance: (b: unknown) => Promise<boolean> }) {
  const [kind, setKind] = useState<"expense" | "receipt" | "debt_payment" | "balance">("expense");
  const [amount, setAmount] = useState("");
  const [what, setWhat] = useState("");
  const [account, setAccount] = useState("");
  return (
    <section className="card area-section" aria-label="Add">
      <span>
        <h3 className="h3">Add</h3>
        <p className="section-sub">Or just tell Nikki in chat, for example “spent ₹3,500 on groceries”.</p>
      </span>
      <form
        className="money-add"
        onSubmit={async (e) => {
          e.preventDefault();
          const n = typedRupees(amount);
          if (!n) return;
          const ok =
            kind === "balance"
              ? await onBalance({ amount: n, account: account.trim() || null })
              : await onAdd({ kind, amount: n, category: what.trim().toLowerCase().slice(0, 30) || (kind === "receipt" ? "other" : kind === "debt_payment" ? "card" : "other"), note: what.trim(), account: kind === "debt_payment" ? null : account.trim() || null, toAccount: kind === "debt_payment" ? what.trim() || "Credit card" : null });
          if (ok) {
            setAmount("");
            setWhat("");
          }
        }}
      >
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="What happened">
          <option value="expense">Spent</option>
          <option value="receipt">Received</option>
          <option value="debt_payment">Paid a card or loan</option>
          <option value="balance">Balance today</option>
        </select>
        <input inputMode="decimal" placeholder="₹ amount" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount in rupees" />
        {kind !== "balance" && <input placeholder={kind === "debt_payment" ? "Which card or loan" : kind === "receipt" ? "What (salary, coaching…)" : "On what (groceries…)"} value={what} onChange={(e) => setWhat(e.target.value)} aria-label="What" />}
        {kind !== "debt_payment" && <input placeholder={kind === "balance" ? "Account (leave empty for all)" : "Account (optional)"} value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Account name" />}
        <button className="btn small primary" disabled={!typedRupees(amount)}>Add</button>
      </form>
    </section>
  );
}

function DeleteMoney({ call }: { call: (url: string, body?: unknown) => Promise<boolean> }) {
  const [t, setT] = useState("");
  return (
    <details className="card area-section danger-zone">
      <summary className="small">Delete all money records</summary>
      <p className="muted small">Removes balances, entries, accounts, bills and money set aside. Your plan and its tasks stay.</p>
      <label className="field">
        <span>Type DELETE to confirm</span>
        <input value={t} onChange={(e) => setT(e.target.value)} placeholder="DELETE" />
      </label>
      <button className="btn danger" disabled={t !== "DELETE"} onClick={async () => { if (await call("/api/money/delete-all", { confirm: "DELETE" })) setT(""); }}>Delete money records</button>
    </details>
  );
}

interface PlanSummary { name: string; start: string; end: string; items: number; dailyActions: number; sessions: number; goals: number; rules: number; baselineMonths: number; baselineAddsUp: boolean; baselineProblems: string[]; actualsInFile: number; alreadyLoaded: number; newItems: number; firstWindow: number; broughtForward: string[] }

/** Choose the plan file, see what's in it, then confirm. Also on Context → Data. */
/** Plan calls try once more after a dropped connection (both are safe to repeat: loading never duplicates). */
async function planCall<T>(url: string, body: unknown): Promise<T> {
  try {
    return await api<T>("POST", url, body);
  } catch (err) {
    if ((err as { code?: string }).code !== "offline") throw err;
    await new Promise((r) => setTimeout(r, 1500));
    try {
      return await api<T>("POST", url, body);
    } catch (again) {
      if ((again as { code?: string }).code !== "offline") throw again;
      throw new Error("Nikki couldn't receive the plan file just now. Wait a minute and choose it again; nothing was saved.");
    }
  }
}

export function PlanFileLoader({ actions, onLoaded }: { actions: AppActions; onLoaded?: () => void }) {
  const [data, setData] = useState<unknown>(null);
  const [sum, setSum] = useState<PlanSummary | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="plan-loader">
      <label className="btn ghost file-btn">
        Choose plan file…
        <input
          type="file"
          accept="application/json,.json"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            try {
              const parsed = JSON.parse(await file.text());
              const r = await planCall<{ summary: PlanSummary }>("/api/plan/preview", parsed);
              setData(parsed);
              setSum(r.summary);
            } catch (err) {
              actions.toast({ text: err instanceof SyntaxError ? "That file isn't valid JSON." : (err as Error).message, tone: "error" });
            }
          }}
        />
      </label>
      {sum && (
        <div className="plan-preview">
          <p><strong>{sum.name}</strong>, {sum.start} to {sum.end}</p>
          <ul className="small">
            <li>{sum.items} steps: {sum.dailyActions} daily actions and {sum.sessions} coaching sessions</li>
            <li>{sum.goals} goals, {sum.rules} follow-up rules, {sum.baselineMonths}-month money baseline {sum.baselineAddsUp ? "(adds up)" : `(doesn't add up: ${sum.baselineProblems.join("; ")})`}</li>
            <li>{sum.alreadyLoaded ? `${sum.alreadyLoaded} already loaded (kept as they are), ${sum.newItems} new` : "All new"}</li>
            <li>{sum.firstWindow} go on your task list now (the next 14 days){sum.broughtForward.length ? `, including the bank step brought forward to today` : ""}</li>
            <li>{sum.actualsInFile ? "It contains actual balances, which Nikki won't load." : "No actual balances: your real figures come from you."}</li>
          </ul>
          <div className="row gap">
            <button
              className="btn primary"
              disabled={busy || sum.actualsInFile > 0}
              onClick={async () => {
                setBusy(true);
                try {
                  await planCall("/api/plan/load", data);
                  actions.toast({ text: "Plan loaded. The next 14 days are on your task list." });
                  setSum(null);
                  setData(null);
                  await actions.mutate("GET", "/api/state");
                  onLoaded?.();
                } catch (err) {
                  actions.toast({ text: (err as Error).message, tone: "error" });
                } finally {
                  setBusy(false);
                }
              }}
            >
              Load the plan
            </button>
            <button className="btn ghost" onClick={() => { setSum(null); setData(null); }}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
