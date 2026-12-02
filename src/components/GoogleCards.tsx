import { useState } from "react";
import type { AppActions } from "../App";
import { api, ApiError } from "../api";
import { fmtMailDate, openDrafts, openEmailThread } from "./Email";
import { EmailDraftView, EmailInsightView } from "./EmailAI";

/** Chat cards for email and calendar answers (Phase 1A): the facts, their source, and how fresh they are. */

type Any = any;

const ago = (iso: string | null | undefined) => {
  if (!iso) return "not yet";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const h12 = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
const dayLabel = (d: string, today: string) => {
  if (d === today) return "Today";
  const dt = new Date(`${d}T12:00:00Z`);
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(dt);
};

const TRIAGE_LABEL: Record<string, string> = { needs_reply: "Needs your reply", action: "Needs your action", important: "Important information", waiting: "Waiting on others", fyi: "Routine", noise: "Promotional and newsletters" };

export function GoogleCard({ g, tz, actions }: { g: Any; tz: string; actions: AppActions }) {
  if (g.kind === "email") {
    return (
      <div className="g-card">
        {g.items?.length > 0 && (
          <ul className="g-list">
            {g.items.map((i: Any, n: number) => (
              <li key={`${i.accountId}-${i.threadId}`}>
                {g.triage && i.triage && i.triage.bucket !== g.items[n - 1]?.triage?.bucket && <p className="triage-head label small">{TRIAGE_LABEL[i.triage.bucket] ?? i.triage.bucket}</p>}
                <button className={`g-row mail ${i.unread ? "unread" : ""}`} onClick={() => openEmailThread(actions, i.accountId, i.threadId)}>
                  <span className="g-main">
                    <strong>
                      {i.unread && <span className="unread-dot" aria-label="unread" />}
                      {i.sender}
                      {i.standing === "important" && <span className="pref-star" title="A sender you marked important"> ★</span>}
                    </strong>
                    <span className="g-sub">{i.subject}</span>
                    {i.triage?.reason && <span className="g-reason small muted">{i.triage.urgent && <span className="triage-urgent">Urgent · </span>}{i.triage.reason}</span>}
                    {i.accountName && <span className="g-acct small muted">{i.accountName}</span>}
                  </span>
                  <span className="g-when muted">{fmtMailDate(i.date, tz)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="g-source small muted">
          {g.source} · fetched {ago(g.fetchedAt)}
          {g.gmailSearchUrl && (
            <>
              {" · "}
              <a className="link" href={g.gmailSearchUrl} target="_blank" rel="noreferrer">
                open in Gmail
              </a>
            </>
          )}
        </p>
      </div>
    );
  }
  if (g.kind === "calendar") {
    const multi = g.from !== g.to;
    const rows = [
      ...(g.allDay ?? []).map((a: Any) => ({ key: a.id, date: a.date, when: "All day", sortKey: "", title: a.title, source: "Google Calendar", link: a.link })),
      ...(g.items ?? []).map((i: Any) => ({ key: i.id, date: i.date, when: `${h12(i.start)}–${h12(i.end)}`, sortKey: i.start, title: i.title, source: i.source, link: i.link, location: i.location })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.sortKey.localeCompare(b.sortKey));
    return (
      <div className="g-card">
        {rows.length > 0 && (
          <ul className="g-list">
            {rows.map((r) => (
              <li key={r.key} className="g-row cal">
                <span className="g-when">{multi ? `${dayLabel(r.date, g.today)} · ` : ""}{r.when}</span>
                <span className="g-main">
                  <strong>{r.title}</strong>
                  <span className="g-sub muted">
                    {r.source}
                    {r.location ? ` · ${r.location}` : ""}
                    {r.link && (
                      <>
                        {" · "}
                        <a className="link" href={r.link} target="_blank" rel="noreferrer">open</a>
                      </>
                    )}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {g.planBlocks?.length > 0 && <p className="small muted">Also in your plan: {g.planBlocks.slice(0, 4).map((b: Any) => `${h12(b.start)} ${b.title}`).join(", ")}{g.planBlocks.length > 4 ? "…" : ""}</p>}
        <p className="g-source small muted">
          {g.source}
          {(g.sources ?? []).map((s: Any) => ` · ${s.label}${s.ok ? `, updated ${ago(s.updatedAt)}` : ", not available"}`).join("")}
        </p>
      </div>
    );
  }
  if (g.kind === "email_explain" && g.insight) {
    return (
      <div className="g-card">
        <EmailInsightView
          insight={g.insight}
          subject={g.subject}
          sender={g.sender}
          today={g.today}
          actions={actions}
          showSummary={false}
          onDraft={(say) => actions.send(say ? `Reply to it saying ${say}` : "Draft a reply to it")}
        />
        <p className="g-source small muted">
          {g.source} ·{" "}
          <button className="link" onClick={() => openEmailThread(actions, g.accountId, g.threadId)}>open the email</button>
        </p>
      </div>
    );
  }
  if (g.kind === "email_open") {
    return (
      <div className="g-card">
        <p className="g-source small muted">
          {g.source} ·{" "}
          <button className="link" onClick={() => openEmailThread(actions, g.accountId, g.threadId)}>open in the Email tab</button>
          {g.link && (
            <>
              {" · "}
              <a className="link" href={g.link} target="_blank" rel="noreferrer">open in Gmail</a>
            </>
          )}
        </p>
      </div>
    );
  }
  if (g.kind === "email_draft" && g.draft) {
    return (
      <div className="g-card">
        {g.attachAsk && <DriveAsk g={g} actions={actions} />}
        <EmailDraftView draft={g.draft} link={g.link} />
        <p className="g-source small muted">
          {g.source}
          {g.draft.draftId && (
            <>
              {" · "}
              <button className="link" onClick={() => openDrafts(actions)}>all drafts</button>
            </>
          )}
        </p>
      </div>
    );
  }
  if (g.kind === "approval" && g.approval) {
    return (
      <div className="g-card">
        <GoogleApproval
          approval={g.approval}
          forAction={!!g.actionId}
          onDone={(allowed) => (g.actionId ? actions.mutate("GET", "/api/state") : allowed && g.retryText && actions.send(g.retryText))}
        />
        <p className="g-source small muted">{g.source}</p>
      </div>
    );
  }
  if (g.kind === "briefing") {
    // The facts the briefing was written from, so every line can be checked (collapsed by default).
    return (
      <div className="g-card">
        <details className="briefing-facts">
          <summary className="small">What this is based on</summary>
          {(g.sections ?? []).map((s: Any) => (
            <div key={s.id} className="briefing-section">
              <p className="label small">{s.heading}</p>
              {s.lines.length ? (
                <ul className="plain-list small">
                  {s.lines.map((l: Any, i: number) => (
                    <li key={i}>
                      {l.link ? <a className="link" href={l.link} target="_blank" rel="noreferrer">{l.text}</a> : l.text}
                      <span className="muted"> · {l.source}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="small muted">Nothing.</p>
              )}
            </div>
          ))}
        </details>
        <p className="g-source small muted">{g.source} · {ago(g.fetchedAt)}</p>
      </div>
    );
  }
  if (g.kind === "documents" && g.items?.length) {
    // Release 4: the files an answer used or found, each opening in Google Drive.
    return (
      <div className="g-card">
        <ul className="g-list">
          {g.items.map((i: Any) => (
            <li key={`${i.accountId}-${i.id}`}>
              <a className="g-row" href={i.link ?? undefined} target="_blank" rel="noreferrer" aria-disabled={!i.link}>
                <span className="g-main">
                  <strong>{i.title}</strong>
                  <span className="g-sub">
                    {i.kind} · {i.account}
                    {g.source === i.id ? " · used for this answer" : ""}
                  </span>
                </span>
                <span className="g-when muted">{i.modifiedTime ? fmtMailDate(i.modifiedTime, tz) : ""}</span>
              </a>
            </li>
          ))}
        </ul>
        {g.approval && <GoogleApproval approval={g.approval} onDone={(allowed) => allowed && g.retryText && actions.send(g.retryText)} />}
        <p className="g-source small muted">Google Drive · read just now · Nikki only reads files, never changes them</p>
      </div>
    );
  }
  if (g.kind === "access" || g.kind === "notice") {
    return (
      <div className="g-card">
        <button className="btn small" onClick={() => actions.setView("context")}>
          Manage accounts
        </button>
      </div>
    );
  }
  return null;
}

/**
 * Google's own permission question, with Google's own choices. Only your tap answers Google; Nikki never answers for
 * you. Whatever you choose, Nikki stays read-only (no sending, deleting, labelling or marking as read).
 */
/** Google's Drive question on a draft: after your "Allow", the file you asked for is found and attached. */
function DriveAsk({ g, actions }: { g: Any; actions: Any }) {
  const [note, setNote] = useState<string | null>(null);
  return (
    <div className="g-approval-wrap">
      <GoogleApproval
        approval={g.attachAsk}
        onDone={async (allowed) => {
          if (!allowed) return setNote("Nothing was read or attached.");
          try {
            const r = await api<Any>("POST", `/api/email-drafts/${encodeURIComponent(g.draft.draftId)}/attach-found`, { words: g.attachWords, ...(g.attachMode ? { mode: g.attachMode } : {}) });
            setNote(r.note);
            void actions.mutate("GET", "/api/state");
          } catch (e) {
            setNote((e as Error).message);
          }
        }}
      />
      {note && <p className="small">{note} Open the draft in Email → Drafts to see it.</p>}
    </div>
  );
}

export function GoogleApproval({ approval, onDone, forAction = false }: { approval: Any; onDone: (allowed: boolean) => void; forAction?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const choose = async (value: string, label: string) => {
    setBusy(value);
    setErr(null);
    try {
      const r = await api<{ ok: boolean; allowed: boolean; action?: Any }>("POST", `/api/google/approvals/${encodeURIComponent(approval.id)}`, { choice: value });
      setDone(
        forAction
          ? r.allowed
            ? r.action?.status === "succeeded"
              ? `You chose “${label}”. ${r.action.result?.verified ? "Done, and checked in Google." : "Google says it’s done; Nikki couldn’t read it back to confirm."}`
              : `You chose “${label}”. ${r.action?.status === "failed" ? `It didn’t work: ${r.action.error ?? "Google refused"}.` : "Nikki is checking it in Google."}`
            : `You chose “${label}”. Nothing was changed.`
          : r.allowed
            ? `You chose “${label}”. Reading your ${approval.product === "calendar" ? "calendar" : approval.product === "drive" ? "Google Drive" : "email"} now…`
            : `You chose “${label}”. Nothing was read.`,
      );
      onDone(r.allowed);
    } catch (e) {
      setErr(e instanceof ApiError && e.status === 410 ? "This question has expired. Ask again and Google will ask once more." : (e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const deny = (v: string) => v === "DENY_ONCE";
  return (
    <div className="g-approval" role="group" aria-label="Google is asking for your permission">
      <p className="label">Google asks</p>
      <p className="g-approval-title">{approval.title}</p>
      {approval.message && <GoogleText text={approval.message} />}
      {done ? (
        <p className="small">{done}</p>
      ) : (
        <div className="row gap wrap">
          {approval.options.map((o: Any) => (
            <button key={o.value} className={`btn small ${deny(o.value) ? "" : o.value === "ALLOW_ONCE" ? "primary" : ""}`} disabled={!!busy} onClick={() => choose(o.value, o.label)}>
              {busy === o.value ? "…" : o.label}
            </button>
          ))}
        </div>
      )}
      {err && <p className="small error-text">{err}</p>}
      <p className="small muted">
        {forAction
          ? "Your choice goes straight to Google. It covers only this one change, which you’ve already seen."
          : approval.product === "drive"
            ? "Your choice goes straight to Google. Either way Nikki can only read here: it can’t change, share, move or delete any file."
            : approval.product === "calendar"
              ? "Your choice goes straight to Google. Either way Nikki can only read here: it can’t change your calendar without your separate yes."
              : "Your choice goes straight to Google. Either way Nikki can only read here: it can’t delete, label or mark email as read."}
      </p>
    </div>
  );
}

/** Google writes its question in simple Markdown: paragraphs and **bold**. Rendered as text, never as HTML. */
function GoogleText({ text }: { text: string }) {
  return (
    <>
      {text.split(/\n{2,}/).map((para, i) => (
        <p key={i} className="small muted g-approval-msg">
          {para.split(/(\*\*[^*]+\*\*)/).map((part, j) =>
            /^\*\*[^*]+\*\*$/.test(part) ? <strong key={j}>{part.slice(2, -2)}</strong> : part.replace(/\*\*/g, ""),
          )}
        </p>
      ))}
    </>
  );
}
