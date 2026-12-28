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
import { MoneySection } from "./MoneySection";
import { MoneyView } from "./MoneyView";
import { LandView } from "./LandView";
import { LAND_EVENT, LandLine, NikkiAsks, askCount } from "./NikkiAsks";
import { TABS, openSection } from "../layout/flag";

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
/** The number on an area button: open tasks, emails to decide, owed to you, and this week's meetings and own reminders. */
const areaCount = (a: AreaSum) => a.tasks + a.emails + a.owed + (a.meetingsWeek ?? 0) + (a.remindersWeek ?? 0);
type AreaSum = { id: string; name: string; short: string; tasks: number; dueToday: number; reminders: number; owed: number; emails: number; meetingsWeek?: number; remindersWeek?: number; line: string; alert: boolean };
type Tile = { count: number; line: string; alert: boolean };
/** The server counts decisions from email, drafts and promises; the answers Nikki needs (money, land sale) are counted
 * here from the same state the list uses, so the sentence never says "nothing" above a list that has questions. */
export function withAnswers(briefing: string, decisions: number, answers: number): string {
  if (!answers) return briefing;
  const n = decisions + answers;
  const line = `${n === 1 ? "One thing below needs" : `${n} things below need`} your decision.`;
  return briefing.replace(/(One thing below needs|\d+ things below need) your decision\.|Nothing is waiting for a decision\./, line);
}

type Dashboard = { summary: string; next: Item | null; tiles: { tasks: Tile; schedule: Tile; reminders: Tile; commitments: Tile }; attention: Item[]; areas: AreaSum[]; noArea: number; done?: { kind: "task" | "reminder" | "commitment"; title: string; at: string }[]; more: number; moreToday: number; focus: Item[]; briefing: string; plannedOnToday: number; unsorted: number; notes: string[]; gmail: number };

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


/** Home is where you decide; Today is where you do (10 Dec 2026). The earlier layout stays reachable for comparison only. */
const SIMPLE = typeof window === "undefined" || localStorage.getItem("nikki.homeLayout") !== "built";

export function HomeDashboard({ state, actions, greeting, ask }: { state: AppState; actions: AppActions; greeting: React.ReactNode; ask: React.ReactNode }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [failed, setFailed] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<Item | null>(null);
  const [showAllDone, setShowAllDone] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const [areaView, setAreaView] = useState<string | null>(null);
  // A money notification opens the Money page (/?view=money); App tidies the address afterwards.
  const [moneyOpen, setMoneyOpen] = useState(() => {
    try {
      return new URLSearchParams(location.search).get("view") === "money";
    } catch {
      return false;
    }
  });
  const [landOpen, setLandOpen] = useState(false);
  // The Home tab (or Nikki's name) takes you from an area page back to Home.
  useEffect(() => {
    const back = () => {
      setAreaView(null);
      setMoneyOpen(false);
      setLandOpen(false);
    };
    // The land sale page opens from Home, the Money page and the Personal area.
    const land = () => {
      setAreaView(null);
      setMoneyOpen(false);
      setLandOpen(true);
    };
    window.addEventListener("nikki:home-tab", back);
    if (!TABS) window.addEventListener(LAND_EVENT, land);
    return () => {
      window.removeEventListener("nikki:home-tab", back);
      window.removeEventListener(LAND_EVENT, land);
    };
  }, []);
  const [pickArea, setPickArea] = useState<Item | null>(null);
  const [more, setMore] = useState<Item | null>(null);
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
  // An email shows its two main choices; Later, Not important and its area sit under "More".
  const MAIN_EMAIL: Action[] = ["task", "handled"];
  const shownActions = (it: Item) => (it.kind === "email" ? it.actions.filter((a) => MAIN_EMAIL.includes(a)) : it.actions);
  const buttons = (it: Item, primary: boolean) => (
    <div className="dash-actions">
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
      {shownActions(it).map((a, i) => (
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
      {it.kind === "email" && (
        <button className="btn tiny ghost quiet" onClick={(e) => { e.stopPropagation(); setMore(it); }} aria-label={`More choices: ${it.title}`}>
          More
        </button>
      )}
    </div>
  );

  function pickerSheets() {
    return (
      <>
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
      {more && (
        <ActionSheet
          title={more.title.slice(0, 60)}
          note="Nothing changes in Gmail."
          onClose={() => setMore(null)}
          items={[
            { label: "Show it again later…", run: () => void act(more, "later") },
            { label: `Area: ${more.area ? d?.areas.find((x) => x.id === more.area)?.name ?? "set" : "not set"}…`, run: () => setPickArea(more) },
            { label: "Not important (stop showing this sender on Home)", run: () => void act(more, "not_important") },
          ]}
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
      </>
    );
  }

  // The simpler Home (preview): a briefing, one list of what genuinely needs you, and what Nikki did.
  function simpleHome() {
    const focus = d?.focus ?? [];
    const answers = askCount(state);
    const shown = showAllAttention ? focus : focus.slice(0, 5);
    return (
      <div className="dash simple">
        <div className="dash-greeting">
          {greeting}
          <p className="dash-summary brief" role="status">
            {!d ? (failed ? "Here's where things stand." : "Looking at your day…") : withAnswers(d.briefing, d.focus.length, answers)}
          </p>
          <div className="brief-links">
            <button className="chip-link primary" onClick={() => (TABS ? openSection("tasks") : actions.setView("today"))}>
              Open Today<span>{d ? ` · ${d.tiles.tasks.count} ${d.tiles.tasks.count === 1 ? "task" : "tasks"} · ${d.tiles.schedule.count} ${d.tiles.schedule.count === 1 ? "meeting" : "meetings"}` : ""}</span>
            </button>
            {!TABS && (
              <button className="chip-link" onClick={() => actions.setView("everything")}>
                Everything
              </button>
            )}
          </div>
        </div>

        {d && d.areas && (
          <nav className="world-strip" aria-label="Your areas">
            <span className="world-strip-label">Your areas</span>
            {d.areas.map((a) => (
              <button key={a.id} data-area={a.id} className={`world-chip ${a.alert ? "alert" : ""}`} onClick={() => setAreaView(a.id)} aria-label={`${a.name}: ${a.line}`}>
                <AreaIcon id={a.id} size={18} />
                <span>{a.short}</span>
                {areaCount(a) > 0 && <em>{areaCount(a)}</em>}
              </button>
            ))}
          </nav>
        )}

        <MoneySection state={state} actions={actions} onOpen={() => (TABS ? openSection("money") : setMoneyOpen(true))} />
        {TABS ? <PlansLine state={state} /> : <LandLine state={state} onOpen={() => setLandOpen(true)} />}

        <section className="dash-card focus" aria-label="Needs your decision">
          <div className="dash-card-head">
            <span>
              <h2 className="dash-title">Needs your decision</h2>
              <p className="dash-sub">{!d ? "Checking…" : focus.length || answers ? `${answers ? "Questions only you can answer (each answer updates your numbers straight away)" : ""}${answers && focus.length ? ", then new" : focus.length ? "New"  : ""}${focus.length ? " things to decide: make each a task, handle it, or let it go" : ""}.` : "Nothing is waiting for a decision. Nikki will put anything new and important here."}</p>
            </span>
          </div>
          {/* One place to answer Nikki: money questions and land sale decisions sit here too (27 Dec). */}
          <NikkiAsks state={state} actions={actions} />
          {d && focus.length > 0 && (
            <ul className="dash-list">
              {shown.map((it) => (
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
          {focus.length > 5 && (
            <button className="btn tiny quiet" onClick={() => setShowAllAttention((v) => !v)}>
              {showAllAttention ? "Show fewer" : `Show ${focus.length - 5} more`}
            </button>
          )}
        </section>

        {state.connected?.gmail && <AwayCard actions={actions} compact unsorted={d?.unsorted ?? 0} />}

        {!TABS && ask}

        {pickerSheets()}
      </div>
    );
  }

  if (landOpen) return <LandView state={state} actions={actions} onBack={() => setLandOpen(false)} />;
  if (moneyOpen) return <MoneyView state={state} actions={actions} />;
  if (areaView) return <AreaView id={areaView} actions={actions} state={state} onBack={() => { setAreaView(null); void load(); }} />;
  if (SIMPLE) return simpleHome();
  const next = d?.next;
  const attention = d?.attention ?? [];
  const shownAttention = showAllAttention ? attention : attention.slice(0, 5);
  const fromEmail = next?.link && next.kind === "task";
  return (
    <div className="dash">
      <div className="dash-greeting">
        {greeting}
        <p className="dash-summary" role="status">
          {!d ? (failed ? "Here's how your day is looking." : "Looking at your day…") : <>Here's how your day is looking. <span>{d.summary}</span></>}
        </p>
      </div>

      {/* Your next priority: the one thing from what you've already decided to do. The strongest card on Home. */}
      {d && next && (
        <section className={`dash-next ${next.urgent ? "urgent" : ""} ${leaving.has(next.id) ? "leaving" : ""}`} aria-label="Your next priority">
          <p className="dash-next-eyebrow">
            <Icon name="next" /> Your next priority · {tagLine(next)}
          </p>
          <button className="dash-next-title" onClick={() => open(next)}>
            {next.title}
          </button>
          {next.detail && <p className="dash-next-detail">{next.detail}</p>}
          <div className="dash-next-foot">
            {buttons(next, true)}
            {fromEmail && (
              <a className="btn tiny ghost" href={next.link!} target="_blank" rel="noreferrer">
                Open email
              </a>
            )}
          </div>
          {d.moreToday > 0 && (
            <button className="dash-today-link" onClick={() => actions.setView("today")}>
              {d.moreToday === 1 ? "1 more thing" : `${d.moreToday} more things`} on today's list. See Today →
            </button>
          )}
        </section>
      )}
      {d && !next && (
        <section className="dash-next calm" aria-label="Your next priority">
          <p className="dash-next-eyebrow">
            <Icon name="next" /> Your next priority
          </p>
          <p className="dash-next-title as-text">Nothing pressing right now.</p>
          <p className="dash-next-detail">Nothing is overdue, due today or ringing. {d.tiles.schedule.count ? d.tiles.schedule.line + "." : "Your calendar is clear."}</p>
        </section>
      )}

      <div className="dash-tiles" role="group" aria-label="Your day">
        {tile("tasks", "Tasks", ["for today", "for today"])}
        {tile("schedule", "Schedule", ["meeting left", "meetings left"])}
        {tile("reminders", "Reminders", ["today", "today"])}
        {tile("commitments", "Owed to you", ["open", "open"])}
      </div>

      {/* Needs your attention: the one list of incoming things and open decisions. Tasks are never repeated here. */}
      <section className="dash-card attention" aria-label="Needs your attention">
        <div className="dash-card-head">
          <span className="dash-icon">
            <Icon name="attention" />
          </span>
          <span>
            <h2 className="dash-title">Needs your attention</h2>
            <p className="dash-sub">{!d ? "Checking…" : attention.length ? "Important emails, drafts, approvals and decisions that are waiting on you." : "Nothing is waiting on you. Nikki will add anything important here."}</p>
          </span>
        </div>
        {d && attention.length > 0 && (
          <ul className="dash-list">
            {shownAttention.map((it) => (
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
        {attention.length > 5 && (
          <button className="btn tiny quiet" onClick={() => setShowAllAttention((v) => !v)}>
            {showAllAttention ? "Show fewer" : `Show ${attention.length - 5} more`}
          </button>
        )}
        {d && d.notes.length > 0 && <p className="tiny muted dash-foot">{d.notes.join(" ")}</p>}
      </section>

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

      {state.connected?.gmail && <AwayCard actions={actions} compact unsorted={d?.unsorted ?? 0} />}

      {ask}

      {d && (d.done?.length ?? 0) > 0 && (
        <section className="done-line" aria-label="Done today">
          <button className="done-toggle" aria-expanded={doneOpen} onClick={() => setDoneOpen((v) => !v)}>
            <span className="done-check" aria-hidden>✓</span> {d.done!.length === 1 ? "1 thing" : `${d.done!.length} things`} done today
            <span className="muted"> · {doneOpen ? "Hide" : "Show"}</span>
          </button>
          {doneOpen && (
            <ul className="done-list">
              {(showAllDone ? d.done! : d.done!.slice(0, 6)).map((x, i) => (
                <li key={i}>
                  <span className="done-check" aria-hidden>✓</span>
                  <span className="done-title">{x.title}</span>
                  <span className="done-kind">{x.kind === "task" ? "Task" : x.kind === "reminder" ? "Reminder" : "Received"} · {new Date(x.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
                </li>
              ))}
            </ul>
          )}
          {doneOpen && d.done!.length > 6 && (
            <button className="btn tiny quiet" onClick={() => setShowAllDone((v) => !v)}>
              {showAllDone ? "Show less" : `Show all ${d.done!.length}`}
            </button>
          )}
        </section>
      )}

      {pickerSheets()}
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

/** Tab layout: one line per plan on Home, each opening it in Plans. */
function PlansLine({ state }: { state: AppState }) {
  const rows: { id: string; title: string; line: string }[] = [];
  const plan = state.money?.plan;
  // A plan runs until its last monthly target, which can be later than its last step (steps are added a month at a time).
  const planEnd = plan ? (plan.targetsEnd && plan.targetsEnd > plan.end ? plan.targetsEnd : plan.end) : null;
  if (plan && planEnd && planEnd >= state.today) rows.push({ id: "recovery", title: plan.name, line: `Money plan · until ${planEnd.slice(8, 10).replace(/^0/, "")} ${new Date(`${planEnd}T00:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}` });
  // The land sale shows even before any broker is added, so its page (where the list is pasted) can be found.
  if (state.land) {
    const talking = state.land.counters.find((c) => c.key === "conversations");
    const n = state.land.brokers.length;
    rows.push({ id: "land", title: "Land sale", line: !n ? "Add your broker list to start" : talking ? `${talking.n} of ${n} brokers talking` : `${n} brokers` });
  }
  for (const p of state.projects.filter((x) => x.status === "active" && x.title !== plan?.name).slice(0, 3)) rows.push({ id: `project:${p.id}`, title: p.title, line: `Goal · ${p.progress.tasksDone} of ${p.progress.tasksTotal} tasks done` });
  if (!rows.length) return null;
  return (
    <section className="dash-card plans-line" aria-label="Your plans">
      <div className="dash-card-head">
        <h2 className="dash-title">Your plans</h2>
        <button className="chip-link" onClick={() => openSection("plans")}>All plans →</button>
      </div>
      <ul className="dash-list">
        {rows.map((r) => (
          <li key={r.id} className="dash-row">
            <button className="dash-row-main" onClick={() => openSection("plans", r.id)}>
              <span className="dash-row-title">{r.title}</span>
              <span className="dash-row-detail">{r.line}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
