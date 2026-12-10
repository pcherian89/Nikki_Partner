import { useCallback, useEffect, useState } from "react";
import { useAreaFilter } from "../areaFilter";
import { api } from "../api";
import { requestEdit } from "../editRequest";
import { openDrafts, openEmailThread } from "./Email";
import type { AppActions, View } from "../App";
import { MoveSheet, nextMonday } from "./MoveSheet";

/**
 * Release 2 screens:
 * - HomeStand: Home's "where things stand" (a few lines that matter now, each opening the right page; no AI cost).
 * - CommitmentsCard: commitments both ways, on Today.
 * - HandlingList: "What Nikki is handling", on Context (with the safety controls beneath it).
 */

type Any = any;

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const plusDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const dayWord = (d: string | null, today: string) => {
  if (!d) return "";
  const t = new Date(`${today}T12:00:00Z`).getTime();
  const n = Math.round((new Date(`${d}T12:00:00Z`).getTime() - t) / 864e5);
  const label = new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return n === 0 ? "today" : n === 1 ? "tomorrow" : n < 0 ? `${label} (overdue)` : label;
};

export function useHandling() {
  const [data, setData] = useState<Any | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await api<Any>("GET", "/api/handling"));
    } catch {
      setData((d: Any) => d ?? { responsibilities: [], commitments: [], rules: [], today: "" });
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { data, setData, load };
}

// ---------- Home ----------

/** Fired when something changes what Home should show (an email review, a finding acted on). */
export const HOME_REFRESH = "nikki:home-refresh";
export const refreshHome = () => window.dispatchEvent(new Event(HOME_REFRESH));

export function HomeStand({ actions }: { actions: AppActions }) {
  const [s, setS] = useState<Any | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const load = (fresh = false) =>
      api<Any>("GET", `/api/home/stand${fresh ? "?fresh=1" : ""}`)
        .then((r) => live && setS(r))
        .catch(() => live && setFailed(true));
    load();
    // After an email review (or acting on its items), Home shows the new picture straight away.
    const again = () => void load(true);
    window.addEventListener(HOME_REFRESH, again);
    return () => {
      live = false;
      window.removeEventListener(HOME_REFRESH, again);
    };
  }, []);
  const go = (v: View) => actions.setView(v);
  // Each line opens exactly what it's about: the email itself, the task, the commitment, or the filtered list.
  const open = (it: Any) => {
    const t = it.target;
    if (t?.type === "email") return openEmailThread(actions, t.accountId, t.threadId);
    if (t?.type === "task") {
      requestEdit(t.id);
      return go("everything");
    }
    if (t?.type === "commitment") {
      focusCommitment(t.id);
      return go("today");
    }
    if (t?.type === "drafts") return openDrafts(actions);
    if (t?.type === "email_list") {
      // The sorted list, with every email that needs you and why, in the chat.
      actions.openChat();
      return void actions.send("what needs my reply?");
    }
    go(it.view);
  };
  // The briefing appears in the chat, so go there and say so (on phones the chat is the Nikki side of Today).
  const brief = () => {
    actions.openChat();
    actions.toast({ text: "Preparing your briefing in the chat…" });
    void actions.send("brief me");
  };
  if (failed) return null;
  return (
    <section className="stand" aria-label="What needs your attention">
      <p className="lead stand-intro">{!s ? "Let me check what needs your attention…" : s.items.length ? "Here's what needs your attention." : ""}</p>
      {!s ? (
        <ul className="stand-list" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="stand-skeleton" />
          ))}
        </ul>
      ) : s.items.length ? (
        <ul className="stand-list">
          {s.items.map((it: Any, i: number) => (
            <li key={i}>
              <button className={`stand-item ${it.urgent ? "urgent" : ""}`} onClick={() => open(it)}>
                <span className="stand-dot" aria-hidden />
                <span>
                  {it.tag && <span className={`stand-tag ${it.urgent ? "urgent" : ""}`}>{it.urgent && !/Overdue|Clash/.test(it.tag) ? `Urgent · ${it.tag}` : it.tag}</span>}
                  {it.text}
                </span>
              </button>
            </li>
          ))}
          {s.more > 0 && (
            <li className="stand-more">
              <button className="link small" onClick={brief}>
                {s.more} more: see your full briefing
              </button>
            </li>
          )}
        </ul>
      ) : (
        <p className="lead">Nothing needs your attention right now. Your calendar, tasks{s.gmail ? " and reviewed email" : ""} are clear.</p>
      )}
      {s?.unsorted > 0 && <p className="small muted">{s.unsorted === 1 ? "1 recent email hasn't" : `${s.unsorted} recent emails haven't`} been reviewed yet, so I haven't judged {s.unsorted === 1 ? "it" : "them"}.</p>}
      {s?.notes?.length ? <p className="small muted">{s.notes.join(" ")}</p> : null}
      <div className="row gap wrap stand-actions">
        <button
          className="btn small"
          onClick={brief}
        >
          Full briefing
        </button>
        {!s?.gmail && s && (
          <button className="btn small ghost" onClick={() => go("context")}>
            Connect Gmail
          </button>
        )}
      </div>
      
    </section>
  );
}

// ---------- Home: while you were away (inbox reviews) ----------

const FINDING_LABEL: Record<string, string> = { request: "Request", action: "To do", decision: "Decision", my_promise: "Your promise", their_promise: "Owed to you", deadline_change: "Date changed", delivered: "Arrived", meeting_change: "Meeting", development: "Update" };

/**
 * What Nikki organised from your email since you last looked, each item with its source, and one tap to keep it,
 * finish it, dismiss it or say it isn't important. Dismissed items never come back from the same email.
 */
export function AwayCard({ actions, embedded = false, compact = false, unsorted = 0 }: { actions: AppActions; embedded?: boolean; compact?: boolean; unsorted?: number }) {
  const [s, setS] = useState<Any | null>(null);
  const [openUp, setOpenUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offer, setOffer] = useState<{ sender: string } | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(() => api<Any>("GET", "/api/inbox").then(setS).catch(() => setS(null)), []);
  useEffect(() => {
    load();
  }, [load]);
  const act = async (id: string, action: string) => {
    try {
      const r = await api<Any>("POST", `/api/inbox/findings/${id}`, { action });
      setS(r);
      refreshHome();
      if (r.offer) setOffer(r.offer);
      const f = (r.findings as Any[]).find((x) => x.id === id);
      if (action === "keep") actions.toast({ text: f?.placed ? `Kept. ${f.placed}.` : "Kept." });
      void actions.mutate("GET", "/api/state");
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  if (!s) return null;
  const fresh = s.findings.filter((f: Any) => f.status === "new");
  const st = s.status;
  const Wrap = (embedded ? "div" : "section") as "div";
  if (compact) {
    // Home: one line about what Nikki did, opening the full list (keep, done, move, undo, dismiss) on a tap.
    const n = fresh.length;
    const line = n
      ? `Nikki organised ${n === 1 ? "one thing" : `${n} things`} from your email.`
      : st?.state === "never"
        ? "Nikki hasn't reviewed your email yet."
        : "Nothing new from your email needed organising.";
    return (
      <section className={`dash-card activity ${openUp ? "open" : ""}`} aria-label="Nikki's activity">
        <div className="activity-row">
          <span className="dash-icon" aria-hidden>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4z" /><path d="M18 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" /></svg>
          </span>
          <span className="activity-text">
            <b>Nikki's activity</b>
            <span>
              {line}
              {unsorted > 0 && ` ${unsorted === 1 ? "1 new email isn't" : `${unsorted} new emails aren't`} reviewed yet.`}
            </span>
            {st && st.state !== "never" && <span className="tiny muted">{st.line}</span>}
          </span>
          <button className="btn tiny ghost" aria-expanded={openUp} onClick={() => setOpenUp((v) => !v)}>
            {openUp ? "Close" : n ? `Review ${n}` : "Details"}
          </button>
        </div>
        {openUp && (
          <div className="activity-body">
            {s.last && <p className="small muted">{s.last.summary}</p>}
            {n > 0 && (
              <ul className="plain-list away-list">
                {fresh.map((f: Any) => (
                  <li key={f.id} className={`away-item ${f.important ? "important" : ""}`}>
                    <p>
                      <span className="tag subtle">{FINDING_LABEL[f.kind] ?? "Update"}</span> {f.headline}
                      {f.changeNote && <span className="muted small"> · {f.changeNote}</span>}
                    </p>
                    {f.placed && <p className="small placed">{f.placed}</p>}
                    <p className="tiny muted">
                      {f.link ? (
                        <a href={f.link} target="_blank" rel="noreferrer">
                          “{f.subject}”
                        </a>
                      ) : (
                        `“${f.subject}”`
                      )}{" "}
                      · {f.sender}
                      {f.confidence !== "high" ? ` · ${f.confidence === "low" ? "not sure, please check" : "fairly sure"}` : ""}
                    </p>
                    <div className="row gap wrap">
                      <button className="btn tiny ghost" onClick={() => act(f.id, "keep")} aria-label={`Keep: ${f.headline}`}>Keep</button>
                      {(f.taskId || f.commitmentId) && (
                        <button className="btn tiny ghost" onClick={() => act(f.id, "done")} aria-label={`Done: ${f.headline}`}>Done</button>
                      )}
                      {f.taskId && (
                        <button className="btn tiny ghost" onClick={() => { requestEdit(f.taskId); actions.setView("everything"); }} aria-label={`Move or change: ${f.headline}`}>Move or change</button>
                      )}
                      {f.undoable && (
                        <button className="btn tiny ghost" onClick={() => act(f.id, "undo")} aria-label={`Undo: ${f.headline}`}>Undo</button>
                      )}
                      <button className="btn tiny ghost" onClick={() => act(f.id, "dismiss")} aria-label={`Dismiss: ${f.headline}`}>Dismiss</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="row gap wrap">
              {st && !st.scheduled && st.state !== "none" && (
                <button className="btn tiny ghost" onClick={() => { actions.openChat(); actions.send("review my emails at 7, 1 and 6"); }}>
                  Turn on reviews at 7 AM, 1 PM and 6 PM
                </button>
              )}
              {s.filtered > 0 && (
                <button className="btn tiny ghost" onClick={() => { actions.openChat(); actions.send("show me what you filtered out"); }}>
                  {s.filtered} set aside (promotions and newsletters)
                </button>
              )}
            </div>
            <p className="tiny muted">Nothing in Gmail is changed.</p>
          </div>
        )}
      </section>
    );
  }
  return (
    <Wrap className={embedded ? "away-embed" : "dash-card away"} aria-label="While you were away">
      <div className="dash-card-head">
        {!embedded && (
          <span className="dash-icon" aria-hidden>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4z" /><path d="M18 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" /></svg>
          </span>
        )}
        <span>
          {embedded ? <h3 className="dash-subtitle">Organised from new email</h3> : <h2 className="dash-title">What Nikki found in your email</h2>}
          <p className="dash-sub">{s.last ? s.last.summary : "What Nikki read since you last looked, and where she put each thing."}</p>
        </span>
      </div>
      {!fresh.length && st?.state !== "never" && <p className="small muted">Nothing new from your email needs organising.</p>}
      {fresh.length > 0 && (
        <ul className="plain-list away-list">
          {(all ? fresh : fresh.slice(0, 2)).map((f: Any) => (
            <li key={f.id} className={`away-item ${f.important ? "important" : ""}`}>
              <p>
                <span className="tag subtle">{FINDING_LABEL[f.kind] ?? "Update"}</span> {f.headline}
                {f.changeNote && <span className="muted small"> · {f.changeNote}</span>}
              </p>
              {f.placed && <p className="small placed">{f.placed}</p>}
              <p className="tiny muted">
                {f.link ? (
                  <a href={f.link} target="_blank" rel="noreferrer">
                    “{f.subject}”
                  </a>
                ) : (
                  `“${f.subject}”`
                )}{" "}
                · {f.sender} · {f.account}
                {f.confidence !== "high" ? ` · ${f.confidence === "low" ? "not sure, please check" : "fairly sure"}` : ""}
              </p>
              <div className="row gap wrap">
                <button className="btn tiny ghost" onClick={() => act(f.id, "keep")} aria-label={`Keep: ${f.headline}`}>
                  Keep
                </button>
                {(f.taskId || f.commitmentId) && (
                  <button className="btn tiny ghost" onClick={() => act(f.id, "done")} aria-label={`Done: ${f.headline}`}>
                    Done
                  </button>
                )}
                {f.taskId && (
                  <button
                    className="btn tiny ghost"
                    onClick={() => {
                      requestEdit(f.taskId);
                      actions.setView("everything");
                    }}
                    aria-label={`Move or change: ${f.headline}`}
                  >
                    Move or change
                  </button>
                )}
                {f.undoable && (
                  <button className="btn tiny ghost" onClick={() => act(f.id, "undo")} aria-label={`Undo: ${f.headline}`}>
                    Undo
                  </button>
                )}
                <button className="btn tiny ghost" onClick={() => act(f.id, "dismiss")} aria-label={`Dismiss: ${f.headline}`}>
                  Dismiss
                </button>
                <button className="btn tiny ghost quiet" onClick={() => act(f.id, "not_important")} aria-label={`Not important: ${f.headline}`}>
                  Not important
                </button>
              </div>
            </li>
          ))}
          {fresh.length > 2 && (
            <li>
              <button className="link small" aria-expanded={all} onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show all ${fresh.length}`}
              </button>
            </li>
          )}
        </ul>
      )}
      {offer && (
        <div className="row gap wrap center-y">
          <span className="small">You've marked several from {offer.sender} as not important. Ignore them from now on?</span>
          <button
            className="btn small"
            onClick={async () => {
              setS(await api<Any>("POST", "/api/inbox/ignore", { sender: offer.sender }));
              setOffer(null);
              actions.toast({ text: `Ignoring ${offer.sender}. You can undo this in Email → Senders.` });
            }}
          >
            Ignore them
          </button>
          <button className="btn small ghost" onClick={() => setOffer(null)}>
            No
          </button>
        </div>
      )}
      <div className="row gap wrap stand-actions">
        <button
          className="btn tiny"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await api<Any>("POST", "/api/inbox/review-now");
              setS(r);
              refreshHome();
              actions.toast({ text: r.result });
              void actions.mutate("GET", "/api/state");
            } catch (e) {
              actions.toast({ text: (e as Error).message, tone: "error" });
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Checking…" : "Check emails now"}
        </button>
        {st && !st.scheduled && st.state !== "none" && (
          <button
            className="btn tiny ghost"
            onClick={() => {
              // Only asks: Nikki shows what it would do and waits for your Yes before anything is scheduled.
              actions.openChat();
              actions.send("review my emails at 7, 1 and 6");
            }}
          >
            Turn on reviews at 7 AM, 1 PM and 6 PM
          </button>
        )}
        {s.filtered > 0 && (
          <button
            className="btn tiny ghost"
            onClick={() => {
              actions.openChat();
              actions.send("show me what you filtered out");
            }}
          >
            {s.filtered} set aside (promotions and newsletters)
          </button>
        )}
      </div>
      {st && (
        <p className={`review-status ${st.state}`} role="status">
          <span className="stand-dot" aria-hidden />
          <span>
            {st.line} <span className="muted">{st.schedule}</span> <span className="muted">Nothing in Gmail is changed.</span>
          </span>
        </p>
      )}
    </Wrap>
  );
}

// ---------- Today: commitments both ways ----------

/** Home → Today: which commitment to scroll to and highlight once Today opens. */
let focusedCommitment: string | null = null;
export const focusCommitment = (id: string) => {
  focusedCommitment = id;
};
/** "send the proposal" → "to send the proposal"; "the revised proposal" stays as it is. */
const promised = (what: string) => (/^(send|give|share|deliver|email|pay|return|forward|confirm|sign|call|reply|book|prepare|review|finish|submit|write|draft|update|check|introduce|arrange)\b/i.test(what) ? `to ${what}` : what);

/**
 * Commitments both ways. `day` limits it to one day (Today: overdue and due today; Tomorrow: due tomorrow), with the
 * rest one tap away in Everything, so each screen shows only its own period.
 */
export function CommitmentsCard({ actions, tasks = [], day }: { actions: AppActions; tasks?: { id: string; title: string; status: string }[]; day?: { date: string; isToday: boolean; word: string } }) {
  const { data, setData } = useHandling();
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ direction: "theirs", what: "", who: "", due: day?.date ?? "" });
  const [moving, setMoving] = useState<Any | null>(null);
  const focus = useAreaFilter();
  const call = async (method: string, url: string, body?: unknown) => {
    try {
      setData(await api<Any>(method, url, body));
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  if (!data) return null;
  // Your promises are tasks (for someone); this card is what other people owe you. A promise without a task still shows.
  const allOpen = data.commitments.filter((c: Any) => c.status === "open" && (c.direction === "theirs" || !c.taskId) && focus.show([c.taskId ? `task:${c.taskId}` : `commitment:${c.id}`]));
  // Today also lists promises with no date yet, so none is ever out of sight.
  const open = day ? allOpen.filter((c: Any) => (c.due ? (day.isToday ? c.due <= day.date : c.due === day.date) : day.isToday)) : allOpen;
  // People and obligations: who you owe, and who owes you. A promise that has a task says so (one responsibility):
  // keeping the promise finishes its task, and finishing the task keeps the promise when the task is the promise itself.
  const mine = open.filter((c: Any) => c.direction === "mine");
  const taskOf = (c: Any) => (c.taskId ? tasks.find((t) => t.id === c.taskId)?.title ?? null : null);
  const theirs = open.filter((c: Any) => c.direction === "theirs");
  const row = (c: Any) => (
    <li
      key={c.id}
      className={`commit-row ${focusedCommitment === c.id ? "flash" : ""}`}
      ref={(el) => {
        if (el && focusedCommitment === c.id) {
          focusedCommitment = null;
          el.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }}
    >
      <span>
        <strong>{c.who || (c.direction === "mine" ? "Someone" : "Someone")}</strong>
        {" — "}
        {c.direction === "mine" ? `you promised ${promised(c.what)}` : `promised ${/^(send|give|share|deliver|email|pay|return|forward|confirm|sign|call|reply|book|prepare|review|finish)\b/i.test(c.what) ? `to ${c.what}` : `you ${c.what}`}`}
        {c.due && <span className={`tag ${c.due < data.today ? "warn" : "subtle"}`}>{c.due < data.today ? dayWord(c.due, data.today) : `by ${dayWord(c.due, data.today)}`}</span>}
        {!c.due && <span className="tag subtle">No date</span>}
        {c.taskId && (
          <span className="muted small block">
            On your tasks{taskOf(c) ? `: ${taskOf(c)}` : ""}
            {tasks.find((t) => t.id === c.taskId)?.status === "done" ? " (done, but the promise is still open: mark it kept once it's delivered)" : ""}
          </span>
        )}
        {c.source === "email" && !c.taskId && <span className="muted small block">Found in your email</span>}
      </span>
      <span className="row gap">
        <button className="btn small ghost" onClick={() => call("PATCH", `/api/commitments/${c.id}`, { status: "done" })} aria-label={`${c.direction === "mine" ? "Kept" : "Received"}: ${c.what}`}>
          {c.direction === "mine" ? "Kept" : "Received"}
        </button>
        <button className="btn small ghost move-btn" onClick={() => setMoving(c)} aria-label={`${c.due ? "Move" : "Add a date"}: ${c.what}`}>
          {c.due ? "Move" : "Add a date"}
        </button>
        <button className="btn small ghost" onClick={() => call("PATCH", `/api/commitments/${c.id}`, { status: "dropped" })} aria-label={`Remove: ${c.what}`}>
          Remove
        </button>
      </span>
    </li>
  );
  return (
    <div className="card commitments">
      <div className="row between center-y">
        <span>
          <h3 className="h3">Owed to you</h3>
          <p className="section-sub">What other people owe you</p>
        </span>
        {!adding && (
          <button className="btn small ghost" onClick={() => setAdding(true)}>
            + Add
          </button>
        )}
      </div>
      {!open.length && !adding && (
        <p className="muted small">
          {day ? `Nothing expected ${day.word}.` : "Nothing owed to you."} Tell Nikki, for example “I’m waiting for the revised budget from the accountant”.
        </p>
      )}
      {mine.length > 0 && (
        <>
          <p className="label small">Promised by you</p>
          <ul className="plain-list">{mine.map(row)}</ul>
        </>
      )}
      {theirs.length > 0 && (
        <>
          <ul className="plain-list">{theirs.map(row)}</ul>
        </>
      )}
      {moving && (
        <MoveSheet
          title={moving.what}
          choices={["today", "tomorrow", "next_week", "pick"]}
          minDate={today()}
          note={
            moving.direction === "mine"
              ? `Changes the date in Nikki only${moving.taskId ? " (its task's deadline moves with it)" : ""}. If you agreed a new date with ${moving.who || "them"}, let them know.`
              : `Changes when you expect it. Nothing is sent to ${moving.who || "them"}.`
          }
          onClose={() => setMoving(null)}
          onPick={(ch, d) => {
            const t = today();
            const date = ch === "today" ? t : ch === "tomorrow" ? plusDays(t, 1) : ch === "next_week" ? nextMonday(t) : d;
            const c = moving;
            setMoving(null);
            if (date) void call("PATCH", `/api/commitments/${c.id}`, { due: date });
          }}
        />
      )}
      {adding && (
        <form
          className="commit-form"
          onSubmit={async (e) => {
            e.preventDefault();
            await call("POST", "/api/commitments", { direction: form.direction, what: form.what, who: form.who || undefined, due: form.due || null });
            setAdding(false);
            setForm({ direction: "theirs", what: "", who: "", due: day?.date ?? "" });
          }}
        >
          
          <input placeholder="Who (e.g. the accountant)" value={form.who} onChange={(e) => setForm({ ...form, who: e.target.value })} aria-label="Who" />
          <input placeholder="What (e.g. the signed contract)" value={form.what} onChange={(e) => setForm({ ...form, what: e.target.value })} aria-label="What" />
          <input type="date" value={form.due} onChange={(e) => setForm({ ...form, due: e.target.value })} aria-label="Due date (optional)" />
          <div className="row gap">
            <button className="btn small primary" disabled={!form.what.trim()}>
              Add
            </button>
            <button type="button" className="btn small ghost" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---------- Context: what Nikki is handling ----------

function ago(iso: string): string {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

const KIND_LABEL: Record<string, string> = { briefing: "Scheduled briefing", follow_up: "Follow-up", meeting_prep: "Meeting prep", inbox_review: "Inbox review" };

export function HandlingList({ actions, stopped }: { actions: AppActions; stopped: boolean }) {
  const { data, setData } = useHandling();
  const call = async (method: string, url: string, body?: unknown, ok?: string) => {
    try {
      setData(await api<Any>(method, url, body));
      if (ok) actions.toast({ text: ok });
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  if (!data) return <p className="muted small">Loading…</p>;
  const live = data.responsibilities.filter((r: Any) => r.status !== "done");
  const ended = data.responsibilities.filter((r: Any) => r.status === "done");
  const commits = data.commitments.filter((c: Any) => c.status === "open");
  return (
    <>
      {stopped && <p className="small warn-text">Everything below is stopped until you press Resume.</p>}
      {!stopped && live.some((r: Any) => r.attention) && (
        <p className="small warn-text">
          {live.filter((r: Any) => r.attention).length === 1 ? "One thing needs a look" : `${live.filter((r: Any) => r.attention).length} things need a look`}: see the note under it below.
        </p>
      )}
      {!live.length && !commits.length && !data.rules.length ? (
        <p className="small">
          Nothing yet. Ask Nikki in chat, for example: “brief me every weekday at 8”, “tell me when the client replies”, “remind me if I haven't replied to this by Friday”,
          “prepare me 30 minutes before each meeting” or “I’m waiting for the revised budget”. Nothing starts until you say yes.
        </p>
      ) : (
        <ul className="plain-list handling-list">
          {live.map((r: Any) => (
            <li key={r.id} className="handling-row">
              <div className="row between center-y gap wrap">
                <span>
                  <span className="label small">{KIND_LABEL[r.kind] ?? r.kind}</span>
                  <span className={`tag ${r.status === "active" && !stopped ? "" : "subtle"}`}>{r.status === "paused" ? "Paused" : stopped ? "Stopped" : "On"}</span>
                </span>
                <span className="row gap">
                  <button className="btn small ghost" onClick={() => call("POST", `/api/handling/${r.id}`, { action: r.status === "paused" ? "resume" : "pause" }, r.status === "paused" ? "Resumed." : "Paused.")}>
                    {r.status === "paused" ? "Resume" : "Pause"}
                  </button>
                  <button className="btn small ghost" onClick={() => call("POST", `/api/handling/${r.id}`, { action: "remove" }, "Stopped and removed.")}>
                    Remove
                  </button>
                </span>
              </div>
              <p className="small">{r.plain}</p>
              <p className={`tiny ${r.attention ? "warn-text" : "muted"}`}>
                {r.lastRunAt ? `${r.attention ? "Needs a look" : "Last run"} ${ago(r.lastRunAt)}: ${r.lastResult ?? "ran"}` : "Hasn't run yet"}
              </p>
              <p className="tiny muted">{r.uses}</p>
            </li>
          ))}
          {commits.length > 0 && (
            <li className="handling-row">
              <span className="label small">Promises</span>
              <p className="small">
                {commits.filter((c: Any) => c.direction === "mine").length} you made (as tasks), {commits.filter((c: Any) => c.direction === "theirs").length} you're waiting for. On Today and in
                briefings; you're told once if one passes its date.
              </p>
            </li>
          )}
          {data.rules.map((r: Any) => (
            <li key={r.id} className="handling-row">
              <div className="row between center-y gap wrap">
                <span className="label small">Notification rule</span>
                <button className="btn small ghost" onClick={() => call("DELETE", `/api/handling/rules/${r.id}`, undefined, "Rule removed.")}>
                  Remove
                </button>
              </div>
              <p className="small">{r.text}</p>
            </li>
          ))}
        </ul>
      )}
      {ended.length > 0 && (
        <p className="tiny muted">
          Recently finished: {ended.slice(0, 3).map((r: Any) => `${r.title} (${r.lastResult ?? "done"})`).join("; ")}
        </p>
      )}
    </>
  );

}
