import { useEffect, useState } from "react";
import { api } from "../api";
import { mentionsAttachment, mentionsMissingLink, MISSING_ATTACHMENT, MISSING_LINK, placeholdersIn, placeholderWarning } from "../../shared/types";
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * The exact email before "Send now": account, every recipient, subject, the whole text, attachments and the message it
 * answers. Nothing is summarised, so what you read is what goes.
 */
export function SendPreview({ p }: { p: Any }) {
  const when = (d: string | null) => {
    if (!d) return "";
    const t = new Date(d);
    return Number.isNaN(t.getTime()) ? d : t.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  };
  return (
    <div className="send-preview">
      <dl className="send-facts small">
        <dt>From</dt>
        <dd>
          {p.from}
          {p.accountLabel && p.accountLabel !== p.from ? ` (${p.accountLabel})` : ""}
        </dd>
        <dt>To</dt>
        <dd>{p.to.join(", ")}</dd>
        <dt>Cc</dt>
        <dd>{p.cc.length ? p.cc.join(", ") : <span className="muted">nobody</span>}</dd>
        <dt>Bcc</dt>
        <dd>{p.bcc.length ? p.bcc.join(", ") : <span className="muted">nobody</span>}</dd>
        <dt>Subject</dt>
        <dd>{p.subject || "(no subject)"}</dd>
        <dt>Type</dt>
        <dd>{p.reply ? "A reply, in the same Gmail conversation" : "A new email"}</dd>
        <dt>Attachments</dt>
        <dd>{p.attachments?.length ? p.attachments.join(", ") : "None"}</dd>
      </dl>
      {!p.attachments?.length && mentionsAttachment(p.body) && (
        <p className="small warn-text" role="alert">
          {MISSING_ATTACHMENT}
        </p>
      )}
      {mentionsMissingLink(p.body) && (
        <p className="small warn-text" role="alert">
          {MISSING_LINK}
        </p>
      )}
      {placeholdersIn(p.body).length > 0 && (
        <p className="small warn-text" role="alert">
          {placeholderWarning(placeholdersIn(p.body))}
        </p>
      )}
      <p className="label">The whole email</p>
      <div className="send-body" tabIndex={0} aria-label="The whole email that will be sent">
        {p.body}
      </div>
      {p.replyingTo && (
        <details className="send-thread">
          <summary className="small">
            In reply to {p.replyingTo.sender || p.replyingTo.senderEmail}
            {p.replyingTo.date ? `, ${when(p.replyingTo.date)}` : ""}
            {p.replyingTo.earlier > 0 ? ` (${p.replyingTo.earlier} earlier message${p.replyingTo.earlier === 1 ? "" : "s"} in Gmail)` : ""}
          </summary>
          <p className="small muted">“{p.replyingTo.subject}”{p.replyingTo.attachments?.length ? ` · their attachments: ${p.replyingTo.attachments.join(", ")}` : ""}</p>
          <div className="send-body quoted">{p.replyingTo.body}</div>
        </details>
      )}
      {p.conversationUnavailable && <p className="small muted">Nikki couldn’t read the conversation this replies to just now. It is checked again before sending.</p>}
    </div>
  );
}

/** The same full email, loaded for an Inbox card. */
export function InboxSendPreview({ id }: { id: string }) {
  const [p, setP] = useState<Any | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api<{ preview: Any }>("GET", `/api/google/send-preview/${encodeURIComponent(id)}`).then((r) => setP(r.preview), () => setFailed(true));
  }, [id]);
  if (failed) return <p className="small error-text">Nikki couldn’t load this email. Open it in Email → Drafts before sending.</p>;
  return p ? <SendPreview p={p} /> : <p className="small muted">Loading the whole email…</p>;
}
