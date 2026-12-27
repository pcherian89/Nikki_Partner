import { useCallback, useEffect, useRef, useState } from "react";
import type { AppState, Workspace } from "../shared/types";
import { api, ApiError, newRequestId, setApiWorkspace } from "./api";
import { Avatar } from "./components/Avatar";
import { ThemeQuickToggle } from "./components/Appearance";
import { Chat } from "./components/Chat";
import { ContextView } from "./components/ContextView";
import { EmailView } from "./components/Email";
import { Everything } from "./components/Everything";
import { Login } from "./components/Login";
import { Today } from "./components/Today";
import { Welcome } from "./components/Welcome";
import { TaskHelper } from "./components/TaskTools";
import { Bell, BudgetNotice, Inbox } from "./components/Safety";
import { TABS, SECTION_EVENT, type Section } from "./layout/flag";
import { TabBar, SubTabs } from "./layout/TabBar";
import { PlansView } from "./layout/PlansView";
import { MoneyView, type MoneyTab } from "./components/MoneyView";
import { LAND_EVENT, askCount } from "./components/NikkiAsks";
import type { DayTab } from "./components/Today";

export type View = "home" | "today" | "everything" | "context" | "inbox" | "email";

/**
 * Nikki opens on Home. A deep link (/?view=inbox from a notification, /?view=context#accounts after Google sign-in)
 * opens its page once; the address bar is then tidied, so a refresh, an update reload or the next launch of the
 * Home Screen app opens Home again instead of the last deep-linked page.
 */
function initialView(): View {
  try {
    const v = new URLSearchParams(location.search).get("view");
    return v === "home" || v === "today" || v === "everything" || v === "context" || v === "inbox" || v === "email" ? v : "home";
  } catch {
    return "home";
  }
}

/** Removes the one-time "open this page" parts of the address (other parts are tidied by the page that reads them). */
function forgetDeepLink() {
  try {
    const q = new URLSearchParams(location.search);
    if (!q.has("view") && !q.has("pane")) return;
    q.delete("view");
    q.delete("pane");
    const rest = q.toString();
    history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  } catch {
    /* address bar can't be changed: harmless */
  }
}

/** Away this long (phone locked, app in the background), Nikki comes back on Home, like a fresh launch. */
const BACK_HOME_AFTER_MS = 30 * 60_000;

export interface Toast {
  text: string;
  tone?: "info" | "error";
  action?: { label: string; run: () => void };
  details?: string[];
}

export interface PendingSend {
  text: string;
  requestId: string;
  kind: "chat" | "review" | "replan" | "wrapup" | "weekly_review";
  remainingUntil?: string | null;
}

export interface AppActions {
  /** Runs an API call that returns new state; shows errors as a toast. Returns true on success. */
  mutate: (method: string, url: string, body?: unknown) => Promise<boolean>;
  send: (text: string, kind?: "chat" | "review" | "wrapup" | "weekly_review") => Promise<boolean>;
  openHelper: (taskId: string, mode: "breakdown" | "assist") => void;
  replan: (remainingUntil: string | null, note?: string) => Promise<boolean>;
  setState: (s: AppState) => void;
  toast: (t: Toast) => void;
  switchWorkspace: (ws: Workspace) => void;
  setView: (v: View) => void;
  focusComposer: (prefill?: string) => void;
  /** Opens the chat with Nikki (on phones, the Nikki side of Today) without opening the keyboard. */
  openChat: () => void;
}

const WS_KEY = "nikki.workspace";

function readStoredWorkspace(): Workspace | null {
  try {
    const v = localStorage.getItem(WS_KEY);
    return v === "demo" || v === "personal" ? v : null;
  } catch {
    return null;
  }
}

/**
 * A phone keeps a home-screen app in memory and resumes it as it was. If the server is now serving a newer
 * build than the one running here, reload once so the update actually shows.
 */
function reloadIfOutdated(serverBuild: string | null | undefined) {
  if (!serverBuild) return false;
  const running = [...document.querySelectorAll<HTMLScriptElement>("script[type=module][src]")].map((s) => new URL(s.src).pathname);
  if (!running.length || running.includes(serverBuild)) return false;
  try {
    if (sessionStorage.getItem("nikki.reloadedFor") === serverBuild) return false;
    sessionStorage.setItem("nikki.reloadedFor", serverBuild);
  } catch {
    /* storage unavailable: still reload once */
  }
  window.location.reload();
  return true;
}

export default function App() {
  const [authNeeded, setAuthNeeded] = useState<boolean | null>(null);
  const [ws, setWs] = useState<Workspace | null>(null);
  const [state, setState] = useState<AppState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<View>(initialView);
  const [badgeTick, setBadgeTick] = useState(0);
  // A briefing notification opens the chat on phones (/?view=today&pane=nikki).
  const [pane, setPane] = useState<"nikki" | "plan">(() => {
    try {
      return new URLSearchParams(location.search).get("pane") === "nikki" ? "nikki" : "plan";
    } catch {
      return "plan";
    }
  });
  const [toast, setToastState] = useState<Toast | null>(null);
  const [pending, setPending] = useState<PendingSend | null>(null);
  const [sendError, setSendError] = useState<{ message: string; send: PendingSend } | null>(null);
  const [composer, setComposer] = useState({ text: "", focusTick: 0 });
  const [helper, setHelper] = useState<{ taskId: string; mode: "breakdown" | "assist" } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  // The tab layout (preview): the section, each section's sub-tab, and pages opened from the top bar.
  const [section, setSection] = useState<Section>(() => {
    try {
      const v = new URLSearchParams(location.search).get("view");
      return v === "money" ? "money" : v === "today" || v === "everything" ? "tasks" : new URLSearchParams(location.search).get("pane") === "nikki" ? "nikki" : "home";
    } catch {
      return "home";
    }
  });
  const [taskTab, setTaskTab] = useState<DayTab | "all">("today");
  const [moneyTab, setMoneyTab] = useState<MoneyTab>("overview");
  const [planOpen, setPlanOpen] = useState<string | null>(null);
  const [page, setPage] = useState<null | "you" | "inbox" | "email">(null);
  const go = useCallback((s: Section, sub?: string) => {
    setPage(null);
    setSection(s);
    if (s === "plans") setPlanOpen(sub ?? null);
    if (s === "tasks" && sub) setTaskTab(sub as DayTab | "all");
    if (s === "money" && sub) setMoneyTab(sub as MoneyTab);
    if (s === "home") window.dispatchEvent(new Event("nikki:home-tab"));
    window.scrollTo({ top: 0 });
  }, []);
  useEffect(() => {
    if (!TABS) return;
    const onSection = (e: Event) => {
      const d = (e as CustomEvent<{ section: Section; sub?: string }>).detail;
      go(d.section, d.sub);
    };
    const onLand = () => go("plans", "land");
    window.addEventListener(SECTION_EVENT, onSection);
    window.addEventListener(LAND_EVENT, onLand);
    return () => {
      window.removeEventListener(SECTION_EVENT, onSection);
      window.removeEventListener(LAND_EVENT, onLand);
    };
  }, [go]);

  const showToast = useCallback((t: Toast) => {
    setToastState(t);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastState(null), t.tone === "error" ? 9000 : 6000);
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await api("GET", "/api/state");
      if (reloadIfOutdated(r.state.buildId)) return;
      setState(r.state);
      setLoadError(null);
    } catch (e) {
      if (e instanceof ApiError && e.code === "auth_required") setAuthNeeded(true);
      else setLoadError((e as Error).message);
    }
  }, []);

  // Startup: auth -> choose workspace -> load saved state (no model call).
  useEffect(() => {
    (async () => {
      try {
        const auth = await api<{ authRequired: boolean; authed: boolean }>("GET", "/api/auth/status");
        if (auth.authRequired && !auth.authed) {
          setAuthNeeded(true);
          return;
        }
        setAuthNeeded(false);
        const health = await api<{ liveAvailable: boolean }>("GET", "/api/health");
        const chosen = readStoredWorkspace() ?? (health.liveAvailable ? "personal" : "demo");
        setApiWorkspace(chosen);
        setWs(chosen);
      } catch (e) {
        setLoadError((e as Error).message);
      }
    })();
  }, []);

  useEffect(() => {
    if (ws) load();
  }, [ws, load]);

  // The deep link has done its job once the page is open.
  useEffect(() => {
    forgetDeepLink();
  }, []);

  // Refresh saved state when returning to the tab (handles day changes). Never calls the model.
  // After a long time away, come back on Home (except Email, where you may be editing a draft).
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt.current = Date.now();
        return;
      }
      const away = hiddenAt.current ? Date.now() - hiddenAt.current : 0;
      hiddenAt.current = null;
      if (away >= BACK_HOME_AFTER_MS && !pending) setView((v) => (v === "email" ? v : "home"));
      if (ws && !pending) load();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [ws, load, pending]);

  // Reminders come due while the app is open: refresh the saved state quietly (never calls the model).
  useEffect(() => {
    if (!ws) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && !pending) load();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [ws, load, pending]);

  const switchWorkspace = useCallback((next: Workspace) => {
    try {
      localStorage.setItem(WS_KEY, next);
    } catch {
      /* storage unavailable */
    }
    setApiWorkspace(next);
    setState(null);
    setSendError(null);
    setWs(next);
    setView("home");
  }, []);

  const mutate = useCallback<AppActions["mutate"]>(
    async (method, url, body) => {
      try {
        const r = await api(method, url, body);
        if (r.state) setState(r.state);
        const warning = (r as { warning?: string }).warning;
        if (warning) showToast({ text: warning });
        return true;
      } catch (e) {
        const err = e as ApiError;
        showToast({ text: err.message, tone: "error", details: err.details });
        if (err.code === "stale") load();
        return false;
      }
    },
    [showToast, load],
  );

  const doSend = useCallback(
    async (p: PendingSend) => {
      if (pending) return false;
      setPending(p);
      setSendError(null);
      try {
        const r =
          p.kind === "replan"
            ? await api("POST", "/api/replan", { clientRequestId: p.requestId, remainingUntil: p.remainingUntil ?? null, note: p.text })
            : await api("POST", "/api/messages", { text: p.text, clientRequestId: p.requestId, kind: p.kind });
        setState(r.state);
        return true;
      } catch (e) {
        setSendError({ message: (e as Error).message, send: p });
        return false;
      } finally {
        setPending(null);
      }
    },
    [pending],
  );

  const actions: AppActions = {
    mutate,
    send: (text, kind = "chat") => doSend({ text, kind, requestId: newRequestId() }),
    openHelper: (taskId, mode) => setHelper({ taskId, mode }),
    replan: (remainingUntil, note) => doSend({ text: note ?? "", kind: "replan", requestId: newRequestId(), remainingUntil }),
    setState,
    toast: showToast,
    switchWorkspace,
    setView: TABS
      ? (v: View) => {
          if (v === "home") go("home");
          else if (v === "today") go("tasks", "today");
          else if (v === "everything") go("tasks", "all");
          else if (v === "context") setPage("you");
          else setPage(v);
        }
      : setView,
    openChat: () => {
      if (TABS) return go("nikki");
      setView("today");
      setPane("nikki");
    },
    focusComposer: (prefill) => {
      if (TABS) go("nikki");
      else {
        setView("today");
        setPane("nikki");
      }
      setComposer((c) => ({ text: prefill ?? c.text, focusTick: c.focusTick + 1 }));
    },
  };

  if (authNeeded) return <Login onDone={() => window.location.reload()} />;

  if (loadError && !state) {
    return (
      <div className="center-screen">
        <Avatar size={96} />
        <p className="muted">{loadError}</p>
        <button className="btn primary" onClick={() => window.location.reload()}>
          Try again
        </button>
      </div>
    );
  }

  if (!state || !ws) {
    return (
      <div className="center-screen">
        <Avatar size={72} className="pulse" />
        <p className="muted">Loading your plan…</p>
      </div>
    );
  }

  if (TABS) {
    const chat = (
      <Chat
        state={state}
        actions={actions}
        pending={pending}
        sendError={sendError}
        onRetry={() => sendError && doSend(sendError.send)}
        onDismissError={() => setSendError(null)}
        composer={composer}
        onShowPlan={() => go("tasks", "today")}
      />
    );
    const sub =
      page ? null : section === "tasks" ? (
        <SubTabs label="Tasks" active={taskTab} onPick={setTaskTab} items={[{ id: "today", label: `Today · ${state.weekday.slice(0, 3)}` }, { id: "tomorrow", label: "Tomorrow" }, { id: "week", label: "Week" }, { id: "all", label: "Everything" }]} />
      ) : section === "money" ? (
        <SubTabs label="Money" active={moneyTab} onPick={setMoneyTab} items={[{ id: "overview", label: "Overview" }, { id: "bills", label: "Bills & cards" }, { id: "records", label: "Records" }]} />
      ) : null;
    return (
      <div className={`app tabs-layout section-${page ?? section}`}>
        <header className="topbar">
          <button className="brand" onClick={() => go("home")} aria-label="Nikki, go to Home">
            <Avatar size={30} />
            <span className="brand-name">Nikki</span>
          </button>
          <div className="tabbar-top">
            <TabBar active={section} onPick={(s) => go(s)} badges={{ home: askCount(state) || undefined }} />
          </div>
          <div className="topbar-tools">
            {state.connected?.gmail && (
              <button className={`icon-btn top-tool ${page === "email" ? "active" : ""}`} aria-label="Email" onClick={() => setPage("email")}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3.5" y="5.5" width="17" height="13" rx="2" /><path d="m4 7 8 6 8-6" /></svg>
              </button>
            )}
            <Bell onOpen={() => setPage("inbox")} tick={badgeTick + (page === "inbox" ? 1 : 0)} />
            <ThemeQuickToggle />
            <button className={`icon-btn top-tool you ${page === "you" ? "active" : ""}`} aria-label="You: about you, memory, accounts and settings" onClick={() => setPage("you")}>
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5" /></svg>
            </button>
          </div>
        </header>
        {sub && <div className="subtabs-bar">{sub}</div>}
        <main className="main">
          {state.storageWarning && (
            <div className="storage-warning" role="alert">
              <strong>Data at risk.</strong> {state.storageWarning}
            </div>
          )}
          {page === "you" ? (
            <ContextView state={state} actions={actions} />
          ) : page === "inbox" ? (
            <Inbox actions={actions} onChange={() => setBadgeTick((t) => t + 1)} />
          ) : page === "email" ? (
            <EmailView state={state} actions={actions} />
          ) : section === "home" ? (
            <Welcome state={state} actions={actions} sendError={sendError?.message ?? null} />
          ) : section === "tasks" ? (
            taskTab === "all" ? <Everything state={state} actions={actions} /> : <Today state={state} actions={actions} busy={!!pending} day={taskTab} onDay={setTaskTab} />
          ) : section === "nikki" ? (
            <section className="chat-page" aria-label="Conversation with Nikki">
              <BudgetNotice tick={badgeTick} />
              {chat}
            </section>
          ) : section === "plans" ? (
            <PlansView state={state} actions={actions} open={planOpen} onOpen={setPlanOpen} />
          ) : (
            <MoneyView state={state} actions={actions} tab={moneyTab} />
          )}
        </main>
        {/* Phones: the same sections at the bottom (outside the top bar, whose blur would pin it to the top). */}
        <div className="tabbar-bottom">
          <TabBar active={section} onPick={(s) => go(s)} badges={{ home: askCount(state) || undefined }} />
        </div>
        {helper && <TaskHelper state={state} actions={actions} taskId={helper.taskId} mode={helper.mode} onClose={() => setHelper(null)} />}
        {toast && (
          <div className={`toast ${toast.tone === "error" ? "error" : ""}`} role="status" aria-live="polite">
            <div>{toast.text}</div>
            {toast.action && (
              <button className="btn small ghost" onClick={() => { toast.action!.run(); setToastState(null); }}>
                {toast.action.label}
              </button>
            )}
            <button className="icon-btn" aria-label="Dismiss" onClick={() => setToastState(null)}>×</button>
          </div>
        )}
      </div>
    );
  }

  const showWelcome = view === "today" && !state.hasAnyData && !pending;

  return (
    <div className="app">
      <header className="topbar">
        <button className="brand" onClick={() => { window.dispatchEvent(new Event("nikki:home-tab")); setView("home"); }} title="Home" aria-label="Nikki, go to Home">
          <Avatar size={30} />
          <span className="brand-name">Nikki</span>
        </button>
        <nav className="tabs" aria-label="Views">
          {(
            [
              ["home", "Home"],
              ["today", "Today"],
              ["everything", "Everything"],
              ...(state.connected?.gmail ? ([["email", "Email"]] as const) : []),
              ["context", "Context"],
            ] as const
          ).map(([k, label]) => (
            <button key={k} className={`tab ${view === k ? "active" : ""}`} onClick={() => { if (k === "home") window.dispatchEvent(new Event("nikki:home-tab")); setView(k); }} aria-current={view === k} aria-label={label}>
              {label}
            </button>
          ))}
        </nav>
        <Bell onOpen={() => setView("inbox")} tick={badgeTick + (view === "inbox" ? 1 : 0)} />
        <ThemeQuickToggle />
        <ModeBadge state={state} onClick={() => setView("context")} />
      </header>

      <main className="main">
        {state.storageWarning && (
          <div className="storage-warning" role="alert">
            <strong>Data at risk.</strong> {state.storageWarning}
          </div>
        )}
        {view === "home" && <Welcome state={state} actions={actions} sendError={sendError?.message ?? null} />}
        {view === "today" &&
          (showWelcome ? (
            <Welcome state={state} actions={actions} sendError={sendError?.message ?? null} />
          ) : (
            <div className={`today-layout pane-${pane}`}>
              <div className="pane-switch" role="tablist">
                <button role="tab" aria-selected={pane === "plan"} className={pane === "plan" ? "active" : ""} onClick={() => setPane("plan")}>
                  Tasks{state.proposal ? <span className="dot" aria-label="proposal waiting" /> : null}
                </button>
                <button role="tab" aria-selected={pane === "nikki"} className={pane === "nikki" ? "active" : ""} onClick={() => setPane("nikki")}>
                  Chat
                </button>
              </div>
              <section className="col-plan" aria-label="Today's plan">
                <Today state={state} actions={actions} busy={!!pending} />
              </section>
              <section className="col-chat" aria-label="Conversation with Nikki">
                <BudgetNotice tick={badgeTick} />
                <Chat
                  state={state}
                  actions={actions}
                  pending={pending}
                  sendError={sendError}
                  onRetry={() => sendError && doSend(sendError.send)}
                  onDismissError={() => setSendError(null)}
                  composer={composer}
                  onShowPlan={() => {
                    setPane("plan");
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                />
              </section>
            </div>
          ))}
        {view === "everything" && <Everything state={state} actions={actions} />}
        {view === "context" && <ContextView state={state} actions={actions} />}
        {view === "inbox" && <Inbox actions={actions} onChange={() => setBadgeTick((t) => t + 1)} />}
        {view === "email" && <EmailView state={state} actions={actions} />}
      </main>

      {helper && <TaskHelper state={state} actions={actions} taskId={helper.taskId} mode={helper.mode} onClose={() => setHelper(null)} />}

      {toast && (
        <div className={`toast ${toast.tone === "error" ? "error" : ""}`} role="status" aria-live="polite">
          <div>
            <div>{toast.text}</div>
            {toast.details?.length ? (
              <ul className="toast-details">
                {toast.details.slice(0, 4).map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            ) : null}
          </div>
          {toast.action && (
            <button
              className="btn small ghost"
              onClick={() => {
                toast.action!.run();
                setToastState(null);
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button className="icon-btn" aria-label="Dismiss" onClick={() => setToastState(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function ModeBadge({ state, onClick }: { state: AppState; onClick: () => void }) {
  if (state.workspace === "demo") {
    return (
      <button className="mode-badge demo" onClick={onClick} title="Scripted replies — no AI. Click to change.">
        Demo<span className="hide-phone"> mode</span>
      </button>
    );
  }
  if (state.liveAvailable) return null;
  return (
    <button
      className={`mode-badge ${state.liveAvailable ? "live" : "off"}`}
      onClick={onClick}
      title={state.liveAvailable ? "Live AI is on" : "No API key configured on the server"}
    >
      {state.liveAvailable ? "Live AI" : "Live AI off"}
    </button>
  );
}
