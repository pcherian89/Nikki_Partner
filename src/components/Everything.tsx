import { useEffect, useRef, useState } from "react";
import { TABS } from "../layout/flag";
import { AreaTag } from "./AreaTag";
import type { AppState, Task, TaskPriority, TaskStatus } from "../../shared/types";
import type { AppActions } from "../App";
import { fmtDate, fmtDuration, fmtRange } from "../util";
import { api } from "../api";
import { useHandling } from "./Handling";
import { whenLabel } from "./Reminders";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
import { useCompletion, useMoveTask } from "./Today";
import { StepList } from "./TaskTools";
import { ActionSheet, MoveSheet } from "./MoveSheet";
import { ActualTime } from "./DayRhythm";
import { AutoTextarea } from "./AutoTextarea";
import { takeEdit } from "../editRequest";
import { dueLabel, TaskLinkChips } from "./TaskList";
import { FillInSheet, fillInFor } from "./FillIn";
import { ProjectPage, ProjectsSection } from "./Projects";

type Group = { key: string; title: string; hint: string; items: Task[] };

/**
 * Everything, in plain groups over the same records the rest of Nikki uses (no separate lists): all tasks by when
 * they're due, commitments both ways with what you're waiting for, every reminder, ideas, saved information, and
 * what's completed. Adding is one box: say it in your own words and Nikki files it (task, reminder, commitment,
 * waiting-for or saved information), the same as in the chat.
 */
export function Everything({ state, actions }: { state: AppState; actions: AppActions }) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"auto" | "action" | "idea" | "reference">("auto");
  const complete = useCompletion(state, actions);
  const [openProject, setOpenProject] = useState<string | null>(null);
  const { data: handling, setData: setHandling } = useHandling();
  const live = state.tasks;
  const today = state.today;
  const weekEnd = addDays(today, 6);

  const open = live.filter((t) => t.type === "action" && t.status === "open");
  const byDue = (a: Task, b: Task) => (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999");
  const taskGroups: Group[] = [
    { key: "overdue", title: "Overdue", hint: "", items: open.filter((t) => t.deadline && t.deadline < today).sort(byDue) },
    { key: "week", title: "Due in the next 7 days", hint: "", items: open.filter((t) => t.deadline && t.deadline >= today && t.deadline <= weekEnd).sort(byDue) },
    { key: "later", title: "Due later", hint: "", items: open.filter((t) => t.deadline && t.deadline > weekEnd).sort(byDue) },
    { key: "nodate", title: "No due date", hint: "", items: open.filter((t) => !t.deadline) },
  ];
  const waitingTasks = live.filter((t) => t.status === "waiting" || t.status === "blocked");
  const commitments = ((handling?.commitments ?? []) as Any[]).filter((c) => c.status === "open");
  const mine = commitments.filter((c) => c.direction === "mine");
  const theirs = commitments.filter((c) => c.direction === "theirs");
  const reminders = state.reminders.filter((r) => r.status === "pending" || r.status === "due").sort((a, b) => a.remindAt.localeCompare(b.remindAt));
  const ideas = live.filter((t) => t.type === "idea" && t.status === "open");
  const saved = live.filter((t) => t.type === "reference" && t.status === "open");
  const done = live.filter((t) => t.status === "done").reverse();
  const kept = ((handling?.commitments ?? []) as Any[]).filter((c) => c.status === "done");

  const add = async () => {
    const t = title.trim();
    if (!t) return;
    // Chosen by hand (or no live AI): added exactly as that type, no AI involved.
    if (kind !== "auto" || state.workspace === "demo" || !state.liveAvailable) {
      if (await actions.mutate("POST", "/api/tasks", { title: t, type: kind === "auto" ? "action" : kind })) setTitle("");
      return;
    }
    // Nikki works out what it is (task, reminder, commitment, waiting-for, saved information) and says where it went.
    actions.openChat();
    if (await actions.send(t)) setTitle("");
  };
  const setCommit = async (id: string, status: "done" | "dropped") => {
    try {
      setHandling(await api<Any>("PATCH", `/api/commitments/${id}`, { status }));
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  const commitRow = (c: Any) => (
    <li key={c.id} className="commit-row">
      <span>
        {c.direction === "mine" ? (
          <>
            You promised <strong>{c.who || "someone"}</strong>: {c.what}
          </>
        ) : (
          <>
            <strong>{c.who || "Someone"}</strong> owes you: {c.what}
          </>
        )}
        {c.due ? <span className={`tag ${c.due < today ? "warn" : "subtle"}`}>{c.due < today ? `Overdue (${fmtDate(c.due, false)})` : `By ${fmtDate(c.due, false)}`}</span> : <span className="tag subtle">No date</span>}
        {c.source === "email" && <span className="muted small block">Found in your email</span>}
      </span>
      <span className="row gap">
        <button className="btn small ghost" onClick={() => setCommit(c.id, "done")}>
          {c.direction === "mine" ? "Kept" : "Received"}
        </button>
        <button className="btn small ghost quiet" onClick={() => setCommit(c.id, "dropped")}>
          Drop
        </button>
      </span>
    </li>
  );

  if (openProject) return <ProjectPage state={state} actions={actions} projectId={openProject} onBack={() => setOpenProject(null)} />;

  const count = (n: number) => <span className="muted">({n})</span>;
  const openTotal = open.length;
  return (
    <div className="page">
      <div className="page-head">
        <h1 className="h2">Everything</h1>
        <p className="muted small">Every task, meeting, reminder, idea and saved note in one place, and what others owe you. Today and Week show only their own days.</p>
      </div>
      <form
        className="card add-row capture"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <AutoTextarea
          placeholder="Tell Nikki what you'd like to add, for example “Finish the report by Friday” or “I'm waiting for the revised budget”"
          value={title}
          onChange={setTitle}
          submitOnEnter
          aria-label="Add anything"
        />
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="Add as">
          <option value="auto">Nikki decides</option>
          <option value="action">Task</option>
          <option value="idea">Idea</option>
          <option value="reference">Note</option>
        </select>
        <button className="btn primary" disabled={!title.trim()}>
          Add
        </button>
      </form>
      {/* In the tab layout plans have their own tab (Plans); listing them here too was a second name for the same thing. */}
      {!TABS && <ProjectsSection state={state} actions={actions} onOpen={setOpenProject} />}

      <section className="card list-section" aria-label="All tasks">
        <h2 className="h3">All tasks {count(openTotal)}</h2>
        {!openTotal && <p className="muted small">No open tasks.</p>}
        {taskGroups
          .filter((g) => g.items.length)
          .map((g) => (
            <div key={g.key} className="group">
              <p className={`label small ${g.key === "overdue" ? "warn-text" : ""}`}>
                {g.title} ({g.items.length})
              </p>
              <TaskList items={g.items} state={state} actions={actions} onToggle={complete} />
            </div>
          ))}
      </section>

      <section className="card list-section" aria-label="Schedule">
        {(() => {
          const meets = [...state.meetings.map((m) => ({ ...m, date: m.date ?? state.today })), ...state.tomorrow.meetings.map((m) => ({ ...m, date: m.date ?? state.tomorrow.date })), ...state.upcoming].filter((m, i, a) => a.findIndex((x) => x.id === m.id) === i);
          return (
            <>
              <h2 className="h3">Schedule {count(meets.length)}</h2>
              <p className="section-sub">Meetings, appointments and events from today to the next four weeks.</p>
              {meets.length ? (
                <ul className="plain-list">
                  {meets.map((m) => (
                    <li key={m.id} className="reminder-row">
                      <span className="reminder-text">
                        <span className="muted small">{m.date === state.today ? "Today" : m.date === state.tomorrow.date ? "Tomorrow" : fmtDate(m.date)} · {fmtRange(m.start, m.end)} · </span>
                        <strong>{m.title}</strong> <AreaTag ids={[`meeting:${m.id}`]} map={state.itemAreas} />
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">No meetings or appointments coming up.</p>
              )}
            </>
          );
        })()}
      </section>

      <section className="card list-section" aria-label="All reminders">
        <h2 className="h3">All reminders {count(reminders.length)}</h2>
        {reminders.length ? (
          <ul className="plain-list">
            {reminders.map((r) => (
              <li key={r.id} className={`reminder-row ${r.status}`}>
                <span className="reminder-text">
                  <span className="muted small">{whenLabel(r, state)} · </span>
                  <strong>{r.title}</strong> <AreaTag ids={[`reminder:${r.id}`, ...(r.taskId ? [`task:${r.taskId}`] : [])]} map={state.itemAreas} />
                  {r.status === "due" && <span className="tag warn">Due</span>}
                </span>
                <span className="row gap">
                  <button className="btn small ghost" onClick={() => actions.mutate("POST", `/api/reminders/${r.id}/done`)}>
                    Done
                  </button>
                  <button className="btn small ghost quiet" onClick={() => actions.mutate("POST", `/api/reminders/${r.id}/cancel`)}>
                    Cancel
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">No reminders set.</p>
        )}
      </section>

      <section className="card list-section" aria-label="Owed to you">
        <h2 className="h3">Owed to you {count(theirs.length + waitingTasks.length)}</h2>
        <p className="section-sub">What other people owe you. Promises you made are tasks, marked with who they're for.</p>
        {!theirs.length && !waitingTasks.length && <p className="muted small">Nothing owed to you. Say “I'm waiting for the revised budget from the accountant”.</p>}
        {theirs.length > 0 && <ul className="plain-list">{theirs.map(commitRow)}</ul>}
        {waitingTasks.length > 0 && <TaskList items={waitingTasks} state={state} actions={actions} onToggle={complete} />}
        {mine.filter((c) => !c.taskId).length > 0 && <ul className="plain-list">{mine.filter((c) => !c.taskId).map(commitRow)}</ul>}
      </section>

      <section className="card list-section" aria-label="Ideas">
        <h2 className="h3">Ideas {count(ideas.length)}</h2>
        {ideas.length ? <TaskList items={ideas} state={state} actions={actions} onToggle={complete} /> : <p className="muted small">No ideas saved yet.</p>}
      </section>

      <section className="card list-section" aria-label="Notes and saved information">
        <h2 className="h3">Notes and saved information {count(saved.length)}</h2>
        <p className="section-sub">Details you asked Nikki to keep. What Nikki knows about you and how you like to work is under You (the person icon at the top).</p>
        {saved.length ? <TaskList items={saved} state={state} actions={actions} onToggle={complete} /> : <p className="muted small">Nothing saved yet.</p>}
      </section>

      <section className="card list-section" aria-label="Completed">
        <details>
          <summary className="h3">Completed ({done.length + kept.length})</summary>
          <p className="muted small">Finished tasks, and things you received.</p>
          {done.length > 0 && <TaskList items={done} state={state} actions={actions} onToggle={complete} />}
          {kept.length > 0 && (
            <ul className="plain-list">
              {kept.map((c) => (
                <li key={c.id} className="commit-row done">
                  <span>
                    {c.direction === "mine" ? `You kept your promise to ${c.who || "someone"}: ${c.what}` : `${c.who || "Someone"} delivered: ${c.what}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </details>
      </section>
    </div>
  );
}

function TaskList({ items, state, actions, onToggle }: { items: Task[]; state: AppState; actions: AppActions; onToggle: (t: Task, d: boolean) => void }) {
  return (
    <ul className="task-list">
      {items.map((t) => (
        <TaskRow key={t.id} task={t} state={state} actions={actions} onToggle={onToggle} />
      ))}
    </ul>
  );
}

function TaskRow({ task, state, actions, onToggle }: { task: Task; state: AppState; actions: AppActions; onToggle: (t: Task, d: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!takeEdit(task.id)) return;
    setEditing(true);
    rowRef.current?.scrollIntoView({ block: "center" });
  }, [task.id]);
  const [promoting, setPromoting] = useState(false);
  const [sheet, setSheet] = useState<"actions" | "move" | "fill" | null>(null);
  // A task that asks for figures (card balances, today's balance, the bank's reply) takes them right here (27 Dec):
  // the same Fill in form as Today, so it works wherever the task is listed.
  const fill = task.status === "open" ? fillInFor(state, task.id) : null;
  const move = useMoveTask(state, actions, onToggle);
  const [estimate, setEstimate] = useState("");
  const [f, setF] = useState({
    title: task.title,
    notes: task.notes,
    estimate: task.estimateMinutes ? String(task.estimateMinutes) : "",
    deadline: task.deadline ?? "",
    deadlineTime: task.deadlineTime ?? "",
    priority: task.priority,
    optional: task.optional,
    projectId: task.projectId ?? "",
    milestoneId: task.milestoneId ?? "",
    project: task.project ?? "",
  });
  const inPlan = state.plan?.blocks.some((b) => b.taskId === task.id);

  const save = async () => {
    const ok = await actions.mutate("PATCH", `/api/tasks/${task.id}`, {
      title: f.title.trim(),
      notes: f.notes,
      estimateMinutes: f.estimate ? Math.max(1, Math.round(Number(f.estimate))) : null,
      deadline: f.deadline || null,
      deadlineTime: f.deadline && f.deadlineTime ? f.deadlineTime : null,
      priority: f.priority,
      optional: f.optional,
      projectId: f.projectId || null,
      milestoneId: f.projectId ? f.milestoneId || null : null,
      project: f.project.trim() || null,
    });
    if (ok) setEditing(false);
  };

  return (
    <li ref={rowRef} className={`task-row ${task.status === "done" ? "done" : ""}`}>
      <div className="task-main">
        {task.type === "action" || task.status === "done" ? (
          <input type="checkbox" className="check" checked={task.status === "done"} onChange={(e) => onToggle(task, e.target.checked)} aria-label={`Mark ${task.title} done`} />
        ) : (
          <span className={`type-dot ${task.type}`} aria-hidden />
        )}
        <div className="task-text">
          <span className="slot-title">
            {task.title} <AreaTag ids={[`task:${task.id}`]} map={state.itemAreas} />
          </span>
          <span className="task-meta">
            {task.project && <span className="tag subtle">{task.project}</span>}
            {task.estimateMinutes ? <span className="muted small">{fmtDuration(task.estimateMinutes)}</span> : null}
            {task.priority === "high" && <span className="tag">High</span>}
            {task.priority === "low" && <span className="muted small">Low priority</span>}
            {task.optional && <span className="tag subtle">If time allows</span>}
            {task.deadline && <span className="tag warn">{dueLabel(task, state.today)}</span>}
            {task.plannedDate && task.status !== "done" && <span className="muted small">{task.plannedDate === state.today ? "Today" : task.plannedDate === state.tomorrow.date ? "Tomorrow" : `Planned ${fmtDate(task.plannedDate, false)}`}</span>}
            {inPlan && <span className="tag">Today</span>}
            {task.status === "blocked" && <span className="tag warn">Blocked</span>}
            {task.status === "waiting" && <span className="tag subtle">Waiting</span>}
            <TaskLinkChips task={task} state={state} />
          </span>
          {shownNotes(task) && !editing && <span className="muted small block">{shownNotes(task)}</span>}
          <StepList task={task} actions={actions} compact />
          {task.status === "done" && task.type === "action" && <ActualTime task={task} actions={actions} />}
          {state.drafts.some((d) => d.taskId === task.id) && (
            <button className="link small" onClick={() => actions.openHelper(task.id, "assist")}>
              View drafts ({state.drafts.filter((d) => d.taskId === task.id).length})
            </button>
          )}
        </div>
        <div className="task-actions">
          {fill && (
            <button className="btn small primary-soft" onClick={() => setSheet("fill")} aria-label={`Fill in the answer for ${task.title}`}>
              Fill in
            </button>
          )}
          <button className="icon-btn" aria-label={`Actions for ${task.title}`} onClick={() => setSheet("actions")}>
            ⋯
          </button>
        </div>
      </div>
      {sheet === "fill" && fill && <FillInSheet task={task} kind={fill} state={state} actions={actions} onClose={() => setSheet(null)} />}
      {sheet === "actions" && (
        <ActionSheet
          title={task.title}
          onClose={() => setSheet(null)}
          items={[
            ...(task.type === "idea" && task.status === "open" ? [{ label: "Make it a task", run: () => setPromoting(true) }] : []),
            ...(task.type === "action" && task.status !== "done"
              ? [
                  { label: "Move…", run: () => setSheet("move") },
                  { label: "Break it down", run: () => actions.openHelper(task.id, "breakdown") },
                  { label: "Help me start", run: () => actions.openHelper(task.id, "assist") },
                ]
              : []),
            ...(task.status !== "done" && task.status !== "waiting"
              ? [{ label: "Mark waiting", run: () => actions.mutate("PATCH", `/api/tasks/${task.id}`, { status: "waiting" as TaskStatus }) }]
              : []),
            ...(task.status !== "done" && task.status !== "blocked"
              ? [{ label: "Mark blocked", run: () => actions.mutate("PATCH", `/api/tasks/${task.id}`, { status: "blocked" as TaskStatus }) }]
              : []),
            ...(task.status === "waiting" || task.status === "blocked"
              ? [{ label: "Back to open", run: () => actions.mutate("PATCH", `/api/tasks/${task.id}`, { status: "open" as TaskStatus }) }]
              : []),
            { label: "Edit", run: () => setEditing(true) },
            {
              label: "Delete",
              danger: true,
              run: () => {
                if (confirm(`Delete “${task.title}”?${inPlan ? " It will also be removed from today's plan." : ""}`)) actions.mutate("DELETE", `/api/tasks/${task.id}`);
              },
            },
          ]}
        />
      )}
      {sheet === "move" && (
        <MoveSheet
          title={task.title}
          choices={["today", "tomorrow", "pick", "someday"]}
          minDate={state.today}
          onClose={() => setSheet(null)}
          onPick={(c, d) => {
            setSheet(null);
            move(task, c, d);
          }}
        />
      )}
      {promoting && (
        <form
          className="promote"
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await actions.mutate("PATCH", `/api/tasks/${task.id}`, {
              type: "action",
              status: "open",
              estimateMinutes: estimate ? Math.max(1, Math.round(Number(estimate))) : null,
            });
            if (ok) {
              setPromoting(false);
              actions.toast({ text: "Moved to actions." });
            }
          }}
        >
          <span className="small">First step (min)</span>
          <input type="number" min={5} step={5} placeholder="minutes" value={estimate} onChange={(e) => setEstimate(e.target.value)} aria-label="Estimate in minutes" />
          <button className="btn small primary">Promote</button>
          <button type="button" className="btn small ghost" onClick={() => setPromoting(false)}>
            Cancel
          </button>
        </form>
      )}
      {editing && (
        <form
          className="task-edit"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label className="field">
            <span>Title</span>
            <AutoTextarea value={f.title} onChange={(v) => setF({ ...f, title: v })} submitOnEnter />
          </label>
          <div className="grid-3">
            <label className="field">
              <span>Estimate (min)</span>
              <input type="number" min={1} value={f.estimate} onChange={(e) => setF({ ...f, estimate: e.target.value })} />
            </label>
            <label className="field">
              <span>Deadline (only if real)</span>
              <input type="date" value={f.deadline} onChange={(e) => setF({ ...f, deadline: e.target.value })} />
            </label>
            <label className="field">
              <span>Deadline time</span>
              <input type="time" value={f.deadlineTime} disabled={!f.deadline} onChange={(e) => setF({ ...f, deadlineTime: e.target.value })} />
            </label>
            <label className="field">
              <span>Priority</span>
              <select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value as TaskPriority })}>
                <option value="high">High</option>
                <option value="normal">Normal</option>
                <option value="low">Low</option>
              </select>
            </label>
            <label className="field">
              <span>Project</span>
              <select value={f.projectId} onChange={(e) => setF({ ...f, projectId: e.target.value, milestoneId: "" })}>
                <option value="">None</option>
                {state.projects.filter((p) => p.status !== "archived").map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
            {f.projectId && (
              <label className="field">
                <span>Milestone</span>
                <select value={f.milestoneId} onChange={(e) => setF({ ...f, milestoneId: e.target.value })}>
                  <option value="">None</option>
                  {state.projects.find((p) => p.id === f.projectId)?.milestones.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <label className="check-line">
            <input type="checkbox" checked={f.optional} onChange={(e) => setF({ ...f, optional: e.target.checked })} />
            <span>Only if time allows</span>
          </label>
          <label className="field">
            <span>Notes</span>
            <textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
          </label>
          <div className="row gap">
            <button className="btn small primary" disabled={!f.title.trim()}>
              Save
            </button>
            <button type="button" className="btn small ghost" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

/** A task's notes as worth reading: without a first line that repeats the title, "Outcome: Done." and the plan's internal item code. */
function shownNotes(task: { title: string; notes: string }): string {
  return task.notes
    .split("\n")
    .filter((l, i) => !(i === 0 && l.trim().replace(/\.$/, "").toLowerCase().startsWith(task.title.trim().replace(/\.$/, "").toLowerCase())))
    .filter((l) => !/^Plan item \S+$/.test(l.trim()) && !/^Outcome: Done\.?$/i.test(l.trim()))
    .join(" ")
    .trim();
}
