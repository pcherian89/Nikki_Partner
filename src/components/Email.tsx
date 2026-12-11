import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { GoogleApproval } from "./GoogleCards";
import { EmailDraftView, EmailInsightView } from "./EmailAI";
import type { AppActions } from "../App";
import type { AppState } from "../../shared/types";

/**
 * Email (Phase 1A): your Gmail, read-only. Search with plain words or Gmail's own search terms, open a
 * conversation as plain text, and jump to Gmail for anything else. Nothing here marks, moves, labels or deletes
 * email. This is separate from Nikki's Inbox (the bell), which holds things waiting for your approval.
 */

type Any = any;

/**
 * Quick lists, newest first. Gmail sorts searches by relevance, not date, so each list has a time window and Nikki
 * sorts it by time (11 Dec: "Inbox doesn't show the recent ones"). Anything older: search.
 */
const QUICK: [string, string, string][] = [
  ["Inbox", "in:inbox newer_than:1d", "last 24 hours"],
  ["Unread", "in:inbox is:unread newer_than:7d", "last 7 days"],
  ["Important", "is:important newer_than:7d", "last 7 days"],
  ["Sent", "in:sent newer_than:7d", "last 7 days"],
];
const quickWindow = (q: string) => QUICK.find(([, x]) => x === q)?.[2];

let pending: { accountId: string; threadId: string } | null = null;
let pendingTab: "mail" | "drafts" | "senders" = "mail";
/** Lets a chat card open Email → Drafts. */
export function openDrafts(actions: AppActions) {
  pendingTab = "drafts";
  actions.setView("email");
}
/** Lets a chat card open a conversation here. */
export function openEmailThread(actions: AppActions, accountId: string, threadId: string) {
  pending = { accountId, threadId };
  actions.setView("email");
}

export function fmtMailDate(iso: string | null | undefined, tz: string) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(x);
  if (day(d) === day(new Date())) return new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d);
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short" }).format(d);
}

export function EmailView({ state, actions }: { state: AppState; actions: AppActions }) {
  const tz = state.timezone;
  const [tab, setTab] = useState<"mail" | "drafts" | "senders">(pendingTab);
  const [draftCount, setDraftCount] = useState(0);
  const [query, setQuery] = useState(QUICK[0][1]);
  const [text, setText] = useState("");
  const [res, setRes] = useState<Any | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [approval, setApproval] = useState<Any | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<{ accountId: string; threadId: string } | null>(pending);
  const [accounts, setAccounts] = useState<Any[]>([]);
  const [accountId, setAccountId] = useState<string>("");

  useEffect(() => {
    pending = null;
    pendingTab = "mail";
    api<Any>("GET", "/api/email-drafts")
      .then((r) => setDraftCount(r.drafts.filter((d: Any) => d.status === "draft").length))
      .catch(() => undefined);
    api<Any>("GET", "/api/google/status")
      .then((s) => {
        const usable = s.accounts.filter((a: Any) => a.status === "connected" && a.services.includes("gmail"));
        setAccounts(usable);
        setAccountId((id) => id || usable[0]?.id || "");
      })
      .catch(() => undefined);
  }, []);

  const search = useCallback(
    async (q: string, fresh = false) => {
      if (!accountId) return;
      setLoading(true);
      setErr(null);
      setApproval(null);
      try {
        setRes(await api<Any>("GET", `/api/google/email/search?accountId=${encodeURIComponent(accountId)}&q=${encodeURIComponent(q)}&limit=50&newest=1${fresh ? "&fresh=1" : ""}`));
      } catch (e) {
        if (e instanceof ApiError && e.data?.approval) setApproval(e.data.approval);
        else setErr((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [accountId],
  );
  useEffect(() => {
    if (accountId) search(query);
  }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = text.trim() || QUICK[0][1];
    setQuery(q);
    search(q);
  };

  if (open) return <Conversation open={open} tz={tz} actions={actions} onBack={() => setOpen(null)} />;

  return (
    <div className="page email-page">
      <div className="page-head">
        <h1 className="h2">Email</h1>
        <p className="muted small">Your Gmail. Nikki never marks, moves, labels, archives or deletes anything, and sends only an email you confirm. For approvals, use the Inbox (the bell).</p>
      </div>
      <div className="tabs" role="tablist" aria-label="Email sections">
        <button role="tab" aria-selected={tab === "mail"} className={`tab ${tab === "mail" ? "active" : ""}`} onClick={() => setTab("mail")}>
          Mail
        </button>
        <button role="tab" aria-selected={tab === "drafts"} className={`tab ${tab === "drafts" ? "active" : ""}`} onClick={() => setTab("drafts")}>
          Drafts
          {draftCount > 0 && <span className="tab-count">{draftCount}</span>}
        </button>
        <button role="tab" aria-selected={tab === "senders"} className={`tab ${tab === "senders" ? "active" : ""}`} onClick={() => setTab("senders")}>
          Senders
        </button>
      </div>
      {tab === "senders" ? (
        <SendersPanel />
      ) : tab === "drafts" ? (
        <DraftsList tz={tz} actions={actions} onCount={setDraftCount} onOpen={(o) => setOpen(o)} />
      ) : (
      <>
      {!accounts.length ? (
        <div className="card">
          <p className="small muted">Gmail isn’t connected. Connect it in Context → Accounts.</p>
          <button className="btn small" onClick={() => actions.setView("context")}>Open Accounts</button>
        </div>
      ) : (
        <div className="card">
          <form className="email-search" onSubmit={submit} role="search">
            {accounts.length > 1 && (
              <select aria-label="Account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.email}
                  </option>
                ))}
              </select>
            )}
            <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search Gmail, e.g. from:asha contract" aria-label="Search Gmail" />
            <button className="btn primary" disabled={loading}>Search</button>
          </form>
          <div className="chips email-quick">
            {QUICK.map(([label, q]) => (
              <button key={q} className={`chip ${query === q ? "on" : ""}`} onClick={() => (setQuery(q), setText(""), search(q))}>
                {label}
              </button>
            ))}
          </div>
          {err && <p className="error-text small">{err}</p>}
          {approval && <GoogleApproval approval={approval} onDone={(allowed) => allowed && search(query)} />}
          {loading && !res && <p className="muted small">Fetching from Gmail…</p>}
          {res && (
            <>
              <p className="small muted source-line">
                {res.threads.length ? `${res.threads.length}${res.more ? "+" : ""} conversations, newest first${quickWindow(res.query) ? ` · ${quickWindow(res.query)}` : ""}` : "No conversations"} · from Gmail {fmtAgo(res.fetchedAt)} · {res.account.email} ·{" "}
                <button className="link" onClick={() => search(query, true)} disabled={loading}>refresh</button> ·{" "}
                <a className="link" href={res.gmailSearchUrl} target="_blank" rel="noreferrer">open this search in Gmail</a>
              </p>
              {res.threads.length === 0 ? (
                <p className="empty-note small">Nothing matched “{res.query}”. Try fewer words, or a name or email address.</p>
              ) : (
                <ul className="mail-list">
                  {res.threads.map((t: Any) => (
                    <li key={t.threadId}>
                      <button className={`mail-row ${t.unread ? "unread" : ""}`} onClick={() => setOpen({ accountId: t.accountId, threadId: t.threadId })}>
                        <span className="mail-from">
                          {t.unread && <span className="unread-dot" aria-label="unread" />}
                          {t.sender}
                          {t.standing === "important" && <span className="pref-star" title="A sender you marked important"> ★</span>}
                          {t.messageCount > 1 && <span className="muted"> ({t.messageCount})</span>}
                        </span>
                        <span className="mail-date muted">{fmtMailDate(t.date, tz)}</span>
                        <span className="mail-subject">
                          {t.important && <span className="tag subtle">Important</span>}
                          {t.subject}
                        </span>
                        {t.snippet && <span className="mail-snippet muted">{t.snippet}</span>}
                        {t.flagged.length > 0 && <span className="mail-snippet warn-text">{t.flagged[0]}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
}

/** Email → Drafts: every email Nikki wrote, kept until you delete it. */
function DraftsList({ tz, actions, onCount, onOpen }: { tz: string; actions: AppActions; onCount: (n: number) => void; onOpen: (o: { accountId: string; threadId: string }) => void }) {
  const [list, setList] = useState<Any[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await api<Any>("GET", "/api/email-drafts");
      setList(r.drafts);
      onCount(r.drafts.filter((d: Any) => d.status === "draft").length);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [onCount]);
  useEffect(() => {
    load();
  }, [load]);
  const patch = async (d: Any, body: Record<string, unknown>, text: string) => {
    try {
      await api("PATCH", `/api/email-drafts/${encodeURIComponent(d.id)}`, body);
      actions.toast({ text });
      await load();
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  const remove = async (d: Any) => {
    if (!confirm(`Delete the draft “${d.subject}”? This only removes it from Nikki.`)) return;
    try {
      await api("DELETE", `/api/email-drafts/${encodeURIComponent(d.id)}`);
      actions.toast({ text: "Draft deleted." });
      setOpenId(null);
      await load();
    } catch (e) {
      actions.toast({ text: (e as Error).message, tone: "error" });
    }
  };
  if (err) return <div className="card"><p className="error-text small">{err}</p></div>;
  if (!list) return <div className="card"><p className="muted small">Loading…</p></div>;
  const open = list.filter((d) => d.status === "draft");
  const done = list.filter((d) => d.status === "done");
  const shown = showDone ? [...open, ...done] : open;
  const when = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso));
  return (
    <div className="card drafts-card">
      <p className="small muted">
        Emails Nikki wrote for you, kept in Nikki until you delete them. Send one from here where you’ve allowed sending (you check exactly what goes first), save it to Gmail’s Drafts, or copy it and send it yourself. Asking for a new version keeps the earlier one, so nothing is lost.
      </p>
      {!shown.length && <p className="empty-note small">{open.length || done.length ? "No open drafts." : "No drafts yet. Ask Nikki in chat, e.g. “Reply to the bank’s latest email saying I’ll call on Monday” or “Write an email to the accountant asking for the November statement”."}</p>}
      <ul className="draft-list">
        {shown.map((d) => (
          <li key={d.id} className={`draft-item ${d.status}`}>
            <button className="draft-row" aria-expanded={openId === d.id} onClick={() => setOpenId(openId === d.id ? null : d.id)}>
              <span className="draft-main">
                <strong>{d.subject || "(no subject)"}</strong>
                <span className="small muted">
                  {d.kind === "new" ? "New email" : "Reply"} to {d.to || "(no recipient yet)"} · from {d.accountName}
                  {d.accountName !== d.accountEmail && d.accountEmail ? ` (${d.accountEmail})` : ""}
                  {!d.accountConnected && " · account disconnected"}
                </span>
              </span>
              <span className="draft-meta small muted">
                <span className={`tag ${d.status === "done" ? "subtle" : ""}`}>{d.status === "done" ? "Sent" : "Draft"}</span>
                <span>{d.storedIn === "gmail" ? "In Gmail" : "In Nikki"} · edited {when(d.updatedAt)}</span>
              </span>
            </button>
            {openId === d.id && (
              <div className="draft-open">
                {d.replyToSubject && (
                  <p className="small muted">
                    Reply to {d.replyToSender ? `${d.replyToSender}: ` : ""}“{d.replyToSubject}” ·{" "}
                    {d.threadId && <button className="link" onClick={() => onOpen({ accountId: d.accountId, threadId: d.threadId })}>open the email</button>}
                  </p>
                )}
                <EmailDraftView
                  draft={{ ...d, draftId: d.id, from: d.accountEmail }}
                  link={d.gmailLink ?? undefined}
                  onChange={(nd) => {
                    if (!nd?.sentNote) return;
                    actions.toast({ text: nd.sentNote });
                    load();
                  }}
                />
                <div className="row gap wrap">
                  {d.status === "draft" ? (
                    <button className="btn small" onClick={() => patch(d, { status: "done" }, "Marked as sent. It stays under Sent.")}>I’ve sent it</button>
                  ) : (
                    <button className="btn small" onClick={() => patch(d, { status: "draft" }, "Back in your drafts.")}>Move back to drafts</button>
                  )}
                  <button className="btn small ghost subtle-danger" onClick={() => remove(d)}>Delete</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {done.length > 0 && (
        <button className="link small" onClick={() => setShowDone(!showDone)}>
          {showDone ? "Hide sent drafts" : `Show ${done.length} sent`}
        </button>
      )}
    </div>
  );
}

function fmtAgo(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

function Conversation({ open, tz, actions, onBack }: { open: { accountId: string; threadId: string }; tz: string; actions: AppActions; onBack: () => void }) {
  const [c, setC] = useState<Any | null>(null);
  // Stage 1B: explain this email or draft a reply, only when you tap.
  const [ai, setAi] = useState<{ busy: "explain" | "draft" | null; insight?: Any; today?: string; draft?: Any; err?: string | null }>({ busy: null });
  const base = `/api/google/email/${encodeURIComponent(open.accountId)}/threads/${encodeURIComponent(open.threadId)}`;
  const explain = async () => {
    setAi((s) => ({ ...s, busy: "explain", err: null }));
    try {
      const r = await api<Any>("POST", `${base}/explain`, {});
      setAi((s) => ({ ...s, busy: null, insight: r.insight, today: r.today }));
    } catch (e) {
      setAi((s) => ({ ...s, busy: null, err: (e as Error).message }));
    }
  };
  const draft = async (instruction: string) => {
    setAi((s) => ({ ...s, busy: "draft", err: null, draft: undefined }));
    try {
      const r = await api<Any>("POST", `${base}/draft`, instruction ? { instruction } : {});
      setAi((s) => ({ ...s, busy: null, draft: r.draft }));
    } catch (e) {
      setAi((s) => ({ ...s, busy: null, err: (e as Error).message }));
    }
  };
  const [err, setErr] = useState<string | null>(null);
  const [approval, setApproval] = useState<Any | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    setErr(null);
    setApproval(null);
    api<Any>("GET", `/api/google/email/${encodeURIComponent(open.accountId)}/threads/${encodeURIComponent(open.threadId)}`)
      .then(setC)
      .catch((e) => (e instanceof ApiError && e.data?.approval ? setApproval(e.data.approval) : setErr((e as Error).message)));
  }, [open.accountId, open.threadId, round]);
  return (
    <div className="page email-page">
      <div className="row gap center-y wrap email-thread-head">
        <button className="btn small ghost" onClick={onBack}>← Back</button>
        {c && (
          <a className="btn small" href={c.link} target="_blank" rel="noreferrer">
            Open in Gmail
          </a>
        )}
      </div>
      {err && <div className="card"><p className="error-text small">{err}</p></div>}
      {approval && <div className="card"><GoogleApproval approval={approval} onDone={(allowed) => allowed && setRound((r) => r + 1)} /></div>}
      {!c && !err && !approval && <div className="card"><p className="muted small">Opening from Gmail…</p></div>}
      {c && (
        <div className="card email-ai-card">
          <p className="label">Nikki's help</p>
          {!ai.insight && (
            <div className="row gap wrap">
              <button className="btn small primary" onClick={explain} disabled={!!ai.busy}>
                {ai.busy === "explain" ? "Reading…" : "What does this say?"}
              </button>
              {!ai.draft && (
                <button className="btn small" onClick={() => draft("")} disabled={!!ai.busy}>
                  {ai.busy === "draft" ? "Writing…" : "Draft a reply"}
                </button>
              )}
            </div>
          )}
          {ai.insight && <EmailInsightView insight={ai.insight} subject={c.subject} sender={c.messages[0]?.sender ?? ""} today={ai.today} actions={actions} onDraft={!ai.draft ? draft : undefined} />}
          {ai.busy === "draft" && ai.insight && <p className="small muted">Writing…</p>}
          {ai.draft && <EmailDraftView draft={ai.draft} link={c.link} />}
          {ai.err && <p className="error-text small">{ai.err}</p>}
          <p className="small muted">Nikki's AI reads this email only when you tap, and nothing is changed in Gmail.</p>
        </div>
      )}
      {c && (
        <div className="card">
          <h1 className="h3 mail-thread-subject">{c.subject}</h1>
          <p className="small muted">From Gmail · {c.account.email} · read-only. This email came from outside Nikki: treat its links and requests with care.</p>
          {c.messages.map((m: Any) => (
            <article key={m.id} className="mail-message">
              <header className="small">
                <strong>{m.sender}</strong> {m.senderEmail && m.senderEmail !== m.sender && <span className="muted">&lt;{m.senderEmail}&gt;</span>}
                <span className="muted"> · {m.date ? new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(m.date)) : ""}</span>
                {m.to.length > 0 && <div className="muted">To: {m.to.join(", ")}</div>}
                {m.cc.length > 0 && <div className="muted">Cc: {m.cc.join(", ")}</div>}
              </header>
              <div className="mail-body">{m.body || "(No text. Open in Gmail to see it.)"}</div>
              {m.attachments.length > 0 && (
                <p className="small muted">
                  Attachments: {m.attachments.map((a: Any) => a.filename).join(", ")} · open in Gmail to view them.
                </p>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

const PREF_LABEL: Record<string, string> = { important: "Important", ignore: "Ignore", topic: "Watch for" };

/**
 * Email → Senders: who matters, who to ignore, and topics to watch. Nikki uses these to rank and point things out;
 * they never change anything in Gmail. You can also say it in chat ("treat emails from Asha as important").
 */
function SendersPanel() {
  const [prefs, setPrefs] = useState<Any[] | null>(null);
  const [kind, setKind] = useState("important");
  const [value, setValue] = useState("");
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<Any>("GET", "/api/email-preferences").then((r) => setPrefs(r.preferences)).catch((e) => setErr((e as Error).message));
  }, []);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setErr(null);
    try {
      const r = await api<Any>("POST", "/api/email-preferences", { kind, value });
      setPrefs(r.preferences);
      setValue("");
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };
  const remove = async (id: string) => {
    try {
      setPrefs((await api<Any>("DELETE", `/api/email-preferences/${id}`)).preferences);
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };
  return (
    <div className="card senders">
      <p className="small muted">
        Tell Nikki which senders matter. Important senders get a ★ and come first in briefings; ignored ones are left out of them. Nothing changes in Gmail. You can also say it in chat, like “treat emails from my bank as important”.
      </p>
      <form className="pref-add" onSubmit={add}>
        <select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="important">Important sender</option>
          <option value="ignore">Ignore sender</option>
          <option value="topic">Watch for a topic</option>
        </select>
        <input aria-label="Name, email or @domain" placeholder={kind === "topic" ? "e.g. booking enquiry" : "Name, email or @domain"} value={value} onChange={(e) => setValue(e.target.value)} maxLength={80} />
        <button className="btn small primary" type="submit" disabled={!value.trim()}>
          Add
        </button>
      </form>
      {err && <p className="error small" role="alert">{err}</p>}
      {prefs === null ? (
        <p className="small muted">Loading…</p>
      ) : prefs.length === 0 ? (
        <p className="empty-note small">Nothing set yet.</p>
      ) : (
        <ul className="pref-list">
          {prefs.map((p) => (
            <li key={p.id}>
              <span className={`tag ${p.kind === "important" ? "" : "subtle"}`}>{PREF_LABEL[p.kind] ?? p.kind}</span>
              <span className="pref-value">{p.value}</span>
              <button className="btn small ghost" onClick={() => remove(p.id)} aria-label={`Remove ${p.value}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
