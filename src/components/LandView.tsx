import { useCallback, useEffect, useState } from "react";
import type { AppState, LandBroker, LandStage, LandState } from "../../shared/types";
import type { AppActions } from "../App";
import { api } from "../api";
import { dayWord } from "../money";

/**
 * The land sale page (plan approved 24 Dec). The goal, the targets counted from the broker cards, the realistic timeline counted forward (28 Dec; formerly worked
 * back from your deadline), and one card per broker. Nikki writes the message; you copy it, send it in WhatsApp yourself
 * and tap Sent. She never contacts anyone, and sale money never counts as cash until it arrives.
 */

const STAGES: { id: LandStage; word: string }[] = [
  { id: "not_contacted", word: "Not contacted" },
  { id: "message_sent", word: "Message sent" },
  { id: "replied", word: "Replied" },
  { id: "working", word: "Working on it" },
  { id: "buyer_enquiry", word: "Buyer enquiry" },
  { id: "site_visit", word: "Site visit" },
  { id: "not_fit", word: "Not a fit" },
];
const QUESTIONS = ["Handled 5 acres or more in this area?", "Completed sales of similar land?", "Buyers looking for large plots now?", "Can market the whole plot without splitting it?", "Brokerage fee and terms?"];

export function LandView({ state, actions, onBack, backLabel = "Back" }: { state: AppState; actions: AppActions; onBack: () => void; backLabel?: string }) {
  const [land, setLand] = useState<LandState | null>(null);
  const [paste, setPaste] = useState("");
  const [deadline, setDeadline] = useState("");
  const [busy, setBusy] = useState(false);
  const today = state.today;

  const run = useCallback(
    async (method: string, url: string, body?: unknown, done?: string) => {
      setBusy(true);
      try {
        const r = await api<{ land: LandState }>(method, url, body);
        setLand(r.land);
        if (done) actions.toast({ text: done });
        void actions.mutate("GET", "/api/state");
        return true;
      } catch (e) {
        actions.toast({ text: (e as Error).message || "That didn't work. Try again.", tone: "error" });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [actions],
  );
  useEffect(() => {
    void api<{ land: LandState }>("GET", "/api/land").then((r) => setLand(r.land)).catch(() => setLand(null));
  }, []);

  if (!land) return <div className="dash area-view land-view"><p className="muted">Loading…</p></div>;

  return (
    <div className="dash area-view land-view">
      <button className="link small" onClick={onBack}>← {backLabel}</button>
      <div className="area-head">
        <h1 className="dash-title">Land sale</h1>
        <p className="muted small">Find the right broker and buyer for your land. Nikki tracks every broker, writes the messages and reminds you when to follow up. You send every message yourself. Sale money never counts as cash until it is in your account.</p>
      </div>

      <section className="card area-section" aria-label="Deadline">
        <h2 className="section-title">Timeline and deadline</h2>
        <p className="muted small">A realistic timeline from when outreach starts ({dayWord(land.start, today)}), using typical ranges for selling a large rural plot. They are not promises: a quick buyer is faster, a slow market slower. A stage turns done when the broker cards show it.</p>
        <ul className="money-lines land-timeline">
          <li className="muted small"><span>Stage</span><span>Earliest · likely</span></li>
          {land.checkpoints.map((c) => (
            <li key={c.label} className={c.late ? "warn" : ""}><span>{c.label}</span><span>{c.done ? "done" : `${dayWord(c.earliest, today)} · ${dayWord(c.likely, today)}`}</span></li>
          ))}
        </ul>
        {land.deadline ? (
          <>
            <p>You need the money by <b>{dayWord(land.deadline, today)}</b>.</p>
            {land.deadlineNote && <p className={`small${land.deadline < (land.checkpoints.at(-1)?.earliest ?? "") ? " land-warn" : ""}`}>{land.deadlineNote}</p>}
            <button className="link small" onClick={() => void run("POST", "/api/land/settings", { deadline: null })}>Change the deadline</button>
          </>
        ) : (
          <form className="row gap wrap" onSubmit={(e) => { e.preventDefault(); if (deadline) void run("POST", "/api/land/settings", { deadline }, "Deadline saved."); }}>
            <p className="muted small" style={{ flexBasis: "100%" }}>By what date do you need the sale money in your account? Nikki won't guess this. She tells you whether it fits the timeline above.</p>
            <input className="input" type="date" value={deadline} min={today} onChange={(e) => setDeadline(e.target.value)} aria-label="Date the sale money is needed" />
            <button className="btn small primary" disabled={busy || !deadline}>Save deadline</button>
          </form>
        )}
      </section>

      {land.brokers.length > 0 && (
        <section className="card area-section" aria-label="Targets">
          <h2 className="section-title">Targets for the first round</h2>
          <p className="muted small">Counted from the broker cards, so you never update them by hand. Review on {dayWord(land.review, today)}.</p>
          <ul className="land-counters">
            {land.counters.map((c) => (
              <li key={c.key} className={c.n >= c.target ? "met" : c.by < today ? "late" : ""}>
                <strong>{c.n}<span>/{c.target}</span></strong>
                <span>{c.label}</span>
                <span className="muted small">by {dayWord(c.by, today)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {land.decisions.filter((d) => d.choices.length).length > 0 && (
        <section className="card area-section" aria-label="Needs your decision">
          <h2 className="section-title">Needs your decision</h2>
          {land.decisions.filter((d) => d.choices.length).map((d) => (
            <div key={d.key} className="money-ask">
              <p className="money-ask-q">{d.text}</p>
              <div className="row gap wrap">
                {d.choices.map((c, i) => (
                  <button key={c} className={`btn small ${i ? "ghost" : ""}`} disabled={busy} onClick={() => void run("POST", "/api/land/decide", { key: d.key, choice: c }, "Noted.")}>{c}</button>
                ))}
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="card area-section" aria-label="Brokers">
        <h2 className="section-title">Brokers</h2>
        {land.brokers.length === 0 && <p className="muted small">No brokers yet. Paste your list below, one per line: name, place, phone, and A or B for priority.</p>}
        <ul className="land-brokers">
          {land.brokers.map((b) => (
            <BrokerCard key={b.id} b={b} today={today} busy={busy} run={run} actions={actions} />
          ))}
        </ul>
        <form className="land-add" onSubmit={(e) => { e.preventDefault(); if (paste.trim()) void run("POST", "/api/land/brokers", { text: paste }, "Brokers added. Their first messages are planned on Today.").then((ok) => ok && setPaste("")); }}>
          <textarea className="input" rows={3} placeholder={"One per line, e.g.\nRavi Lands, Kattappana, 98xxxxxxxx, A"} value={paste} onChange={(e) => setPaste(e.target.value)} aria-label="Add brokers, one per line" />
          <button className="btn small" disabled={busy || !paste.trim()}>Add brokers</button>
        </form>
      </section>

      <details className="card area-section">
        <summary className="section-title">Your messages</summary>
        <MessageEditor label="First message" value={land.message} onSave={(v) => run("POST", "/api/land/settings", { message: v }, "Message saved.")} />
        <MessageEditor label="Follow-up" value={land.followup} onSave={(v) => run("POST", "/api/land/settings", { followup: v }, "Follow-up saved.")} />
        <p className="muted small">{"{name}"} becomes the broker's first name. Keep it free of any mention of money pressure.</p>
      </details>
    </div>
  );
}

function MessageEditor({ label, value, onSave }: { label: string; value: string; onSave: (v: string) => Promise<boolean> }) {
  const [v, setV] = useState(value);
  return (
    <div className="land-msg">
      <label className="small">{label}</label>
      <textarea className="input" rows={3} value={v} onChange={(e) => setV(e.target.value)} aria-label={label} />
      {v !== value && <button className="btn small" onClick={() => void onSave(v)}>Save</button>}
    </div>
  );
}

function BrokerCard({ b, today, busy, run, actions }: { b: LandBroker; today: string; busy: boolean; run: (m: string, u: string, body?: unknown, done?: string) => Promise<boolean>; actions: AppActions }) {
  const [open, setOpen] = useState(false);
  const [fee, setFee] = useState(b.feeTerms);
  const [price, setPrice] = useState(b.priceView);
  const [visit, setVisit] = useState(b.visitOn ?? "");
  const [answers, setAnswers] = useState<Record<string, string>>(b.answers);
  const patch = (body: unknown, done?: string) => run("PATCH", `/api/land/brokers/${b.id}`, body, done);
  const copy = async (kind: "first" | "followup") => {
    try {
      const r = await api<{ text: string }>("GET", `/api/land/brokers/${b.id}/message?kind=${kind}`);
      await navigator.clipboard.writeText(r.text);
      actions.toast({ text: "Copied. Paste it in WhatsApp, send it, then tap Sent." });
    } catch {
      actions.toast({ text: "Couldn't copy. Open the card to see the message.", tone: "error" });
    }
  };
  return (
    <li className={`land-broker stage-${b.stage}`}>
      <div className="row between center-y wrap gap">
        <span>
          <b>{b.name}</b> <span className="muted small">{[b.place, b.phone, `Priority ${b.priority}`].filter(Boolean).join(" · ")}</span>
        </span>
        <select className="input narrow" value={b.stage} disabled={busy} onChange={(e) => void patch({ stage: e.target.value, ...(e.target.value === "site_visit" && visit ? { visitOn: visit } : {}) })} aria-label={`Stage for ${b.name}`}>
          {STAGES.map((s) => <option key={s.id} value={s.id}>{s.word}</option>)}
        </select>
      </div>
      <div className="row gap wrap">
        {b.stage === "not_contacted" && (
          <>
            <button className="btn small" onClick={() => void copy("first")}>Copy message</button>
            <button className="btn small ghost" disabled={busy} onClick={() => void run("POST", `/api/land/brokers/${b.id}/sent`, {}, "Marked sent. A follow-up is planned in 3 working days.")}>Sent</button>
          </>
        )}
        {b.stage === "message_sent" && <button className="btn small ghost" onClick={() => void copy("followup")}>Copy follow-up</button>}
        {b.messagedOn && <span className="muted small">Messaged {dayWord(b.messagedOn, today)}</span>}
        {b.visitOn && <span className="muted small">Site visit {dayWord(b.visitOn, today)}</span>}
        <button className="link small" onClick={() => setOpen((o) => !o)}>{open ? "Close" : "Details"}</button>
      </div>
      {open && (
        <div className="land-details">
          <ol className="land-questions">
            {QUESTIONS.map((q, i) => (
              <li key={q}>
                <span className="small">{q}</span>
                <input className="input" value={answers[String(i)] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [String(i)]: e.target.value }))} onBlur={() => (answers[String(i)] ?? "") !== (b.answers[String(i)] ?? "") && void patch({ answers: { [String(i)]: answers[String(i)] ?? "" } })} aria-label={q} />
              </li>
            ))}
          </ol>
          <label className="small">Fee terms (needed before “Working on it”)</label>
          <input className="input" value={fee} onChange={(e) => setFee(e.target.value)} onBlur={() => fee !== b.feeTerms && void patch({ feeTerms: fee }, "Fee terms saved.")} aria-label="Fee terms" />
          <label className="small">Their view of the price</label>
          <input className="input" value={price} onChange={(e) => setPrice(e.target.value)} onBlur={() => price !== b.priceView && void patch({ priceView: price })} aria-label="Their view of the price" />
          <label className="small">Site visit date</label>
          <div className="row gap">
            <input className="input" type="date" value={visit} onChange={(e) => setVisit(e.target.value)} aria-label="Site visit date" />
            {visit && visit !== (b.visitOn ?? "") && <button className="btn small" onClick={() => void patch({ visitOn: visit, stage: "site_visit" }, "Site visit saved, with a reminder the evening before.")}>Save visit</button>}
          </div>
          <label className="row gap center-y small">
            <input type="checkbox" checked={b.exclusiveAsked} onChange={(e) => void patch({ exclusiveAsked: e.target.checked })} /> Asked for exclusive rights
          </label>
          {b.notes && <p className="muted small land-notes">{b.notes}</p>}
          <div className="row gap">
            <button className="btn small ghost" onClick={() => void patch({ priority: b.priority === "A" ? "B" : "A" })}>Make Priority {b.priority === "A" ? "B" : "A"}</button>
            <button className="btn small ghost danger" onClick={() => { if (confirm(`Remove ${b.name} from the list?`)) void run("DELETE", `/api/land/brokers/${b.id}`, undefined, "Removed."); }}>Remove</button>
          </div>
        </div>
      )}
    </li>
  );
}
