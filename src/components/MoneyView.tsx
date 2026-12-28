import { useCallback, useEffect, useState } from "react";
import type { AppState, MilestoneView, MoneyDetail, MonthAdvice, NextPlanDraft, WeekReview } from "../../shared/types";
import type { AppActions } from "../App";
import { api } from "../api";
import { dayWord, monthWord, rupees, STATUS_WORD, typedRupees } from "../money";
import { AskRow, cashNote } from "./MoneySection";
import { CardsSheet } from "./FillIn";
import { openLand } from "./NikkiAsks";

/**
 * The Money page: everything behind Home's Money section. Where your cash stands and why, your goals, upcoming bills and
 * income, your accounts and this month's entries (each can be undone), the plan and its baseline, and the plan file.
 * Nothing here moves real money; it's your record, kept by you and Nikki.
 */
/** In the tab layout, Money's sub-tabs show one group of sections at a time (CSS, by each section's label). */
export type MoneyTab = "overview" | "bills" | "records" | "plan";
export function MoneyView({ state, actions, tab }: { state: AppState; actions: AppActions; tab?: MoneyTab }) {
  const [d, setD] = useState<MoneyDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [cardsOpen, setCardsOpen] = useState(false);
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
  // A balance more than 3 days old: show the facts and ask for today's balance; never a shortfall or limit from it.
  const old = !!s && !s.trusted;

  return (
    <div className={`dash area-view money-view ${tab ? `money-tab money-tab-${tab}` : ""}`} data-area="money">
      <div className="area-head">
        <h1 className="h2">{tab === "plan" ? "Recovery plan" : "Money"}</h1>
        <p className="muted small">{tab ? (tab === "plan" && d.plan ? `${d.plan.name}, ${dayWord(d.plan.start, today)} to ${dayWord(d.plan.targetsEnd && d.plan.targetsEnd > d.plan.end ? d.plan.targetsEnd : d.plan.end, today)}: the plan's goals and steps.${d.plan.targetsEnd && d.plan.targetsEnd > d.plan.end ? ` Daily steps are planned to ${dayWord(d.plan.end, today)}; Nikki drafts the next month's steps two weeks before, for you to approve.` : ""} Its steps join your tasks; your money record stays under Money.` : "Your money, all the time: what you have, what's due, what you owe and what you spend. Nikki does the sums and advises; she never moves money, borrows or pays anything.") : `${d.plan ? `${d.plan.name}, ${dayWord(d.plan.start, today)} to ${dayWord(d.plan.targetsEnd && d.plan.targetsEnd > d.plan.end ? d.plan.targetsEnd : d.plan.end, today)}. ` : ""}Your record of balances, bills and spending. Nikki does the sums; she never moves money, borrows or pays anything.`}</p>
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
        {head("Where you stand", s ? `What you have, minus what you'll need before your next income on ${dayWord(s.horizonEnd, today)}` : "What you have, minus what you'll need before your next income")}
        <div className="money-figures">
          <div className={`money-figure tone-cash ${d.cash ? "" : "empty"} ${d.cash?.stale ? "stale" : ""}`}>
            <span className="money-label">{old ? "Last balance" : "You have"}</span>
            <strong>{d.cash ? rupees(d.cash.amount) : "Not known yet"}</strong>
            <span className="money-note">{d.cash ? (old ? `on ${dayWord(d.cash.asOfDate, today)}, ${d.cash.ageDays} days ago` : cashNote(d.cash, today)) : "Add your balance above"}</span>
          </div>
          <div className={`money-figure tone-${!s || old ? "none" : s.shortfall > 0 ? "bad" : (s.ifEmiDue?.shortfall ?? 0) > 0 ? "warn" : "good"}`}>
            <span className="money-label">{s ? `${s.shortfall > 0 && !old ? "Before" : "Left over after"} ${dayWord(s.horizonEnd, today)}` : "Left over"}</span>
            <strong>{!s ? "Unknown" : old ? "Needs today's balance" : s.shortfall > 0 ? `Short ${rupees(s.shortfall)}` : rupees(s.spendable)}</strong>
            <span className="money-note">{!s ? "needs your balance" : old ? "an old balance can't tell what's spare" : s.shortfall > 0 ? "you need more than you have" : "not for extras: it carries on to the bills after that"}</span>
          </div>
        </div>
        {d.cash?.gap && !old && <BalanceGapNote g={d.cash.gap} cash={d.cash} today={today} />}
        {s && old && (
          <div className="money-lines-old">
            <p className="muted small">
              Your last balance is {d.cash!.ageDays} days old, and Nikki may not know everything you've spent since, so she won't guess what's spare. Tell her today's balance under "Nikki needs from you" or in the chat.
            </p>
            {s.lines.filter((l) => !/^Everyday living|^Set aside: /.test(l.label)).length > 0 && (
              <ul className="money-lines">
                {s.lines.filter((l) => !/^Everyday living|^Set aside: /.test(l.label)).map((l, i) => (
                  <li key={i}><span>{l.label}{l.date ? `, due ${dayWord(l.date, today)}` : ""}</span><span>{rupees(l.amount)}</span></li>
                ))}
              </ul>
            )}
            {s.ifEmiDue && <p className="muted small">If the bank doesn't pause the education loan EMI, {rupees(s.ifEmiDue.emi)} is due{s.ifEmiDue.date ? ` on ${dayWord(s.ifEmiDue.date, today)}` : ""}.</p>}
          </div>
        )}
        {s && !old && (
          <ul className="money-lines">
            <li><span>You have</span><span>{rupees(d.cash!.amount)}</span></li>
            {s.lines.map((l, i) => (
              <li key={i}>
                <span>
                  − {/^Everyday living/.test(l.label) ? `Everyday living until ${dayWord(s.horizonEnd, today)}${s.living ? ` (${rupees(d.livingMonthly)} a month = ${rupees(s.living.budget)} for ${s.limit?.days ?? ""} day${s.limit?.days === 1 ? "" : "s"}${s.living.spent > 0 ? `, less ${rupees(s.living.spent)} already spent` : ""})` : ""}` : `${l.label}${l.date ? `, due ${dayWord(l.date, today)}` : ""}`}
                </span>
                <span>{rupees(l.amount)}</span>
              </li>
            ))}
            <li className="total"><span>{s.shortfall > 0 ? "You're short by" : `Left over after ${dayWord(s.horizonEnd, today)}`}</span><span>{s.shortfall > 0 ? rupees(s.shortfall) : rupees(s.spendable)}</span></li>
            {s.ifEmiDue && (
              <li className="warn"><span>Separately: if the bank doesn't pause the education loan EMI, {rupees(s.ifEmiDue.emi)} is due{s.ifEmiDue.date ? ` on ${dayWord(s.ifEmiDue.date, today)}` : ""}</span><span>{s.ifEmiDue.shortfall > 0 ? "not covered" : "covered"}</span></li>
            )}
          </ul>
        )}
        {d.cash?.missing.length ? <p className="muted small">Not included: {d.cash.missing.join(", ")} (no balance yet).</p> : null}
      </section>

      <button className="card area-section land-line" onClick={openLand} aria-label="Open Land sale">
        <span className="section-title">Land sale</span>
        <span className="muted small">{state.land?.active && state.land.brokers.length ? state.land.line : "Track brokers and the sale. Sale money never counts as cash until it arrives."}</span>
        <span className="chip-link">Open →</span>
      </button>

      <section className="card area-section" aria-label="Your cards">
        {head("Your cards", "What you owe on each credit card. Debt, never counted as cash. Any extra money goes to one card at a time, so it is cleared sooner.")}
        {d.cards.length ? (
          <>
            <table className="money-cards">
              <thead><tr><th>Card</th><th>You owe</th><th>Minimum</th><th>Due</th></tr></thead>
              <tbody>
                {d.cards.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.owed !== null ? rupees(c.owed) : "—"}</td>
                    <td>{c.minimum !== null ? rupees(c.minimum) : "—"}</td>
                    <td>{c.dueDay ? `day ${c.dueDay}` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d.cardInterest && <p className="small">Carrying this costs about {rupees(d.cardInterest.low)}–{rupees(d.cardInterest.high)} a month in interest, at the usual card rate of 3.5%–3.75% a month. Your own statements show the exact figure.</p>}
            {d.cardDebt !== null && <p className="muted small">Owed on cards in all: {rupees(d.cardDebt)}{d.cards.find((c) => c.owed !== null) ? `, as of ${dayWord(d.cards.filter((c) => c.owedAsOf).map((c) => c.owedAsOf!).sort()[0], today)}, less payments you've told Nikki about since` : ""}.</p>}
          </>
        ) : null}
        <button className="btn small" onClick={() => setCardsOpen(true)}>{d.cards.length ? "Update cards" : "Add your cards"}</button>
        {cardsOpen && <CardsSheet state={state} actions={actions} onClose={() => setCardsOpen(false)} />}
      </section>

      {s?.living && s.living.budget > 0 && (
        <section className="card area-section" aria-label="Everyday spending">
          {head("Everyday spending", `Food, fuel, shopping and other day-to-day costs. Your plan allows ${rupees(d.livingMonthly)} a month. Tell Nikki each spend in the chat, like “spent 400 on lunch”, and it shows here.`)}
          {old && (
            <div className="money-limit">
              <span className="money-label">Your spending limit</span>
              <strong>Needs today's balance</strong>
              <span className="muted small">{s.planPerDay > 0 ? `Until then, your plan allows about ${rupees(s.planPerDay)} a day.` : "Tell Nikki today's balance."}</span>
            </div>
          )}
          {s.limit && !old && (
            <div className="money-limit">
              <span className="money-label">Your spending limit</span>
              <strong>{s.limit.total > 0 ? `${rupees(s.limit.perDay)} a day` : "Essentials only"}</strong>
              <span className="muted small">
                {s.limit.total > 0
                  ? `until ${dayWord(s.horizonEnd, today)}, ${rupees(s.limit.total)} in all. ${s.limit.tight ? `Your plan allows ${rupees(s.limit.planPerDay)} a day, but your cash is short, so stay under this.` : `Your plan's ${rupees(d.livingMonthly)} a month, spread over the ${s.limit.days} day${s.limit.days === 1 ? "" : "s"} to ${dayWord(s.horizonEnd, today)}.`}`
                  : `Until ${dayWord(s.horizonEnd, today)} your cash doesn't even cover the bills due, so spend only on what you can't avoid. Your plan normally allows ${rupees(s.limit.planPerDay)} a day.`}
                {d.cash && d.cash.asOfDate !== today ? ` Based on your balance from ${dayWord(d.cash.asOfDate, today)}; give Nikki today's balance for an exact figure.` : ""}
              </span>
            </div>
          )}
          {!old && <div className="money-budget">
            <div className="row between small">
              <span>{s.living.since === today ? "Spent since today's balance" : `Spent since ${dayWord(s.living.since, today)}`}</span>
              <span>
                {rupees(s.living.spent)} of {rupees(s.living.budget)}
              </span>
            </div>
            <div className={`money-bar${s.living.over > 0 ? " over" : ""}`} role="img" aria-label={`${rupees(s.living.spent)} spent of ${rupees(s.living.budget)}`}>
              <span style={{ width: `${Math.min(100, Math.round((s.living.spent / s.living.budget) * 100))}%` }} />
            </div>
            <p className="muted small">
              {s.living.over > 0
                ? `${rupees(s.living.over)} more than your plan allows until ${dayWord(s.horizonEnd, today)}. Hold anything that can wait.`
                : `${rupees(s.living.left)} of your plan's allowance left until ${dayWord(s.horizonEnd, today)}.`}
            </p>
          </div>}
          {d.spendByCategory.length > 0 ? (
            <><p className="muted small money-cats-head">This month by category (everything you told Nikki)</p><ul className="money-cats" aria-label="This month by category">
              {d.spendByCategory.map((c) => (
                <li key={c.category}>
                  <span>{c.category.charAt(0).toUpperCase() + c.category.slice(1)}</span>
                  <span className="money-bar thin"><span style={{ width: `${Math.max(4, Math.round((c.amount / d.spendByCategory[0].amount) * 100))}%` }} /></span>
                  <span>{rupees(c.amount)}</span>
                </li>
              ))}
            </ul></>
          ) : (
            <p className="muted small">No spends recorded yet this month.</p>
          )}
        </section>
      )}


      {d.advice && <MonthAdviceCard a={d.advice} call={call} />}

      {d.review && <WeekReviewCard r={d.review} today={today} onDone={() => void call("/api/money/review-done", { sunday: d.review!.sunday })} />}

      {d.nextPlan && <NextPlanCard p={d.nextPlan} today={today} call={call} />}

      {d.goals.length > 0 && (
        <section className="card area-section" aria-label="Goals">
          {head("Recovery plan goals", "Judged on evidence (what you fill in or tell Nikki), not on tasks ticked. A goal shows its worst part, so a risk is never averaged away. Tap one to update it.")}
          <ul className="dash-list">
            {d.goals.map((g) => (
              <li key={g.id} className={`goal-item s-${g.status}`}>
                <details>
                  <summary className="dash-row goal-row">
                    <span className="dash-row-main">
                      <span className="dash-row-title">{g.name}</span>
                      <span className="dash-row-detail">{g.line}</span>
                    </span>
                    <span className="goal-status">{STATUS_WORD[g.status] ?? g.status}</span>
                  </summary>
                  <ul className="milestones">
                    {(g.milestones ?? []).map((m) => (
                      <MilestoneRow key={m.id} goalId={g.id} m={m} call={call} />
                    ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        </section>
      )}

      <SomethingChanged call={call} actions={actions} />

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
          {head("Recovery plan steps", "Each step joins your task list 14 days ahead, in its area. Finish, move or remove it there as usual.")}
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
              <PlanChart months={d.baseline.months} closed={d.closedMonths} />
              <p className="muted small">Original plan (locked, never edited): {d.baseline.conditionalOn}</p>
              <table className="money-table">
                <thead>
                  <tr><th scope="col">Month</th><th scope="col">Plan: in</th><th scope="col">Actual in</th><th scope="col">Plan: month end</th><th scope="col">Actual month end</th></tr>
                </thead>
                <tbody>
                  {d.baseline.months.map((b) => {
                    const c = d.closedMonths.find((x) => x.month === b.month);
                    return (
                      <tr key={b.month}>
                        <th scope="row">{monthWord(b.month)}</th>
                        <td>{rupees(b.income)}</td>
                        <td className={c ? (c.income >= b.income ? "good" : "bad") : "muted"}>{c ? rupees(c.income) : "–"}</td>
                        <td>{rupees(b.closing)}</td>
                        <td className={c ? (c.closing >= b.closing ? "good" : "bad") : "muted"}>{c ? rupees(c.closing) : "–"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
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
          <input inputMode="decimal" placeholder="The right amount" value={v} onChange={(e) => setV(e.target.value)} aria-label="Correct balance" />
          <button className="btn tiny primary">Save</button>
          <button type="button" className="btn tiny ghost" onClick={() => setEdit(false)}>Cancel</button>
        </form>
      ) : (
        <span className="row gap">
          <button className="btn tiny ghost quiet" onClick={() => setEdit(true)} >Change amount</button>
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

/** One milestone: what it measures, its status and why, and (when it's yours to report) a way to update it. */
function MilestoneRow({ goalId, m, call }: { goalId: string; m: MilestoneView; call: (url: string, body?: unknown) => Promise<boolean> }) {
  const [v, setV] = useState("");
  return (
    <li className={`milestone s-${m.status}`}>
      <span className="dash-row-main">
        <span className="dash-row-title">{m.metric}</span>
        <span className="dash-row-detail">{m.line}</span>
      </span>
      <span className="goal-status">{STATUS_WORD[m.status] ?? m.status}</span>
      {m.input === "count" && (
        <form
          className="row gap milestone-input"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(v);
            if (!Number.isInteger(n) || n < 0) return;
            void call("/api/money/milestone", { goalId, id: m.id, n }).then(() => setV(""));
          }}
        >
          <input className="input narrow" inputMode="numeric" placeholder={m.value !== null ? String(m.value) : "How many?"} value={v} onChange={(e) => setV(e.target.value)} aria-label={`${m.metric}: how many so far`} />
          <button className="btn small" disabled={!v.trim()}>Save</button>
          <button type="button" className="btn small ghost" onClick={() => void call("/api/money/milestone", { goalId, id: m.id, n: (m.value ?? 0) + 1 })}>+1</button>
        </form>
      )}
      {m.input === "amount" && (
        <form
          className="row gap milestone-input"
          onSubmit={(e) => {
            e.preventDefault();
            const n = typedRupees(v) ?? (v.trim() === "0" ? 0 : null);
            if (n === null) return;
            void call("/api/money/milestone", { goalId, id: m.id, amount: n }).then(() => setV(""));
          }}
        >
          <input className="input" inputMode="decimal" placeholder="₹ actually set aside" value={v} onChange={(e) => setV(e.target.value)} aria-label={`${m.metric}: amount actually set aside`} />
          <button className="btn small" disabled={!v.trim()}>Save</button>
        </form>
      )}
      {m.input === "verified" && (
        <span className="row gap milestone-input">
          {m.verified ? (
            <button className="btn small ghost" onClick={() => void call("/api/money/milestone", { goalId, id: m.id, verified: false })}>Undo done</button>
          ) : (
            <button className="btn small" onClick={() => void call("/api/money/milestone", { goalId, id: m.id, verified: true })}>Done, I have it</button>
          )}
        </span>
      )}
    </li>
  );
}

/** Things the plan has rules for: tell Nikki and she proposes the next steps. */
function SomethingChanged({ call, actions }: { call: (url: string, body?: unknown) => Promise<boolean>; actions: AppActions }) {
  const [note, setNote] = useState("");
  const send = (rule: string) =>
    void call("/api/money/event", { rule, note: note.trim() || undefined }).then((ok) => {
      if (ok) {
        setNote("");
        actions.toast({ text: "Noted. Nikki added the next steps to your tasks for today." });
      }
    });
  return (
    <section className="card area-section" aria-label="Something changed">
      {head2("Something changed?", "Tell Nikki and she adds the plan's next steps to your tasks. You can also just say it in chat.")}
      <input className="input" placeholder="A few words (optional), e.g. interview with Acme on Monday" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What changed" maxLength={200} />
      <div className="row gap wrap">
        <button className="btn small ghost" onClick={() => send("JOB-INTERVIEW")}>Interview</button>
        <button className="btn small ghost" onClick={() => send("JOB-OFFER")}>Job offer</button>
        <button className="btn small ghost" onClick={() => send("COACH-CHANGE")}>Coaching client change</button>
        <button className="btn small ghost" onClick={() => send("PROPERTY-OFFER")}>Property offer</button>
        <button className="btn small ghost" onClick={() => send("MOVE-GAP")}>Move costs changed</button>
      </div>
    </section>
  );
}

function head2(title: string, sub: string) {
  return (
    <span>
      <h3 className="h3">{title}</h3>
      <p className="section-sub">{sub}</p>
    </span>
  );
}

/** Sunday's five minutes: cash this week, bills in the next 7 days, how the goals stand, three priorities. */
function WeekReviewCard({ r, today, onDone }: { r: WeekReview; today: string; onDone: () => void }) {
  const change = r.cashNow !== null && r.cashWeekAgo !== null ? r.cashNow - r.cashWeekAgo : null;
  return (
    <section className="card area-section week-review" aria-label="Weekly review">
      {head2("Your weekly review", "Five minutes: your cash, what's due, how you're doing against your plan, and what matters most this week.")}
      <ul className="money-lines">
        <li><span>Cash now</span><span>{r.cashNow !== null ? rupees(r.cashNow) : "not known"}</span></li>
        {change !== null && <li><span>Change since last Sunday</span><span>{`${change >= 0 ? "+" : "−"}${rupees(Math.abs(change))}`}</span></li>}
        {r.bills.map((b, i) => (
          <li key={i}><span>Due {dayWord(b.date, today)}: {b.title}</span><span>{rupees(b.amount)}</span></li>
        ))}
        {!r.bills.length && <li><span>No bills with a date in the next 7 days</span><span></span></li>}
      </ul>
      {r.vsPlan.length > 0 && (
        <>
          <p className="small"><strong>Compared with your plan</strong></p>
          {r.vsPlan.map((l) => <p key={l} className="small">{l}</p>)}
        </>
      )}
      {r.priorities.length > 0 && (
        <>
          <p className="small"><strong>This week's priorities</strong></p>
          <ol className="small review-priorities">
            {r.priorities.map((p, i) => <li key={i}>{p}</li>)}
          </ol>
        </>
      )}
      <div className="row gap"><button className="btn small primary" onClick={onDone}>Review done</button></div>
    </section>
  );
}

/** The next 30 days, drafted from where things stand. Nothing is added until you approve. */
const MONTH = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });

/** Why the balance changed more than what you told Nikki: she works it out from the bank balance itself. */
function BalanceGapNote({ g, cash, today }: { g: { since: string; sinceAmount: number; expected: number; gap: number }; cash: { asOfDate: string }; today: string }) {
  const up = g.gap > 0;
  return (
    <p className="small money-gap">
      Nikki expected {rupees(g.expected)}: your {dayWord(g.since, today)} balance of {rupees(g.sinceAmount)}, plus and minus what you told her since. Your bank says {rupees(g.expected + g.gap)}{cash.asOfDate === today ? " today" : ` on ${dayWord(cash.asOfDate, today)}`}, so {rupees(Math.abs(g.gap))} {up ? "more came in (or less went out)" : "more went out (or less came in)"} than you told her. Nikki goes by your bank.
    </p>
  );
}

/** The month ahead (27 Dec review): the same rules as "Where you stand", every bill listed, the EMI on its own. */
function MonthAdviceCard({ a, call }: { a: MonthAdvice; call: (url: string, body?: unknown) => Promise<boolean> }) {
  const cap = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);
  const left = a.income - a.bills - a.budget;
  const intro = a.fromPlan
    ? `${MONTH(a.month)} by your plan, with the bills Nikki knows today.`
    : `From what you spent in ${MONTH(a.basedOn)}${a.soFar ? " so far" : ""}. ${a.approved ? "You approved it; your spending limit uses it." : "Nothing changes until you approve it."}`;
  return (
    <section className="card area-section month-advice" aria-label="The month ahead">
      {head2(a.fromPlan ? `${MONTH(a.month)} at a glance` : `${MONTH(a.month)}: Nikki's money plan`, intro)}
      <ul className="money-lines">
        <li><span>Coming in ({a.incomeBasis})</span><span>{a.income > 0 ? rupees(a.income) : "not known"}</span></li>
        {a.billList.map((b, i) => (
          <li key={i}><span>− {b.title}</span><span>{rupees(b.amount)}</span></li>
        ))}
        <li><span>− Everyday spending ({a.budgetBasis})</span><span>{rupees(a.budget)}</span></li>
        <li className="total"><span>{left >= 0 ? (a.fromPlan ? "Left over: your savings" : "Left over") : "Short by"}</span><span>{rupees(Math.abs(left))}</span></li>
        {a.emiIfDue && (
          <li className="warn"><span>Separately: if the bank doesn't pause the education loan EMI, {rupees(a.emiIfDue.amount)} more</span><span>{a.emiIfDue.after >= 0 ? `${rupees(a.emiIfDue.after)} left` : `short ${rupees(-a.emiIfDue.after)}`}</span></li>
        )}
      </ul>
      {!a.fromPlan && (a.reserve > 0 || a.extra > 0) && (
        <ul className="money-lines">
          {a.reserve > 0 && <li><span>Of what's left: keep as a reserve for surprises</span><span>{rupees(a.reserve)}</span></li>}
          {a.extra > 0 && <li><span>{a.extraTo === "savings" ? "Of what's left: to savings" : `Of what's left: extra on ${a.extraTo}. ${a.extraWhy}`}</span><span>{rupees(a.extra)}</span></li>}
        </ul>
      )}
      {a.lines.filter((l) => !(a.emiIfDue && l.startsWith("If the bank doesn't pause"))).map((l) => <p key={l} className="small">{l}</p>)}
      {a.emiIfDue && <p className="small muted">When you tell Nikki the bank has agreed to pause the EMI, the yellow line goes away.</p>}
      {a.categories.length > 0 && (
        <details>
          <summary className="section-summary">By category</summary>
          <ul className="money-cats">
            {a.categories.map((c) => (
              <li key={c.category}><span>{cap(c.category)}</span><span className="muted small">{rupees(c.lastMonth)} last month</span><span>{rupees(c.proposed)}</span></li>
            ))}
          </ul>
        </details>
      )}
      {!a.approved && !a.fromPlan && <button className="btn small primary" onClick={() => void call("/api/money/month-advice")}>Approve {MONTH(a.month)}'s plan</button>}
    </section>
  );
}

function NextPlanCard({ p, today, call }: { p: NextPlanDraft; today: string; call: (url: string, body?: unknown) => Promise<boolean> }) {
  const [all, setAll] = useState(false);
  const sessions = p.items.filter((i) => i.session).length;
  const rest = p.items.filter((i) => !i.session);
  const shown = all ? rest : rest.slice(0, 8);
  return (
    <section className="card area-section next-plan" aria-label="Next 30 days">
      {head2(`Next 30 days: ${dayWord(p.from, today)} to ${dayWord(p.to, today)}`, "Drafted by Nikki from where things stand. Approve it and it joins your plan; your original plan stays as it was.")}
      <p className="small">{p.items.length} steps, including {sessions} coaching sessions on the same weekdays as now.</p>
      <ul className="dash-list">
        {shown.map((i, n) => (
          <li key={n} className="dash-row"><span className="dash-row-main"><span className="dash-row-title">{i.title}</span><span className="dash-row-detail">{dayWord(i.date, today)}</span></span></li>
        ))}
      </ul>
      {rest.length > 8 && <button className="btn small ghost" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${rest.length}`}</button>}
      <div className="row gap">
        <button className="btn small primary" onClick={() => void call("/api/money/next-plan", { action: "approve" })}>Approve the next 30 days</button>
        <button className="btn small ghost" onClick={() => void call("/api/money/next-plan", { action: "skip" })}>Not now</button>
      </div>
    </section>
  );
}

/** Month-end cash: the plan (dashed grey, for reference) and what actually happened (orange). Hover a point for its value. */
function PlanChart({ months, closed }: { months: { month: string; closing: number }[]; closed: { month: string; closing: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (months.length < 2) return null;
  const W = 640, H = 200, L = 64, R = 16, T = 16, B = 28;
  const max = Math.max(...months.map((m) => m.closing), ...closed.map((c) => c.closing), 1);
  const x = (i: number) => L + (i * (W - L - R)) / (months.length - 1);
  const y = (v: number) => T + (H - T - B) * (1 - Math.max(0, v) / max);
  const plan = months.map((m, i) => `${i ? "L" : "M"}${x(i)},${y(m.closing)}`).join(" ");
  const actualPts = months.map((m, i) => ({ i, c: closed.find((c) => c.month === m.month) })).filter((p) => p.c);
  const actual = actualPts.map((p, n) => `${n ? "L" : "M"}${x(p.i)},${y(p.c!.closing)}`).join(" ");
  const ticks = [0, max / 2, max];
  return (
    <figure className="money-chart">
      <figcaption className="small">
        Month-end cash: <span className="key plan">plan</span> <span className="key actual">actual</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Month-end cash, plan and actual. The table below has every figure.">
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="grid" />
            <text x={L - 8} y={y(t) + 4} textAnchor="end" className="axis">{rupees(Math.round(t / 100) * 100)}</text>
          </g>
        ))}
        {months.map((m, i) => (
          <text key={m.month} x={x(i)} y={H - 8} textAnchor="middle" className="axis">{monthWord(m.month).slice(0, 3)}</text>
        ))}
        <path d={plan} className="line plan" />
        {actual && <path d={actual} className="line actual" />}
        {actualPts.map((p) => <circle key={p.i} cx={x(p.i)} cy={y(p.c!.closing)} r={5} className="dot actual" />)}
        {months.map((m, i) => (
          <rect key={m.month} x={x(i) - (W - L - R) / (months.length - 1) / 2} y={T} width={(W - L - R) / (months.length - 1)} height={H - T - B} fill="transparent" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(i)} tabIndex={-1} />
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="crosshair" />}
      </svg>
      {hover !== null && (
        <p className="chart-tip small">
          {monthWord(months[hover].month)}: plan {rupees(months[hover].closing)}
          {closed.find((c) => c.month === months[hover].month) ? ` · actual ${rupees(closed.find((c) => c.month === months[hover].month)!.closing)}` : " · not closed yet"}
        </p>
      )}
    </figure>
  );
}
