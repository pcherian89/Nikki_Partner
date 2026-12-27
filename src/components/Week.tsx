import { useState } from "react";
import { AreaTag } from "./AreaTag";
import type { AppState, Meeting, Task } from "../../shared/types";
import type { AppActions } from "../App";
import { calTag } from "../calTag";
import { fmtDate, fmtDuration, fmtRange, fmtTime } from "../util";
import { ProposalCard } from "./ProposalCard";
import { useCompletion, useMoveTask } from "./Today";
import { MoveSheet } from "./MoveSheet";
import { useHandling } from "./Handling";

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekdayShort = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", timeZone: "UTC" });
const dayNum = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });

/** A proposal that spreads several tasks across days (no timed plan) belongs to the week view. */
export const isWeekProposal = (p: AppState["proposal"]) =>
  !!p && !p.plan && p.taskChanges.filter((c) => c.change === "update" && c.plannedDate).length >= 2;

export function Week({ state, actions, onOpenDay, busy }: { state: AppState; actions: AppActions; onOpenDay: (d: "today" | "tomorrow") => void; busy: boolean }) {
  const complete = useCompletion(state, actions);
  const days = Array.from({ length: 7 }, (_, i) => addDays(state.today, i));
  const end = days[6];
  const later = addDays(state.today, 30);
  const meetingsOn = (d: string): Meeting[] =>
    d === state.today ? state.meetings : d === state.tomorrow.date ? state.tomorrow.meetings : state.upcoming.filter((m) => m.date === d);
  const open = state.tasks.filter((t) => t.type === "action" && t.status !== "done");
  const plannedOn = (d: string) => {
    const ids = new Set(state.days.find((x) => x.date === d)?.openIds ?? []);
    const earlier = d === state.today ? open.filter((t) => t.plannedDate != null && t.plannedDate < state.today && !ids.has(t.id)) : [];
    return [...open.filter((t) => ids.has(t.id)), ...earlier];
  };
  const dueOn = (d: string) => state.tasks.filter((t) => t.status !== "done" && t.deadline === d);
  const overdueDeadlines = state.tasks.filter((t) => t.status !== "done" && t.deadline && t.deadline < state.today);
  const inTodayPlan = new Set(state.plan?.blocks.map((b) => b.taskId).filter(Boolean));
  const unscheduled = open.filter((t) => !t.plannedDate && !inTodayPlan.has(t.id));
  const laterItems = [
    ...state.upcoming.filter((m) => m.date > end && m.date <= later).map((m) => ({ key: m.id, date: m.date, text: m.title, time: fmtRange(m.start, m.end), kind: "event" as const })),
    ...state.tasks
      .filter((t) => t.status !== "done" && t.deadline && t.deadline > end && t.deadline <= later)
      .map((t) => ({ key: t.id, date: t.deadline!, text: t.title, time: "", kind: "deadline" as const })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  const proposal = isWeekProposal(state.proposal) ? state.proposal : null;

  const setPlanned = (t: Task, d: string | null) => actions.mutate("PATCH", `/api/tasks/${t.id}`, { plannedDate: d });
  const [moving, setMoving] = useState<Task | null>(null);
  // Commitments both ways, on the day they're due (overdue ones on today), like Today and Tomorrow.
  const { data: handling } = useHandling();
  const commitsOn = (d: string, first: boolean) =>
    ((handling?.commitments ?? []) as { id: string; status: string; due: string | null; direction: string; who: string; what: string }[]).filter((c) => c.status === "open" && c.direction !== "mine" && c.due && (c.due === d || (first && c.due < d)));
  const move = useMoveTask(state, actions, complete);

  return (
    <>
      <div className="today-head">
        <div>
          <h2 className="h2">Next 7 days</h2>
          <div className="muted small">
            {dayNum(days[0])} – {dayNum(end)}
          </div>
        </div>
        <button className="btn" onClick={() => actions.focusComposer("Help me spread my open tasks across this week. ")} disabled={busy}>
          Plan week
        </button>
      </div>

      {moving && (
        <MoveSheet
          title={moving.title}
          choices={["today", "tomorrow", "pick", "someday", "done"]}
          minDate={state.today}
          onClose={() => setMoving(null)}
          onPick={(c, d) => {
            const t = moving;
            setMoving(null);
            move(t, c, d);
          }}
        />
      )}
      {proposal && <ProposalCard state={state} proposal={proposal} actions={actions} onShowPlan={() => window.scrollTo({ top: 0, behavior: "smooth" })} />}

      <div className="week">
        {days.map((d, i) => {
          const meetings = meetingsOn(d);
          const planned = plannedOn(d);
          // A task already listed on this day shows its Due/Overdue tag there, not a second time as a deadline line.
          const due = [...dueOn(d), ...(i === 0 ? overdueDeadlines : [])].filter((t) => !planned.some((p) => p.id === t.id));
          const rems = state.reminders.filter((r) => (r.status === "pending" || r.status === "due") && (r.localDate === d || (i === 0 && r.localDate < d)));
          const commits = state.workspace === "demo" ? [] : commitsOn(d, i === 0);
          const dayPlan = d === state.today ? state.plan : d === state.tomorrow.date ? state.tomorrow.plan : null;
          const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : weekdayShort(d);
          const sum = state.days.find((x) => x.date === d);
          const empty = !meetings.length && !planned.length && !due.length && !dayPlan && !rems.length && !commits.length;
          return (
            <section key={d} className={`week-day ${i === 0 ? "is-today" : ""}`}>
              <div className="week-date">
                <strong>{label}</strong>
                <span className="muted small">{dayNum(d)}</span>
                {sum && sum.openIds.length > 0 && (
                  <span className="muted small">
                    {sum.remainingMinutes > 0 ? `${fmtDuration(sum.remainingMinutes)} estimated` : `${sum.openIds.length} task${sum.openIds.length === 1 ? "" : "s"}`}
                    {sum.unknownEstimates && sum.remainingMinutes > 0 ? ` · ${sum.unknownEstimates} no estimate` : ""}
                  </span>
                )}
              </div>
              <div className="week-items">
                {dayPlan && (
                  <button className="week-plan" onClick={() => onOpenDay(i === 0 ? "today" : "tomorrow")}>
                    <span className="tag">Plan</span> View the plan →
                  </button>
                )}
                {meetings.map((m) => (
                  <div key={m.id} className="week-item event">
                    <span className="agenda-dot" aria-hidden />
                    <span>
                      <span className="muted small">{fmtRange(m.start, m.end)} · </span>
                      {m.title} <AreaTag ids={[`meeting:${m.id}`]} map={state.itemAreas} />
                    </span>
                    {m.source === "calendar" ? (
                      <span className="tag subtle cal-tag">{calTag(m)}</span>
                    ) : (
                      <button className="icon-btn small-x" aria-label={`Delete ${m.title}`} onClick={() => confirm(`Delete “${m.title}”?`) && actions.mutate("DELETE", `/api/meetings/${m.id}`)}>
                        ×
                      </button>
                    )}
                  </div>
                ))}
                {rems.map((r) => (
                  <div key={`rem-${r.id}`} className="week-item reminder">
                    <span aria-hidden>🔔</span>
                    <span>
                      <span className="muted small">{fmtTime(r.localTime)} · </span>
                      {r.title} <AreaTag ids={[`reminder:${r.id}`, ...(r.taskId ? [`task:${r.taskId}`] : [])]} map={state.itemAreas} />
                      {r.status === "due" && <span className="tag warn">Due</span>}
                    </span>
                  </div>
                ))}
                {commits.map((c) => (
                  <div key={`c-${c.id}`} className="week-item commitment">
                    <span className="agenda-dot" aria-hidden />
                    <span>
                      {`${c.who || "Someone"} owes you: ${c.what}`}{" "}
                      <span className={`tag ${c.due! < state.today ? "warn" : "subtle"}`}>{c.due! < state.today ? "Overdue" : "Owed to you"}</span>
                    </span>
                  </div>
                ))}
                {due.map((t) => (
                  <div key={`due-${t.id}`} className="week-item deadline">
                    <span className="agenda-dot" aria-hidden />
                    <span>
                      {t.title} <AreaTag ids={[`task:${t.id}`]} map={state.itemAreas} /> <span className="tag warn">{t.deadline! < state.today ? "Overdue" : "Due"}</span>
                    </span>
                  </div>
                ))}
                {planned.map((t) => (
                  <div key={t.id} className="week-item task">
                    <input type="checkbox" className="check small" checked={t.status === "done"} onChange={(e) => complete(t, e.target.checked)} aria-label={`Mark ${t.title} done`} />
                    <span>
                      {t.title} <AreaTag ids={[`task:${t.id}`]} map={state.itemAreas} />
                      {t.priority === "high" && <span className="tag">High</span>}
                      {t.deadline && t.deadline <= d && <span className="tag warn">{t.deadline < state.today ? "Overdue" : "Due"}</span>}
                      {t.plannedDate && t.plannedDate < state.today && <span className="tag subtle">from {fmtDate(t.plannedDate, false)}</span>}
                      {t.estimateMinutes ? <span className="muted small"> · {fmtDuration(t.estimateMinutes)}</span> : null}
                    </span>
                    <button className="icon-btn" aria-label={`Move ${t.title}`} onClick={() => setMoving(t)}>
                      ⋯
                    </button>
                  </div>
                ))}
                {empty && <span className="muted small week-free">Free</span>}
              </div>
            </section>
          );
        })}
      </div>

      {unscheduled.length > 0 && (
        <div className="card">
          <h3 className="h3">Unscheduled ({unscheduled.length})</h3>
          <ul className="plain-list">
            {unscheduled.map((t) => (
              <li key={t.id} className="unscheduled-row">
                <span>
                  {t.title} <AreaTag ids={[`task:${t.id}`]} map={state.itemAreas} />
                  {t.deadline && <span className="tag warn">Due {fmtDate(t.deadline, false)}</span>}
                </span>
                <select className="small-select" value="" onChange={(e) => e.target.value && setPlanned(t, e.target.value)} aria-label={`Plan ${t.title} for a day`}>
                  <option value="">Do on…</option>
                  {days.map((d, i) => (
                    <option key={d} value={d}>
                      {i === 0 ? "Today" : i === 1 ? "Tomorrow" : `${weekdayShort(d)} ${dayNum(d)}`}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </div>
      )}

      <AddEvent state={state} actions={actions} />

      {laterItems.length > 0 && (
        <div className="card">
          <h3 className="h3">Next 30 days</h3>
          <ul className="plain-list compact">
            {laterItems.map((i) => (
              <li key={i.key} className={`agenda-item ${i.kind}`}>
                <span className="agenda-dot" aria-hidden />
                <span>
                  <span className="muted small">
                    {fmtDate(i.date)}
                    {i.time ? ` · ${i.time}` : ""} ·{" "}
                  </span>
                  {i.text}
                  {i.kind === "deadline" && <span className="tag warn">Due</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function AddEvent({ state, actions }: { state: AppState; actions: AppActions }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ title: "", date: "", start: "", end: "" });
  if (!open) {
    return (
      <button className="btn ghost add-event" onClick={() => setOpen(true)}>
        + Add a meeting or event
      </button>
    );
  }
  return (
    <form
      className="card meeting-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await actions.mutate("POST", "/api/meetings", form)) {
          setOpen(false);
          setForm({ title: "", date: "", start: "", end: "" });
        }
      }}
    >
      <input placeholder="What is it?" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Title" />
      <input type="date" min={state.today} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} aria-label="Date" />
      <input type="time" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} aria-label="Start" />
      <input type="time" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} aria-label="End" />
      <button className="btn small primary" disabled={!form.title || !form.date || !form.start || !form.end}>
        Add
      </button>
      <button type="button" className="btn small ghost" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </form>
  );
}
