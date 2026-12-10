import { useCallback, useEffect, useState } from "react";
import type { AppActions } from "../App";
import { api, ApiError } from "../api";
import { GoogleApproval } from "./GoogleCards";
import { useStepUp } from "./Safety";
import { SendPreview } from "./SendPreview";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** What happened to a change, in plain words. */
export function outcomeText(a: Any): string {
  const r = a.result ?? {};
  switch (a.status) {
    case "succeeded":
      return r.already ? "It was already there, so nothing was added twice." : r.verified ? `Done, and checked in Google.${a.kind === "google.calendar_invite" ? " Google sends the invitation to your guests." : ""}` : `Sent to Google, but Nikki couldn’t confirm it afterwards. ${r.note ?? "Please check in Google."}`;
    case "waiting":
      return "Google wants your OK first: answer Google’s question below.";
    case "rejected":
      return "Not done: you said no.";
    case "expired":
      return "Not done: this suggestion expired. Ask Nikki again if you still want it.";
    case "cancelled":
      return "Not done: cancelled.";
    case "failed":
      return `Didn’t work: ${a.error ?? "Google refused"}. Nothing was changed.`;
    case "uncertain":
    case "executing":
    case "reconcile":
      return "Nikki isn’t sure yet whether Google made the change. It will check, and Inbox shows the answer.";
    default:
      return "";
  }
}

/**
 * The card under a calendar change (or an email to send) in the chat. It always shows the real status of the action, so
 * an old card never offers a button for something already done. Changes that email other people need a tap here (and a
 * recent password check); simple changes can also be confirmed by replying “yes”.
 */
export function ActionCard({ info, tick, actions }: { info: Any; tick: number; actions: AppActions }) {
  // Shown straight away from the message (so the chat scrolls to it), then refreshed from the server.
  const [a, setA] = useState<Any | null>({ status: info.status, approveLabel: info.approveLabel });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { run, modal } = useStepUp();
  const load = useCallback(async () => {
    try {
      setA((await api<{ action: Any }>("GET", `/api/system/actions/${encodeURIComponent(info.id)}`)).action);
    } catch {
      /* keep what the message said */
    }
  }, [info.id]);
  useEffect(() => {
    load();
  }, [load, tick]);
  // An email waiting to be sent shows the whole email here, never only a summary.
  const [preview, setPreview] = useState<Any | null>(null);
  const isSend = (a?.kind ?? info.kind) === "google.email_send" || info.approveLabel === "Send now";
  const isPending = a?.status === "pending";
  useEffect(() => {
    if (!isSend || !isPending || preview) return;
    api<{ preview: Any }>("GET", `/api/google/send-preview/${encodeURIComponent(info.id)}`).then((r) => setPreview(r.preview), () => undefined);
  }, [isSend, isPending, preview, info.id]);

  const decide = async (yes: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await run(() => api<{ action: Any }>("POST", `/api/system/actions/${encodeURIComponent(info.id)}/${yes ? "approve" : "reject"}`, yes ? { paramsHash: info.paramsHash } : {}));
      setA(r.action);
      await actions.mutate("GET", "/api/state");
      // The next thing from the same message (asked for together), now that this one is answered.
      const next = Array.isArray(info.next) ? (info.next as string[]) : [];
      if (next.length && r.action?.status !== "waiting") await actions.send(next[0]);
    } catch (e) {
      if ((e as ApiError).code !== "cancelled") setErr((e as Error).message);
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!a) return null;
  const pending = a.status === "pending";
  // Simple changes are confirmed with the “Yes” / “No” replies under the message, and Nikki's next message says what
  // happened, so this card only appears when something still needs you or didn't go to plan.
  if (!info.consequential && ["pending", "succeeded", "rejected", "approved"].includes(a.status)) return null;
  return (
    <div className="g-card action-card" role="group" aria-label="Change waiting for your decision">
      {modal}
      {pending ? (
        <>
          {isSend && (preview ? <SendPreview p={preview} /> : <p className="small muted">Loading the whole email…</p>)}
          {info.consequential && <p className="small muted">This one emails other people, so Nikki checks it’s you first (Face ID if you set it up, or your password; once every 15 minutes).</p>}
          <div className="row gap wrap">
            <button className="btn small primary" disabled={busy} onClick={() => decide(true)}>
              {busy ? "…" : info.approveLabel ?? a.approveLabel ?? "Yes, do it"}
            </button>
            <button className="btn small ghost" disabled={busy} onClick={() => decide(false)}>
              No
            </button>
          </div>
        </>
      ) : (
        <p className={`small ${a.status === "succeeded" ? "" : a.status === "failed" ? "error-text" : "muted"}`}>
          {outcomeText(a)}
          {a.status === "succeeded" && a.result?.link && (
            <>
              {" "}
              <a className="link" href={a.result.link} target="_blank" rel="noreferrer">
                Open in Google
              </a>
            </>
          )}
        </p>
      )}
      {a.status === "waiting" && a.result?.approval && <GoogleApproval approval={a.result.approval} forAction onDone={() => (load(), actions.mutate("GET", "/api/state"))} />}
      {err && <p className="small error-text">{err}</p>}
    </div>
  );
}
