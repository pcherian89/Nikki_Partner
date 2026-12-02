import { useEffect, useRef, useState } from "react";
import { SendPreview } from "./SendPreview";
import { api, ApiError } from "../api";
import type { AppActions } from "../App";
import { GoogleApproval } from "./GoogleCards";
import { outcomeText } from "./ActionCard";
import { useStepUp } from "./Safety";
import { mentionsAttachment, mentionsMissingLink, MISSING_ATTACHMENT, MISSING_LINK, placeholdersIn, placeholderWarning } from "../../shared/types";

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

const REWRITES: [string, string][] = [
  ["shorter", "Shorter"],
  ["warmer", "Warmer"],
  ["formal", "More formal"],
  ["polish", "Polish"],
];

/**
 * A draft you can edit, rewrite, copy and send yourself from Gmail. When it's kept in Nikki's Drafts (draftId), your
 * edits are saved there as you type, so you can come back to it from Email → Drafts. Rewrites keep the earlier text
 * as a version you can bring back.
 */
/**
 * Release 4: Drive files attached to a draft. Only a reference is kept; Nikki reads the file from Drive when the email
 * is saved to Gmail or sent, and stops if it changed after you attached it ("Use the latest version" lets you look again).
 */
function DraftFiles({ id, initial, disabled, onChange, changed, body = "" }: { id: string; initial: Any[]; disabled: boolean; onChange: (d: Any) => void; changed: boolean; body?: string }) {
  const [files, setFiles] = useState<Any[]>(Array.isArray(initial) ? initial.filter((f) => f && typeof f === "object") : []);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Any[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [ask, setAsk] = useState<Any | null>(null);
  const [busy, setBusy] = useState(false);
  const done = (d: Any) => {
    setFiles(d.attachments ?? []);
    onChange(d);
  };
  const act = async (fn: () => Promise<Any>) => {
    setBusy(true);
    setNote(null);
    try {
      done((await fn()).draft);
      return true;
    } catch (e) {
      setNote((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!q.trim()) return;
    setBusy(true);
    setNote(null);
    setAsk(null);
    try {
      const r = await api<Any>("GET", `/api/drive/search?q=${encodeURIComponent(q.trim())}`);
      setHits(r.hits);
      if (!r.searched.length) setNote("Nikki can't read Google Drive yet. Allow it under Context → Accounts (“Allow Drive”).");
      else if (r.failures?.some((f: Any) => f.approval) && !r.hits.length) setAsk(r.failures.find((f: Any) => f.approval).approval);
      else if (r.sharedAsk) {
        // Your own files are listed; files other people shared with you need Google's yes first.
        setAsk(r.sharedAsk);
        if (!r.hits.length) setNote("None of your own files match. Files other people shared with you might: answer Google's question below to search them.");
        else setNote("Your own files are listed. Files other people shared with you need Google's yes first (below).");
      }
      else if (r.failures?.length && r.failures.length >= r.searched.length) setNote(`Nikki couldn't search Google Drive, so this isn't a “no match”. ${r.failures.map((f: Any) => `${f.account}: ${f.message}`).join(" ")}`);
      else if (!r.hits.length) setNote(`Nothing in Drive matches “${q.trim()}”.${r.failures?.length ? ` Couldn't search ${r.failures.map((f: Any) => f.account).join(" and ")}.` : ""}`);
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const base = `/api/email-drafts/${encodeURIComponent(id)}/attachments`;
  return (
    <div className="draft-files">
      {!files.length && !disabled && mentionsAttachment(body) && (
        <p className="small warn-text" role="alert">
          {MISSING_ATTACHMENT}
        </p>
      )}
      {!disabled && mentionsMissingLink(body) && (
        <p className="small warn-text" role="alert">
          {MISSING_LINK}
        </p>
      )}
      {!disabled && placeholdersIn(body).length > 0 && (
        <p className="small warn-text" role="alert">
          {placeholderWarning(placeholdersIn(body))}
        </p>
      )}
      {files.length > 0 && (
        <ul className="draft-file-list" aria-label="Attachments">
          {files.map((f) => (
            <li key={`${f.accountId}:${f.fileId}`}>
              <span className="small">📎 {f.filename} <span className="muted">· {f.kind} from {f.account}’s Drive</span></span>
              {!disabled && <button className="btn small ghost" disabled={busy} onClick={() => act(() => api("DELETE", `${base}/${encodeURIComponent(f.fileId)}`))}>Remove</button>}
            </li>
          ))}
        </ul>
      )}
      {changed && files.length > 0 && (
        <button className="btn small" disabled={busy} onClick={() => act(() => api("POST", `${base}/refresh`, {}))}>Use the latest version</button>
      )}
      {!disabled && files.length < 3 && !open && (
        <button className="link small" type="button" onClick={() => setOpen(true)}>Attach a file from Drive</button>
      )}
      {open && (
        <form className="row gap wrap" onSubmit={search}>
          <input className="draft-file-search" value={q} placeholder="Words from the file’s name" maxLength={160} onChange={(e) => setQ(e.target.value)} aria-label="Find a file in Drive" />
          <button className="btn small" disabled={busy || !q.trim()}>{busy ? "Looking…" : "Find"}</button>
          <button className="btn small ghost" type="button" onClick={() => (setOpen(false), setHits(null), setNote(null))}>Close</button>
        </form>
      )}
      {open && hits && hits.length > 0 && (
        <ul className="draft-file-list">
          {hits.slice(0, 6).map((h) => (
            <li key={`${h.accountId}:${h.id}`}>
              <span className="small">{h.title} <span className="muted">· {h.kind} in {h.account}{h.modifiedTime ? `, changed ${new Date(h.modifiedTime).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ""}</span></span>
              <button className="btn small" disabled={busy} onClick={async () => (await act(() => api("POST", base, { accountId: h.accountId, fileId: h.id }))) && (setOpen(false), setHits(null), setQ(""))}>Attach</button>
            </li>
          ))}
        </ul>
      )}
      {note && <p className="small muted" role="status">{note}</p>}
      {ask && (
        <GoogleApproval
          key={ask.id}
          approval={ask}
          onDone={(allowed) => {
            setAsk(null);
            if (allowed) void search({ preventDefault() {} } as React.FormEvent);
            else setNote("Nothing in Drive was read.");
          }}
        />
      )}
    </div>
  );
}

export function EmailDraftView({ draft, link, onChange }: { draft: Any; link?: string | null; onChange?: (d: Any) => void }) {
  const [body, setBody] = useState<string>(draft.body);
  const [subject, setSubject] = useState<string>(draft.subject ?? "");
  const [to, setTo] = useState<string>(draft.to ?? "");
  const [cc, setCc] = useState<string>(draft.cc ?? "");
  const [bcc, setBcc] = useState<string>(draft.bcc ?? "");
  const [showCc, setShowCc] = useState<boolean>(!!(draft.cc || draft.bcc));
  const [versions, setVersions] = useState<Any[]>(draft.versions ?? []);
  const [showVersions, setShowVersions] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [save, setSave] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [err, setErr] = useState<string | null>(null);
  const [gmail, setGmail] = useState<{ url: string | null; saved: boolean; outOfDate: boolean }>({ url: draft.gmailDraftUrl ?? null, saved: draft.storedIn === "gmail", outOfDate: !!draft.gmailOutOfDate });
  const [gmailNote, setGmailNote] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(body);
  // Release 3: sending, only where you allowed it. First a confirmation with exactly what goes, then your tap.
  const [sending, setSending] = useState<{ action: Any; summary: Any; preview?: Any } | null>(null);
  const [sent, setSent] = useState<Any | null>(null);
  const { run, modal } = useStepUp();
  const id = draft.draftId ?? draft.id;
  const isNew = draft.kind === "new" || (!draft.threadId && !link && draft.kind !== "reply" && !draft.replyToSubject);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const apply = (d: Any) => {
    setBody(d.body);
    latest.current = d.body;
    setSubject(d.subject);
    setVersions(d.versions ?? []);
    onChange?.(d);
  };
  const persist = async (patch: Record<string, string>) => {
    if (!id) return;
    setSave("saving");
    setErr(null);
    try {
      const r = await api<Any>("PATCH", `/api/email-drafts/${encodeURIComponent(id)}`, patch);
      if (patch.body === undefined || latest.current === patch.body) setSave("saved");
      onChange?.(r.draft);
    } catch (e) {
      setSave("error");
      setErr((e as Error).message);
    }
  };
  const edit = (text: string) => {
    setBody(text);
    latest.current = text;
    if (!id) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => persist({ body: text }), 800);
  };
  const rewrite = async (style: string) => {
    if (!id) return;
    window.clearTimeout(timer.current);
    setBusy(style);
    setErr(null);
    try {
      if (latest.current !== draft.body) await api<Any>("PATCH", `/api/email-drafts/${encodeURIComponent(id)}`, { body: latest.current });
      apply((await api<Any>("POST", `/api/email-drafts/${encodeURIComponent(id)}/rewrite`, { style })).draft);
      setSave("saved");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  /** Save to Gmail Drafts (never sends). Saves your latest edit in Nikki first. */
  const toGmail = async (onConflict?: "replace" | "keep_gmail") => {
    if (!id) return;
    window.clearTimeout(timer.current);
    setBusy("gmail");
    setErr(null);
    setGmailNote(null);
    try {
      if (latest.current !== draft.body) await api<Any>("PATCH", `/api/email-drafts/${encodeURIComponent(id)}`, { body: latest.current });
      const r = await api<Any>("POST", `/api/email-drafts/${encodeURIComponent(id)}/gmail`, onConflict ? { onConflict } : {});
      setConflict(false);
      setSave("idle");
      if (r.outcome === "copied_from_gmail") apply(r.draft);
      else onChange?.(r.draft);
      setGmail({ url: r.draft.gmailDraftUrl ?? null, saved: true, outOfDate: false });
      setGmailNote(
        r.note ??
          (r.outcome === "created" ? "Saved in Gmail's Drafts. Open it there to check and send it yourself." : r.outcome === "updated" ? "Updated in Gmail's Drafts." : r.outcome === "unchanged" ? "Gmail already has this version." : null),
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "gmail_draft_edited") setConflict(true);
      if (e instanceof ApiError && e.code === "gmail_draft_gone") setGmail({ url: null, saved: false, outOfDate: false });
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const prepareSend = async () => {
    if (!id) return;
    window.clearTimeout(timer.current);
    setBusy("send");
    setErr(null);
    setSent(null);
    try {
      // Your latest edits are saved first, so what you confirm is exactly what's sent.
      await api<Any>("PATCH", `/api/email-drafts/${encodeURIComponent(id)}`, { body: latest.current, subject, to, cc, bcc });
      setSending(await api<Any>("POST", `/api/email-drafts/${encodeURIComponent(id)}/send`, {}));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const confirmSend = async () => {
    if (!sending) return;
    setBusy("send");
    setErr(null);
    try {
      const r = await run(() => api<{ action: Any }>("POST", `/api/system/actions/${encodeURIComponent(sending.action.id)}/approve`, { paramsHash: sending.action.paramsHash }));
      setSent(r.action);
      setSending(null);
      if (r.action.status === "succeeded") onChange?.({ ...draft, status: "done", sentNote: r.action.result?.verified ? "Sent. Nikki checked: it’s in your Sent mail." : "Sent, but Nikki couldn’t see it in Sent mail yet. Please check Gmail." });
    } catch (e) {
      if ((e as ApiError).code !== "cancelled") setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const restore = async (index: number) => {
    setErr(null);
    try {
      apply((await api<Any>("POST", `/api/email-drafts/${encodeURIComponent(id)}/restore`, { index })).draft);
      setShowVersions(false);
    } catch (e) {
      setErr((e as Error).message);
    }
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
  const field = (label: string, value: string, set: (v: string) => void, key: string, placeholder = "") => (
    <label className="draft-field small">
      <span className="muted">{label}</span>
      <input value={value} placeholder={placeholder} maxLength={key === "subject" ? 300 : 4000} onChange={(e) => set(e.target.value)} onBlur={() => id && value !== (draft[key] ?? "") && persist({ [key]: value })} />
    </label>
  );
  return (
    <div className="email-ai">
      {draft.from && <p className="small muted">From: {draft.from}</p>}
      {id ? (
        <div className="draft-fields">
          {field("To", to, setTo, "to", "name@example.com")}
          {showCc ? (
            <>
              {field("Cc", cc, setCc, "cc")}
              {field("Bcc", bcc, setBcc, "bcc")}
            </>
          ) : (
            <button className="link small" type="button" onClick={() => setShowCc(true)}>Add Cc or Bcc</button>
          )}
          {field("Subject", subject, setSubject, "subject")}
        </div>
      ) : (
        <p className="small muted">To: {draft.to} · {draft.subject}</p>
      )}
      <textarea className="email-draft" aria-label="Draft" value={body} rows={Math.min(16, Math.max(6, body.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 34)), 1)))} onChange={(e) => edit(e.target.value)} onBlur={() => id && body !== draft.body && save !== "saved" && (window.clearTimeout(timer.current), persist({ body }))} />
      {id && (
        <div className="row gap wrap draft-rewrite" aria-label="Rewrite the draft">
          {REWRITES.map(([style, label]) => (
            <button key={style} className="btn small ghost" disabled={!!busy} onClick={() => rewrite(style)}>
              {busy === style ? "Rewriting…" : label}
            </button>
          ))}
          {versions.length > 0 && (
            <button className="btn small ghost" onClick={() => setShowVersions((v) => !v)} aria-expanded={showVersions}>
              Earlier versions ({versions.length})
            </button>
          )}
        </div>
      )}
      {id && (
        <DraftFiles
          id={id}
          initial={draft.attachments ?? []}
          body={body}
          disabled={draft.status === "done"}
          changed={!!err && /changed in Drive/.test(err)}
          onChange={(d) => {
            setErr(null);
            setGmail((g) => ({ ...g, outOfDate: g.saved }));
            onChange?.(d);
          }}
        />
      )}
      {showVersions && (
        <ul className="draft-versions">
          {versions.map((v: Any, i: number) => (
            <li key={`${v.at}-${i}`}>
              <span className="small">{v.body.slice(0, 120)}{v.body.length > 120 ? "…" : ""}</span>
              <button className="btn small" onClick={() => restore(i)}>Use this one</button>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="error small" role="alert">{err}</p>}
      {conflict && (
        <div className="row gap wrap">
          <button className="btn small" disabled={!!busy} onClick={() => toGmail("keep_gmail")}>Keep Gmail's version</button>
          <button className="btn small ghost" disabled={!!busy} onClick={() => toGmail("replace")}>Replace it with this one</button>
        </div>
      )}
      {gmailNote && <p className="small" role="status">{gmailNote}</p>}
      {modal}
      {sending && (
        <div className="send-confirm" role="group" aria-label="Check before sending">
          <p className="label small">Check before sending</p>
          <SendPreview p={sending.preview ?? { ...sending.summary, reply: !!sending.summary.replyThreadId, attachments: [], replyingTo: null }} />
          <p className="small muted">Read it through: this is exactly what goes, nothing more. It goes as soon as you tap Send now and can’t be unsent. If anything changes after this, Nikki asks you again. Nikki checks it’s you (Face ID or password) if you haven’t in the last 15 minutes.</p>
          <div className="row gap wrap">
            <button className="btn small primary" disabled={!!busy} onClick={confirmSend}>{busy === "send" ? "Sending…" : "Send now"}</button>
            <button className="btn small ghost" disabled={!!busy} onClick={() => setSending(null)}>Not now</button>
          </div>
        </div>
      )}
      {sent && (
        <div role="status">
          <p className={`small ${sent.status === "failed" ? "error-text" : ""}`}>{sent.status === "succeeded" ? (sent.result?.verified ? "Sent. Nikki checked: it’s in your Sent mail." : `Sent, but Nikki couldn’t see it in Sent mail yet. ${sent.result?.note ?? ""}`) : outcomeText(sent)}</p>
          {sent.status === "waiting" && sent.result?.approval && (
            <GoogleApproval approval={sent.result.approval} forAction onDone={async () => setSent((await api<{ action: Any }>("GET", `/api/system/actions/${encodeURIComponent(sent.id)}`)).action)} />
          )}
        </div>
      )}
      {sent?.status !== "succeeded" && (
      <div className="row gap wrap">
        {id && draft.gmailAllowed && (
          <button className={`btn small${draft.sendAllowed ? "" : " primary"}`} disabled={!!busy || draft.status === "done"} onClick={() => toGmail()}>
            {busy === "gmail" ? "Saving to Gmail…" : gmail.saved ? (gmail.outOfDate || save === "saved" ? "Update in Gmail" : "Saved in Gmail ✓") : "Save to Gmail Drafts"}
          </button>
        )}
        {gmail.saved && gmail.url && (
          <a className="btn small" href={gmail.url} target="_blank" rel="noreferrer">
            Open the draft in Gmail
          </a>
        )}
        {id && draft.sendAllowed && !sending && draft.status !== "done" && sent?.status !== "succeeded" && (
          <button className="btn small primary" disabled={!!busy} onClick={prepareSend}>
            {busy === "send" ? "Checking…" : "Send…"}
          </button>
        )}
        <button className={`btn small${id && draft.gmailAllowed ? "" : " primary"}`} onClick={copy}>{copied ? "Copied ✓" : "Copy the draft"}</button>
        {link && !gmail.saved && (
          <a className="btn small" href={link} target="_blank" rel="noreferrer">
            Open in Gmail to send
          </a>
        )}
      </div>
      )}
      <p className="small muted">
        {id && (save === "saving" ? "Saving… · " : save === "error" ? "Couldn’t save your edit; it’s still here to copy · " : "Kept in Email → Drafts · ")}
        {draft.sendAllowed
          ? `Send it from here (Nikki shows you exactly what goes first), save it to Gmail's Drafts, or copy it.`
          : gmail.saved
          ? `Nikki doesn't send email. Open the draft in Gmail${draft.from ? ` (${draft.from})` : ""}, check it and send it yourself.`
          : draft.gmailAllowed
            ? `Nikki doesn't send email. Save it to Gmail's Drafts${draft.from ? ` in ${draft.from}` : ""}, then check it and send it yourself there.`
            : `Nikki doesn't send email. In Gmail, tap ${isNew ? "Compose" : "Reply"}${draft.from ? ` (from ${draft.from})` : ""}, paste the draft, check it and send it yourself.`}
      </p>
    </div>
  );
}
