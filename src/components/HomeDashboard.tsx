import { useCallback, useEffect, useMemo, useState } from "react";
import { AreaIcon } from "./AreaIcon";
import type { AppState, Task } from "../../shared/types";
import { api } from "../api";
import { requestEdit } from "../editRequest";
import type { AppActions } from "../App";
import { openDrafts, openEmailThread } from "./Email";
import { AwayCard, focusCommitment, HOME_REFRESH } from "./Handling";
import { ActionSheet, MoveSheet, nextMonday, type MoveChoice } from "./MoveSheet";
import { useMoveTask } from "./Today";
import { AREA_EVENT, AreaView } from "./AreaView";

/**
 * Home: how the day looks, what needs you, what's next and what Nikki did, in a few seconds.
 * Built by the server from Nikki's own records and the stored email judgement (no AI on opening).
 */

type Action = "done" | "move" | "handled" | "hide" | "open" | "prepare" | "not_important" | "received" | "task" | "later";
type Item = {
  id: string;
  kind: "task" | "email" | "commitment" | "meeting" | "reminder" | "drafts" | "approvals";
  tag: string;
  title: string;
  detail: string;
  urgent: boolean;
  actions: Action[];
  target?: { type: string; id?: string; accountId?: string; threadId?: string };
  link?: string | null;
  area?: string | null;
  suggestedArea?: string | null;
  sender?: string | null;
  dates?: { planned?: string | null; deadline?: string | null; due?: string | null; at?: string | null; time?: string | null; direction?: "mine" | "theirs" };
};
type AreaSum = { id: string; name: string; short: string; tasks: number; dueToday: number; reminders: number; owed: number; emails: number; line: string; alert: boolean };
type Tile = { count: number; line: string; alert: boolean };
type Dashboard = { summary: string; next: Item | null; tiles: { tasks: Tile; schedule: Tile; reminders: Tile; commitments: Tile }; attention: Item[]; areas: AreaSum[]; noArea: number; done?: { kind: "task" | "reminder" | "commitment"; title: string; at: string }[]; more: number; unsorted: number; notes: string[]; gmail: number };

/** Where each item comes from, said first, so you always know what it is: a task, an email, your calendar… */
const SOURCE: Record<Item["kind"], string> = { task: "Task", email: "Email", commitment: "Task", meeting: "Calendar", reminder: "Reminder", drafts: "Email draft", approvals: "Approval" };
const sourceOf = (it: Item) => (it.kind === "commitment" && it.dates?.direction === "theirs" ? "Owed to you" : SOURCE[it.kind]);
const tagLine = (it: Item) => [sourceOf(it), it.urgent && !/Overdue|Clash|Late/.test(it.tag) ? "Urgent" : "", it.tag].filter((x, i, a) => x && a.indexOf(x) === i).join(" · ");

const LABEL: Record<Action, string> = { done: "Done", move: "Move", handled: "Handled", hide: "Remove from Home", open: "Open", prepare: "Prepare me", not_important: "Not important", received: "Received", task: "Add to tasks", later: "Later" };

const Icon = ({ name }: { name: "tasks" | "schedule" | "reminders" | "commitments" | "attention" | "next" }) => {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden {...p}>
      {name === "tasks" && (
        <>
          <rect x="4" y="4" width="16" height="16" rx="4" />
          <path d="M8.5 12.2l2.4 2.3 4.6-5" />
        </>
      )}
      {name === "schedule" && (
        <>
          <rect x="3.5" y="5" width="17" height="15" rx="3.5" />
          <path d="M3.5 10h17M8 3v4M16 3v4" />
        </>
      )}
      {name === "reminders" && (
        <>
          <path d="M6 16V11a6 6 0 1112 0v5l1.5 2h-15z" />
          <path d="M10 20.5a2.2 2.2 0 004 0" />
        </>
      )}
      {name === "commitments" && (
        <>
          <path d="M7 12l3 3 7-7" />
          <path d="M20 12a8 8 0 11-3.2-6.4" />
        </>
      )}
      {name === "attention" && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5v5.2M12 16.3v.2" />
        </>
      )}
      {name === "next" && <path d="M5 12h12M13 7l5 5-5 5" />}
    </svg>
  );
};

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : one.replace("task or promise", "tasks or promises")}`;

export function HomeDashboard({ state, actions, greeting, ask }: { state: AppState; actions: AppActions; greeting: React.ReactNode; ask: React.ReactNode }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [failed, setFailed] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<Item | null>(null);
  const [showAllDone, setShowAllDone] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [areaView, setAreaView] = useState<string | null>(null);
  const [pickArea, setPickArea] = useState<Item | null>(null);
  const [picking, setPicking] = useState<{ it: Item; mode: "task" | "later" } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async (fresh = false) => {
    try {
      setD(await api<Dashboard>("GET", `/api/home${fresh ? "?fresh=1" : ""}`));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  // What Home shows follows what you do anywhere in Nikki: a finished task, a moved reminder, an email review.
  const sig = useMemo(
    () => `${state.tasks.map((t) => `${t.id}${t.status}${t.plannedDate}${t.deadline}`).join()}|${state.reminders.map((r) => `${r.id}${r.status}${r.remindAt}`).join()}|${state.meetings.length}`,
    [state.tasks, state.reminders, state.meetings],
  );
  useEffect(() => {
    void load();
  }, [load, sig]);
  useEffect(() => {
    const again = () => void load(true);
    window.addEventListener(HOME_REFRESH, again);
    window.addEventListener(AREA_EVENT, again);
    return () => {
      window.removeEventListener(HOME_REFRESH, again);
      window.removeEventListener(AREA_EVENT, again);
    };
  }, [load]);

  const moveTask = useMoveTask(state, actions, (t: Task, done: boolean) => void actions.mutate("PATCH", `/api/tasks/${t.id}`, { status: done ? "done" : "open" }));

  const open = (it: Item) => {
    const t = it.target;
    if (t?.type === "email" && t.accountId && t.threadId) return openEmailThread(actions, t.accountId, t.threadId);
    if (t?.type === "task" && t.id) {
      requestEdit(t.id);
      return actions.setView("everything");
    }
    if (t?.type === "commitment" && t.id) {
      focusCommitment(t.id);
      return actions.setView("today");
    }
    if (t?.type === "drafts") return openDrafts(actions);
    if (t?.type === "approvals") return actions.setView("inbox");
    if (it.link && it.kind === "meeting") return window.open(it.link, "_blank", "noopener");
    actions.setView("today");
  };

  const act = async (it: Item, a: Action, date?: string | null) => {
    if (a === "open") return open(it);
    if (a === "move") return setMoving(it);
    // "Make a task" and "Later" ask for a day first.
    if ((a === "task" || a === "later") && date === undefined) return setPicking({ it, mode: a });
    if (a === "prepare") {
      actions.openChat();
      return void actions.send(`Prepare me for ${it.title}`);
    }
    // The item slides away straight away; Home is rebuilt from the server's answer.
    setBusy(it.id);
    setLeaving((s) => new Set(s).add(it.id));
    try {
      const r = await api<{ text: string; undo?: { kind: string; id: string }; offer?: { sender: string }; home: Dashboard }>("POST", "/api/home/act", { id: it.id, action: a, date: date ?? null });
      await new Promise((res) => setTimeout(res, 180));
      setD(r.home);
      if (a === "done" || a === "received" || a === "task") void actions.mutate("GET", "/api/state");
      const undo = r.undo;
      actions.toast({
        text: r.offer ? `${r.text} You've marked several from ${r.offer.sender} as not important: say “ignore ${r.offer.sender}” if you never want them.` : r.text,
        action: undo
          ? {
              label: "Undo",
              run: async () => {
                const u = await api<{ home: Dashboard }>("POST", "/api/home/undo", undo);
                setD(u.home);
                if (undo.kind !== "restore") void actions.mutate("GET", "/api/state");
              },
            }
          : undefined,
      });
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
      setLeaving((s) => {
        const n = new Set(s);
        n.delete(it.id);
        return n;
      });
    }
  };

  const pickDay = (c: MoveChoice, date?: string) => (c === "today" ? state.today : c === "tomorrow" ? state.tomorrow.date : c === "next_week" ? nextMonday(state.today) : date);
  const doMove = async (it: Item, c: MoveChoice, date?: string) => {
    setMoving(null);
    const day = pickDay(c, date);
    if (it.kind === "task" && it.target?.id) {
      const task = state.tasks.find((t) => t.id === it.target!.id);
      if (task) await moveTask(task, c === "next_week" ? "pick" : c, c === "next_week" ? day : date);
    } else if (it.kind === "commitment" && it.target?.id && day) {
      try {
        await api("PATCH", `/api/commitments/${it.target.id}`, { due: day });
        actions.toast({ text: `Moved to ${dayLabel(day, state)} in Nikki.` });
      } catch (e) {
        actions.toast({ text: (e as Error).message, tone: "error" });
      }
    } else if (it.kind === "reminder" && it.id.startsWith("reminder:") && day) {
      await actions.mutate("PATCH", `/api/reminders/${it.id.slice(9)}`, { date: day, time: it.dates?.time ?? "09:00" });
    }
    void load();
  };

  const tile = (key: "tasks" | "schedule" | "reminders" | "commitments", label: string, unit: [string, string]) => {
    const t = d?.tiles[key];
    return (
      <button key={key} className={`dash-tile ${t?.alert ? "alert" : ""}`} onClick={() => actions.setView("today")} aria-label={`${label}: ${t ? `${t.count} ${t.count === 1 ? unit[0] : unit[1]}, ${t.line}` : "loading"}. Opens Today.`}>
        <span className="dash-tile-head">
          <span className="dash-icon">
            <Icon name={key} />
          </span>
          <span className="dash-tile-label">{label}</span>
        </span>
        <span className="dash-tile-count">{t ? t.count : "–"}</span>
        <span className="dash-tile-line">{t ? t.line : " "}</span>
      </button>
    );
  };

  const label = (it: Item, a: Action) => (a === "move" && it.kind === "commitment" && !(it.dates as { due?: string | null } | undefined)?.due ? "Add a date" : LABEL[a]);
  const buttons = (it: Item, primary: boolean) => (
    <div className="dash-actions">
      {it.kind === "email" && (
        <button className="btn tiny ghost quiet" onClick={(e) => { e.stopPropagation(); setPickArea(it); }} aria-label={`Area: ${it.title}`}>
          {it.area ? d?.areas.find((x) => x.id === it.area)?.short ?? "Area" : "Area"}
        </button>
      )}
      {it.kind === "email" && !it.area && it.suggestedArea && (
        <button
          className="btn tiny ghost suggest"
          onClick={(e) => {
            e.stopPropagation();
            void api("POST", "/api/areas/assign", { id: it.id, area: it.suggestedArea, sender: it.sender ?? null }).then(() => load());
          }}
          aria-label={`Confirm area ${d?.areas.find((x) => x.id === it.suggestedArea)?.name}: ${it.title}`}
        >
          Suggested: {d?.areas.find((x) => x.id === it.suggestedArea)?.short} ✓
        </button>
      )}
      {it.actions.map((a, i) => (
        <button
          key={a}
          className={`btn tiny ${i === 0 && primary ? "primary" : "ghost"} ${a === "hide" || a === "not_important" ? "quiet" : ""}`}
          disabled={busy === it.id}
          onClick={(e) => {
            e.stopPropagation();
            void act(it, a);
          }}
          aria-label={`${label(it, a)}: ${it.title}`}
        >
          {label(it, a)}
        </button>
      ))}
    </div>
  );

  if (areaView) return <AreaView id={areaView} actions={actions} onBack={() => { setAreaView(null); void load(); }} />;
  const next = d?.next;
  // Home holds what needs a decision from you. Tasks and what others owe you already live on Today.
  const onToday = (d?.attention ?? []).filter((i) => i.kind === "task" || i.kind === "commitment");
  const attention = (d?.attention ?? []).filter((i) => i.kind !== "task" && i.kind !== "commitment");
  return (
    <div className="dash">
      <div className="dash-greeting">
        {greeting}
        <p className="dash-summary" role="status">
          {!d ? (failed ? "Here's how your day is looking." : "Looking at your day…") : <>Here's how your day is looking. <span>{d.summary}</span></>}
        </p>
      </div>

      <div className="dash-tiles" role="group" aria-label="Your day">
        {tile("tasks", "Tasks", ["for today", "for today"])}
        {tile("schedule", "Schedule", ["meeting left", "meetings left"])}
        {tile("reminders", "Reminders", ["today", "today"])}
        {tile("commitments", "Owed to you", ["open", "open"])}
      </div>

      {next && (
        <section className={`dash-next ${next.urgent ? "urgent" : ""} ${leaving.has(next.id) ? "leaving" : ""}`} aria-label="Next up">
          <p className="dash-next-eyebrow">
            <Icon name="next" /> Do this next · {tagLine(next)}
          </p>
          <button className="dash-next-title" onClick={() => open(next)}>
            {next.title}
          </button>
          {next.detail && <p className="dash-next-detail">{next.detail}</p>}
          {buttons(next, true)}
        </section>
      )}

      {d && d.areas && (
        <section className="dash-card world" aria-label="Your world">
          <div className="dash-card-head">
            <span>
              <h2 className="dash-title">Your world</h2>
              <p className="dash-sub">Tap an area to see what's open in it.</p>
            </span>
          </div>
          <div className="world-grid">
            {d.areas.map((a) => (
              <button key={a.id} data-area={a.id} className={`world-area ${a.alert ? "alert" : ""}`} onClick={() => setAreaView(a.id)} aria-label={`${a.name}: ${a.line}`}>
                <span className="world-dot" aria-hidden><AreaIcon id={a.id} /></span>
                <b>{a.short}</b>
                <span>{a.line}</span>
                {a.alert && <em>{a.dueToday} due</em>}
              </button>
            ))}
            {d.noArea > 0 && (
              <button className="world-area none" onClick={() => setAreaView("none")} aria-label={`No area yet: ${d.noArea} items`}>
                <span className="world-dot" aria-hidden><AreaIcon id="none" /></span>
                <b>No area yet</b>
                <span>{d.noArea} to sort</span>
              </button>
            )}
          </div>
        </section>
      )}


      <section className="dash-card attention" aria-label="Needs your decision">
        <div className="dash-card-head">
          <span className="dash-icon">
            <Icon name="attention" />
          </span>
          <span>
            <h2 className="dash-title">Needs your decision</h2>
            <p className="dash-sub">{!d ? "Checking…" : attention.length ? "Emails, drafts and approvals that wait for a yes, no or later from you. Most urgent first." : "Nothing is waiting for a decision from you."}</p>
          </span>
        </div>
        {d && attention.length > 0 && (
          <ul className="dash-list">
            {attention.map((it) => (
              <li key={it.id} className={`dash-row ${it.urgent ? "urgent" : ""} ${leaving.has(it.id) ? "leaving" : ""}`}>
                <button className="dash-row-main" onClick={() => open(it)}>
                  <span className={`dash-tag k-${it.kind} ${it.urgent ? "urgent" : ""}`}>{tagLine(it)}</span>
                  <span className="dash-row-title">{it.title}</span>
                  {it.detail && <span className="dash-row-detail">{it.detail}</span>}
                </button>
                {buttons(it, false)}
              </li>
            ))}
          </ul>
        )}
        {state.connected?.gmail && <AwayCard actions={actions} embedded />}
        {d && onToday.length > 0 && (
          <button className="dash-today-link" onClick={() => actions.setView("today")}>
            {plural(onToday.length, "task or promise")} also {onToday.length === 1 ? "needs" : "need"} you. See them on Today →
          </button>
        )}
        {d && (d.more > 0 || d.unsorted > 0 || d.notes.length > 0) && (
          <p className="tiny muted dash-foot">
            {d.more > 0 && <>{d.more} more in your full briefing. </>}
            {d.unsorted > 0 && <>{d.unsorted === 1 ? "1 recent email hasn't" : `${d.unsorted} recent emails haven't`} been reviewed yet, so I haven't judged {d.unsorted === 1 ? "it" : "them"}. </>}
            {d.notes.join(" ")}
          </p>
        )}
      </section>

      {ask}

      {d && (d.done?.length ?? 0) > 0 && (
        <section className="dash-card done-today" aria-label="Done today">
          <div className="dash-card-head">
            <span className="dash-icon">
              <Icon name="tasks" />
            </span>
            <span>
              <h2 className="dash-title">Done today</h2>
              <p className="dash-sub">{d.done!.length === 1 ? "1 thing" : `${d.done!.length} things`} you finished today: tasks, reminders and things you received.</p>
            </span>
          </div>
          <button className="btn tiny quiet" aria-expanded={doneOpen} onClick={() => setDoneOpen((v) => !v)}>
            {doneOpen ? "Hide" : "Show what you finished"}
          </button>
          {doneOpen && (
          <ul className="done-list">
            {(showAllDone ? d.done! : d.done!.slice(0, 4)).map((x, i) => (
              <li key={i}>
                <span className="done-check" aria-hidden>✓</span>
                <span className="done-title">{x.title}</span>
                <span className="done-kind">{x.kind === "task" ? "Task" : x.kind === "reminder" ? "Reminder" : "Received"} · {new Date(x.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
              </li>
            ))}
          </ul>
          )}
          {doneOpen && d.done!.length > 4 && (
            <button className="btn tiny quiet" onClick={() => setShowAllDone((v) => !v)}>
              {showAllDone ? "Show less" : `Show all ${d.done!.length}`}
            </button>
          )}
        </section>
      )}


      {picking && (
        <MoveSheet
          title={picking.it.title}
          choices={picking.mode === "task" ? ["today", "tomorrow", "next_week", "pick", "someday"] : ["tomorrow", "next_week", "pick"]}
          minDate={picking.mode === "task" ? state.today : state.tomorrow.date}
          note={picking.mode === "task" ? "Which day will you do it? It goes on your tasks, and the email leaves Home. Nothing changes in Gmail." : "When should it come back to Home? It comes back sooner if a new email arrives in that conversation."}
          onClose={() => setPicking(null)}
          onPick={(c, date) => {
            const p = picking;
            setPicking(null);
            void act(p.it, p.mode, c === "someday" ? null : pickDay(c, date) ?? null);
          }}
        />
      )}
      {pickArea && d && (
        <ActionSheet
          title={`Which area is this? ${pickArea.title.slice(0, 50)}`}
          note="Nikki remembers: new email from the same sender starts in this area. Nothing changes in Gmail."
          onClose={() => setPickArea(null)}
          items={[
            ...d.areas.map((a) => ({
              label: a.name,
              run: () => {
                const it = pickArea;
                void api("POST", "/api/areas/assign", { id: it.id, area: a.id, sender: it.sender ?? null }).then(() => load());
              },
            })),
            { label: "No area", run: () => void api("POST", "/api/areas/assign", { id: pickArea.id, area: null, sender: pickArea.sender ?? null }).then(() => load()) },
          ]}
        />
      )}
      {moving && (
        <MoveSheet
          title={moving.title}
          choices={moving.kind === "task" ? ["today", "tomorrow", "next_week", "pick", "someday"] : ["today", "tomorrow", "next_week", "pick"]}
          minDate={state.today}
          note={moveNote(moving)}
          onClose={() => setMoving(null)}
          onPick={(c, date) => void doMove(moving, c, date)}
        />
      )}
    </div>
  );
}

const dayLabel = (d: string, state: AppState) => (d === state.today ? "today" : d === state.tomorrow.date ? "tomorrow" : new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }));

/** Moving changes one date only, and says which. */
function moveNote(it: Item): string {
  const fmt = (x: string) => new Date(`${x}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  if (it.kind === "task") return it.dates?.deadline ? `Moves the day you'll work on it. The deadline (${fmt(it.dates.deadline)}) stays the same.` : "Moves the day you'll work on it.";
  if (it.kind === "commitment") return it.dates?.direction === "theirs" ? "Changes when you expect it. Nothing is sent to anyone." : "Changes the date in Nikki only. If you agreed a new date, let them know.";
  if (it.kind === "reminder") return `Keeps the time${it.dates?.time ? ` (${it.dates.time})` : ""}. Only this reminder moves.`;
  return "";
}
