import { openLand } from "./NikkiAsks";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { AppActions } from "../App";
import { openEmailThread } from "./Email";
import { ActionSheet } from "./MoveSheet";
import { AreaIcon } from "./AreaIcon";
import { FillInSheet, fillInFor } from "./FillIn";
import type { AppState } from "../../shared/types";

/**
 * One area of your life: everything open in it, on any day. Tasks, reminders, what others owe you and the emails that
 * need a decision. "No area yet" lists what you haven't sorted. One tap puts any row in an area.
 */

type Row = { id: string; kind: "task" | "reminder" | "commitment" | "meeting"; title: string; detail: string; area: string | null };
type Mail = { id: string; title: string; detail: string; tag: string; sender?: string | null; target?: { type: string; accountId?: string; threadId?: string } };
type Detail = { id: string; name: string; rows: Row[]; emails: Mail[]; areas: { id: string; name: string }[] };

export const AREA_EVENT = "nikki:areas-changed";

export function AreaView({ id, actions, state, onBack, onOpenArea }: { id: string; actions: AppActions; state?: AppState; onBack: () => void; onOpenArea?: (id: string) => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [filling, setFilling] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [pick, setPick] = useState<{ id: string; title: string; sender?: string | null } | null>(null);
  const load = useCallback(async () => {
    try {
      setD(await api<Detail>("GET", `/api/areas/${id}`));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  // Nikki's picture belongs to Home; this page needs the room.
  useEffect(() => {
    document.body.classList.add("area-open");
    return () => document.body.classList.remove("area-open");
  }, []);

  const assign = async (item: { id: string; sender?: string | null }, area: string | null) => {
    try {
      await api("POST", "/api/areas/assign", { id: item.id, area, sender: item.sender ?? null });
      window.dispatchEvent(new Event(AREA_EVENT));
      void load();
      void actions.mutate("GET", "/api/state");
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  const finish = async (r: Row) => {
    try {
      if (r.kind === "task") await actions.mutate("PATCH", `/api/tasks/${r.id.slice(5)}`, { status: "done" });
      else await api("POST", "/api/home/act", { id: r.id, action: r.kind === "commitment" ? "received" : "done", date: null });
      window.dispatchEvent(new Event(AREA_EVENT));
      void load();
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };

  const tasks = d?.rows.filter((r) => r.kind === "task") ?? [];
  const rems = d?.rows.filter((r) => r.kind === "reminder") ?? [];
  const owed = d?.rows.filter((r) => r.kind === "commitment") ?? [];
  const meets = d?.rows.filter((r) => r.kind === "meeting") ?? [];
  const mail = d?.emails ?? [];
  const empty = d && !tasks.length && !rems.length && !owed.length && !mail.length && !meets.length;
  // Same cards, titles and one-line descriptions as Today, Tomorrow and Everything, so a section looks the same everywhere.
  const head = (title: string, sub: string) => (
    <div className="row between center-y">
      <span>
        <h3 className="h3">{title}</h3>
        <p className="section-sub">{sub}</p>
      </span>
    </div>
  );
  const areaBtn = (item: { id: string; title: string; sender?: string | null }, label = "Change area") => (
    <button className="btn tiny ghost quiet" onClick={() => setPick(item)} aria-label={`${label}: ${item.title}`}>
      {label}
    </button>
  );

  return (
    <div className="dash area-view" data-area={id}>
      <div className="area-head">
        <div className="area-title">
          <span className="area-badge" aria-hidden>
            <AreaIcon id={id} size={28} />
          </span>
          <span>
            <h1 className="h2">{d ? d.name : "…"}</h1>
            <p className="muted small">{id === "none" ? "Things you haven't put in an area yet. Tap Change area on each to sort it." : "Everything open in this area, on any day."}</p>
          </span>
        </div>
      </div>
      {id === "personal" && (
        <button className="card area-section land-line" onClick={openLand} aria-label="Open Land sale">
          <span className="section-title">Land sale</span>
          <span className="muted small">Brokers, targets and the sale deadline.</span>
          <span className="chip-link">Open →</span>
        </button>
      )}
      {failed && <p className="muted">Couldn't load this area. Try again in a moment.</p>}
      {empty && id !== "none" && <p className="muted small area-empty">Nothing open in {d!.name} right now. Tell Nikki anything for it, for example “{d!.name.split(" /")[0]} meeting on Monday at 3:30”, and it will show here.</p>}
      {empty && id === "none" && <section className="card area-section"><p className="muted">Everything has an area. Nice.</p></section>}
      {d && (id !== "none" || tasks.length > 0) && (
        <section className="card area-section" aria-label="Tasks">
          {head("Tasks", "Things you need to do")}
          <ul className="dash-list">
            {tasks.map((r) => (
              <li key={r.id} className="dash-row">
                <input type="checkbox" className="check small" aria-label={`Mark ${r.title} done`} onChange={() => void finish(r)} />
                <span className="dash-row-main">
                  <span className="dash-row-title">{r.title}</span>
                  <span className="dash-row-detail">{r.detail}</span>
                </span>
                {state && fillInFor(state, r.id.slice(5)) && (
                  <button className="btn small primary-soft" onClick={() => setFilling(r.id.slice(5))} aria-label={`Fill in the answer for ${r.title}`}>
                    Fill in
                  </button>
                )}
                {areaBtn(r)}
              </li>
            ))}
          </ul>
          {!tasks.length && <p className="muted small">No open tasks here.</p>}
          {state && filling && fillInFor(state, filling) && (
            <FillInSheet
              task={state.tasks.find((t) => t.id === filling) ?? null}
              kind={fillInFor(state, filling)!}
              state={state}
              actions={actions}
              onClose={() => {
                setFilling(null);
                void load();
              }}
            />
          )}
        </section>
      )}
      {d && id !== "none" && (
        <section className="card area-section" aria-label="Schedule">
          {head("Schedule", "Meetings, appointments and events")}
          <ul className="dash-list">
            {meets.map((r) => (
              <li key={r.id} className="dash-row">
                <span className="dash-row-main">
                  <span className="dash-row-title">{r.title}</span>
                  <span className="dash-row-detail">{r.detail}</span>
                </span>
                {areaBtn(r)}
              </li>
            ))}
          </ul>
          {!meets.length && <p className="muted small">No meetings or events for this area.</p>}
        </section>
      )}
      {d && (id !== "none" || rems.length > 0) && (
        <section className="card area-section" aria-label="Reminders">
          {head("Reminders", "Nikki will notify you at these times")}
          <ul className="dash-list">
            {rems.map((r) => (
              <li key={r.id} className="dash-row">
                <span className="dash-row-main">
                  <span className="dash-row-title">{r.title}</span>
                  <span className="dash-row-detail">{r.detail}</span>
                </span>
                {areaBtn(r)}
              </li>
            ))}
          </ul>
          {!rems.length && <p className="muted small">No reminders here.</p>}
        </section>
      )}
      {d && (id !== "none" || owed.length > 0) && (
        <section className="card area-section" aria-label="Owed to you">
          {head("Owed to you", "What other people owe you")}
          <ul className="dash-list">
            {owed.map((r) => (
              <li key={r.id} className="dash-row">
                <span className="dash-row-main">
                  <span className="dash-row-title">{r.title}</span>
                  <span className="dash-row-detail">{r.detail}</span>
                </span>
                <button className="btn tiny ghost" onClick={() => void finish(r)} aria-label={`Received: ${r.title}`}>
                  Received
                </button>
                {areaBtn(r)}
              </li>
            ))}
          </ul>
          {!owed.length && <p className="muted small">Nothing owed to you here.</p>}
        </section>
      )}
      {mail.length > 0 && (
        <section className="card area-section" aria-label="Emails that need a decision">
          {head("Emails", "Emails that need a decision from you")}
          <ul className="dash-list">
            {mail.map((m) => (
              <li key={m.id} className="dash-row">
                <button className="dash-row-main" onClick={() => m.target?.accountId && m.target.threadId && openEmailThread(actions, m.target.accountId, m.target.threadId)}>
                  <span className="dash-tag">{m.tag}</span>
                  <span className="dash-row-title">{m.title}</span>
                  {m.detail && <span className="dash-row-detail">{m.detail}</span>}
                </button>
                {areaBtn(m)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {pick && d && (
        <ActionSheet
          title={`Which area is this? ${pick.title.slice(0, 50)}`}
          note={pick.id.startsWith("email:") ? "Nikki remembers: new email from the same sender starts in this area. Nothing changes in Gmail." : undefined}
          onClose={() => setPick(null)}
          items={[
            ...d.areas.map((a) => ({ label: a.name, run: () => void assign(pick, a.id) })),
            { label: "No area", run: () => void assign(pick, null) },
          ]}
        />
      )}
    </div>
  );
}
