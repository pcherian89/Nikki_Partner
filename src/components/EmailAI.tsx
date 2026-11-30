import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { AppActions } from "../App";

/** Stage 1B views: what an email says (with one-tap tasks) and a reply draft you send yourself. */

type Any = any;

const fmtDay = (d: string, today?: string) => {
  if (today && d === today) return "today";
  if (today) {
    const t = new Date(`${today}T12:00:00Z`);
    t.setUTCDate(t.getUTCDate() + 1);
    if (t.toISOString().slice(0, 10) === d) return "tomorrow";
  }
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${d}T12:00:00Z`));
};

export function EmailInsightView({
  insight,
  subject,
  sender,
  today,
  actions,
  onDraft,
  showSummary = true,
}: {
  insight: Any;
  subject: string;
  sender: string;
  today?: string;
  actions: AppActions;
  onDraft?: (instruction: string) => void;
  showSummary?: boolean;
}) {
  const [added, setAdded] = useState<Record<number, boolean>>({});
  const [replyOpen, setReplyOpen] = useState(false);
  const [say, setSay] = useState("");
  const add = async (i: number, a: { title: string; deadline: string | null }) => {
    const ok = await actions.mutate("POST", "/api/tasks", { title: a.title, ...(a.deadline ? { deadline: a.deadline } : {}), notes: `From the email “${subject}”${sender ? ` (${sender})` : ""}.` });
    if (ok) setAdded((s) => ({ ...s, [i]: true }));
  };
  return (
    <div className="email-ai">
      {showSummary && <p className="email-ai-summary">{insight.summary}</p>}
      {insight.needsReply && <p className="small"><span className="tag">Waiting for your reply</span></p>}
      {insight.caution && <p className="small warn-text">Careful: {insight.caution}</p>}
      {insight.actions?.length > 0 && (
        <ul className="email-ai-actions">
          {insight.actions.map((a: Any, i: number) => (
            <li key={i}>
              <span>
                {a.title}
                {a.deadline && <span className="muted"> · by {fmtDay(a.deadline, today)}</span>}
              </span>
              <button className="btn small" disabled={added[i]} onClick={() => add(i, a)}>
                {added[i] ? "Added ✓" : "Add as task"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {onDraft &&
        (replyOpen ? (
          <form
            className="email-ai-reply"
            onSubmit={(e) => {
              e.preventDefault();
              onDraft(say.trim());
              setReplyOpen(false);
              setSay("");
            }}
          >
            <label className="small" htmlFor="reply-say">What do you want to say? (optional)</label>
            <input id="reply-say" value={say} maxLength={500} placeholder="e.g. Thanks, I'll confirm by Monday" onChange={(e) => setSay(e.target.value)} />
            <div className="row gap">
              <button className="btn small primary" type="submit">Write the draft</button>
              <button className="btn small ghost" type="button" onClick={() => setReplyOpen(false)}>Cancel</button>
            </div>
          </form>
        ) : (
          <button className="btn small" onClick={() => setReplyOpen(true)}>Draft a reply</button>
        ))}
    </div>
  );
}

/**
 * A reply draft you can edit, copy and send yourself from Gmail. When it's kept in Nikki's Drafts (draftId), your
 * edits are saved there as you type, so you can come back to it from Email → Drafts.
 */
export function EmailDraftView({ draft, link, onChange }: { draft: Any; link?: string; onChange?: (d: Any) => void }) {
  const [body, setBody] = useState<string>(draft.body);
  const [copied, setCopied] = useState(false);
  const [save, setSave] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(body);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const persist = async (text: string) => {
    if (!draft.draftId) return;
    setSave("saving");
    try {
      const r = await api<Any>("PATCH", `/api/email-drafts/${encodeURIComponent(draft.draftId)}`, { body: text });
      if (latest.current === text) setSave("saved");
      onChange?.(r.draft);
    } catch {
      setSave("error");
    }
  };
  const edit = (text: string) => {
    setBody(text);
    latest.current = text;
    if (!draft.draftId) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => persist(text), 800);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="email-ai">
      <p className="small muted">
        {draft.from && <>From: {draft.from} · </>}To: {draft.to} · {draft.subject}
      </p>
      <textarea className="email-draft" aria-label="Draft reply" value={body} rows={Math.min(16, Math.max(6, body.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 34)), 1)))} onChange={(e) => edit(e.target.value)} onBlur={() => draft.draftId && body !== draft.body && save !== "saved" && (window.clearTimeout(timer.current), persist(body))} />
      <div className="row gap wrap">
        <button className="btn small primary" onClick={copy}>{copied ? "Copied ✓" : "Copy the draft"}</button>
        {link && (
          <a className="btn small" href={link} target="_blank" rel="noreferrer">
            Open in Gmail to send
          </a>
        )}
      </div>
      <p className="small muted">
        {draft.draftId && (save === "saving" ? "Saving… · " : save === "error" ? "Couldn’t save your edit; it’s still here to copy · " : "Kept in Email → Drafts · ")}
        Nikki doesn't send email. In Gmail, tap Reply{draft.from ? ` (from ${draft.from})` : ""}, paste the draft, check it and send it yourself.
      </p>
    </div>
  );
}
