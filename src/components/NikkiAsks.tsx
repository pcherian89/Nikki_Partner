import { useState } from "react";
import type { AppState } from "../../shared/types";
import type { AppActions } from "../App";
import { api } from "../api";
import { AskRow } from "./MoneySection";

/**
 * One place to answer Nikki (27 Dec, one brain): the money questions (today's balance, the bank's reply, a bill paid?)
 * and the land sale's decisions sit in Home's "Needs your decision", each with its answer right beside it, instead of
 * a second list inside the Money card.
 */

export const LAND_EVENT = "nikki:open-land";
export const openLand = () => window.dispatchEvent(new Event(LAND_EVENT));

export function askCount(state: AppState): number {
  return (state.money?.asks.length ?? 0) + (state.land?.decisions.length ?? 0);
}

export function NikkiAsks({ state, actions }: { state: AppState; actions: AppActions }) {
  const asks = state.money?.asks ?? [];
  const decisions = state.land?.decisions ?? [];
  if (!asks.length && !decisions.length) return null;
  return (
    <div className="nikki-asks">
      {asks.map((a) => (
        <div key={`${a.kind}:${a.id ?? ""}`} className="nikki-ask">
          <span className="dash-tag k-money">Money</span>
          <AskRow ask={a} actions={actions} />
        </div>
      ))}
      {decisions.map((d) => (
        <div key={d.key} className="nikki-ask">
          <span className="dash-tag k-land">Land sale</span>
          <LandDecision d={d} actions={actions} />
        </div>
      ))}
    </div>
  );
}

function LandDecision({ d, actions }: { d: { key: string; text: string; choices: string[] }; actions: AppActions }) {
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (url: string, body: unknown, done: string) => {
    setBusy(true);
    try {
      await api("POST", url, body);
      await actions.mutate("GET", "/api/state");
      actions.toast({ text: done });
    } catch (e) {
      actions.toast({ text: (e as Error).message || "That didn't work.", tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="money-ask">
      <p className="money-ask-q">{d.text}</p>
      {d.key === "deadline" ? (
        <form className="row gap" onSubmit={(e) => { e.preventDefault(); if (date) void send("/api/land/settings", { deadline: date }, "Deadline saved. Checkpoints are set."); }}>
          <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date the sale money is needed" />
          <button className="btn small primary" disabled={busy || !date}>Save</button>
        </form>
      ) : (
        <div className="row gap wrap">
          {d.choices.map((c, i) => (
            <button key={c} className={`btn small ${i ? "ghost" : ""}`} disabled={busy} onClick={() => void send("/api/land/decide", { key: d.key, choice: c }, "Noted.")}>{c}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Home's one line for the land sale, under Money: where it stands and today's tasks. */
export function LandLine({ state, onOpen }: { state: AppState; onOpen: () => void }) {
  if (state.workspace !== "personal" || !state.land) return null;
  const l = state.land;
  return (
    <button type="button" className="dash-card land-line" onClick={onOpen} aria-label="Open Land sale">
      <span className="dash-title">Land sale</span>
      <span className="muted">{l.active && l.brokers.length ? l.line : "Add your brokers to start tracking the sale."}</span>
      <span className="chip-link">Open →</span>
    </button>
  );
}
