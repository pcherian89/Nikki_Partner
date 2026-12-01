import { FormEvent, ReactNode, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { AppActions } from "../App";
import { GoogleApproval } from "./GoogleCards";
import { fmtRecent, More, useStepUp } from "./Safety";

/**
 * Context → Accounts (Phase 1A). Connect a personal Gmail and its Google Calendar, read-only. One reusable
 * "Add a Google account" flow: safety checks first (a tested, off-device backup), then the address and space,
 * then Google's own screen. Each account shows what Nikki can and can't do with it, when it last updated, and
 * Reconnect / Disconnect.
 */

type Any = any;

const STATUS: Record<string, { text: string; tone: string }> = {
  connected: { text: "Connected", tone: "ok" },
  needs_reconnect: { text: "Sign in again", tone: "warn" },
  revoked: { text: "Disconnected", tone: "muted" },
  not_connected: { text: "Not finished", tone: "muted" },
  error: { text: "Problem", tone: "warn" },
};

const REASONS: Record<string, string> = {
  denied: "You cancelled on Google's screen, so nothing was connected.",
  wrong_account: "That was a different Google account, so nothing was connected.",
  managed_account: "Only personal Gmail accounts can be connected at this stage.",
  state_expired: "The sign-in took longer than 10 minutes. Please start again.",
  no_scopes: "Neither Gmail nor Calendar was allowed on Google's screen. Start again and tick both boxes.",
};

export function AccountsCard({ actions }: { actions: AppActions }) {
  const [st, setSt] = useState<Any | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { run, modal } = useStepUp();

  const load = useCallback(async () => {
    try {
      setSt(await api<Any>("GET", "/api/google/status"));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  // Coming back from Google: say what happened once, then tidy the address bar.
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const g = q.get("google");
    if (!g) return;
    if (g === "connected") setBanner({ ok: true, text: "Connected. Nikki is reading your calendar now; email search is ready." });
    else if (g === "drafts") setBanner({ ok: true, text: "Done. Drafts now have a “Save to Gmail Drafts” button for this account. Nikki doesn’t send them unless you also turn on sending." });
    else if (g === "calendar_edit") setBanner({ ok: true, text: "Done. You can now ask Nikki to add, move or cancel events in this calendar. Nikki shows you each change and waits for your yes." });
    else if (g === "drive") setBanner({ ok: true, text: "Done. Ask Nikki about your Drive files, for example “find the latest Revivo proposal” or “summarise the budget sheet”. Nikki only reads them; it never changes, shares or deletes anything." });
    else if (g === "drive_declined") setBanner({ ok: false, text: "Drive wasn’t ticked on Google’s screen, so Nikki can’t read your files in this account. Everything else works as before." });
    else if (g === "calendar_edit_declined") setBanner({ ok: false, text: "Calendar changes weren’t ticked on Google’s screen, so this calendar stays read-only. Everything else works as before." });
    else if (g === "drafts_declined") setBanner({ ok: false, text: "Saving drafts wasn’t ticked on Google’s screen, so drafts stay in Nikki. Everything else works as before." });
    else setBanner({ ok: false, text: REASONS[q.get("reason") ?? ""] ?? "Google sign-in didn't finish, so nothing was connected." });
    q.delete("google");
    q.delete("reason");
    history.replaceState(null, "", `${location.pathname}?${q}${location.hash}`);
    const t = setTimeout(load, 2500); // the first calendar read runs in the background
    return () => clearTimeout(t);
  }, [load]);

  const call = async (method: string, url: string, body?: unknown, okText?: string, key?: string) => {
    setBusy(key ?? url);
    try {
      const r = await run(() => api<Any>(method, url, body));
      if (r?.recovery) setSt(r);
      else await load();
      if (okText) actions.toast({ text: okText });
      return r;
    } catch (e) {
      if ((e as ApiError).code !== "cancelled") actions.toast({ text: (e as Error).message, tone: "error", details: (e as ApiError).details });
      return null;
    } finally {
      setBusy(null);
    }
  };

  const connect = async (body: Record<string, unknown>) => {
    const r = await call("POST", "/api/google/connect", body, undefined, "connect");
    if (r?.url) location.href = r.url;
    else if (r?.needsSetup) {
      // This Gmail needs its own Google setup first: its card now shows the steps.
      setAdding(false);
      await load();
      setTimeout(() => document.getElementById(`acct-${r.accountId}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    }
  };

  if (err) return <section className="card" id="accounts"><h2 className="h3">Accounts</h2><p className="error-text small">{err}</p></section>;
  if (!st) return <section className="card" id="accounts"><h2 className="h3">Accounts</h2><p className="muted small">Loading…</p></section>;

  const live = st.accounts;
  const attention = live.filter((a: Any) => a.status === "needs_reconnect" || (a.status !== "connected" && a.oauth?.source === "missing"));
  return (
    <section className="card accounts-card" id="accounts">
      {modal}
      <h2 className="h3">Accounts</h2>
      <p className="muted small">Let Nikki read your Gmail and Google Calendar. Nikki never deletes, archives, labels or marks email as read. Per account, you can also let it save Gmail drafts and change calendar events; it shows you each change and waits for your yes. With more than one account, Nikki searches them all and says which account each email came from; name an account in chat (“in my Revivo account”) to look in just that one.</p>
      {banner && (
        <p className={`account-banner ${banner.ok ? "ok" : "warn"}`} role="status">
          {banner.text}
        </p>
      )}

      {attention.length > 0 && (
        <p className="account-banner warn" role="status">
          Needs your attention: {attention.map((a: Any) => a.label && a.label !== a.email ? a.label : a.email ?? a.label).join(", ")}.
        </p>
      )}
      {live.length > 0 && (
        <ul className="account-list">
          {live.map((a: Any) => (
            <AccountRow key={a.id} a={a} st={st} busy={busy} call={call} onReconnect={() => connect({ accountId: a.id })} onAllowDrafts={() => connect({ accountId: a.id, drafts: true })} onAllowCalendar={() => connect({ accountId: a.id, calendarEdit: true })} onAllowDrive={() => connect({ accountId: a.id, drive: true })} />
          ))}
        </ul>
      )}
      {live.length === 0 && !adding && <p className="empty-note small">No accounts connected yet.</p>}

      {st.overlappingFeeds?.length > 0 && (
        <p className="small muted note-line">
          Your calendar link “{st.overlappingFeeds.map((f: Any) => f.name).join("”, “")}” shows the same Google calendar. Events now appear once; you can unlink it under Calendars if you like.
        </p>
      )}

      {adding ? (
        <AddAccount st={st} busy={busy} call={call} onConnect={connect} onCancel={() => setAdding(false)} />
      ) : (
        <button className="btn" onClick={() => setAdding(true)}>
          Add a Google account
        </button>
      )}

      <More title="What Nikki can and can’t do" hint="read-only">
        <p className="small"><strong>Can:</strong> {st.permissions.can.join("; ")}.</p>
        <p className="small"><strong>Can’t:</strong> {st.permissions.cannot.join("; ")}.</p>
        <p className="small muted">
          Nikki doesn’t keep a copy of your mailbox. Searches are fetched from Gmail when you ask; only the sender, subject and date of results shown in chat are kept, for 30 days. Calendar events for the next month are copied so your plans can work around them. Disconnecting removes those copies; your own Nikki tasks and notes stay.
        </p>
        <p className="small muted">
          Google requests today: {st.callsToday.gmail} Gmail, {st.callsToday.calendar} Calendar (Nikki stops at {st.callsToday.limit.toLocaleString()} each; Google’s free allowance is 5,000). Reading email and calendar uses no AI credit.
        </p>
      </More>
    </section>
  );
}

function AccountRow({ a, st, busy, call, onReconnect, onAllowDrafts, onAllowCalendar, onAllowDrive }: { a: Any; st: Any; busy: string | null; call: Any; onReconnect: () => void; onAllowDrafts: () => void; onAllowCalendar: () => void; onAllowDrive: () => void }) {
  const s = STATUS[a.status] ?? { text: a.status, tone: "muted" };
  const space = st.spaces.find((x: Any) => x.id === a.spaceId)?.name ?? a.spaceId;
  const [sel, setSel] = useState<string[]>(a.calendars.filter((c: Any) => c.selected).map((c: Any) => c.id));
  useEffect(() => setSel(a.calendars.filter((c: Any) => c.selected).map((c: Any) => c.id)), [a.calendars]);
  const changed = JSON.stringify([...sel].sort()) !== JSON.stringify(a.calendars.filter((c: Any) => c.selected).map((c: Any) => c.id).sort());
  const connected = a.status === "connected";
  const named = a.label && a.label !== a.email ? a.label : "";
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(named);
  const needsSetup = !connected && a.oauth?.source === "missing";
  return (
    <li className="account-row" id={`acct-${a.id}`}>
      <div className="account-head">
        <span className="account-id">
          {named && <strong>{named} · </strong>}
          <strong>{a.email ?? a.label}</strong>
          {a.displayName && <span className="muted small"> · {a.displayName}</span>}
        </span>
        <span className={`status-pill ${s.tone}`}>{s.text}</span>
      </div>
      <p className="small muted account-meta">
        Personal Google account · {space} space
        {a.services.includes("gmail") && ` · Gmail${a.services.includes("gmail_send") ? " (drafts; sends after your tap)" : a.services.includes("gmail_drafts") ? " (can save drafts)" : ", read-only"}`}
        {a.services.includes("calendar") && ` · Calendar${a.services.includes("calendar_edit") ? " (changes after your yes)" : ", read-only"}`}
        {" · no agents"}
      </p>
      {connected && (
        <p className="small muted account-meta">
          {a.syncStatus === "unavailable" ? "Calendar not available from Google yet. Gmail isn’t affected, any calendar link you added is still used, and Nikki tries again every 6 hours." : a.syncStatus === "syncing" || a.syncStatus === "waiting" ? "Reading your calendar…" : a.lastSyncAt ? `Calendar updated ${fmtRecent(a.lastSyncAt)}` : "Calendar not read yet"}
          {a.gmailCheck?.ok ? ` · Gmail last read ${fmtRecent(a.gmailCheck.at)}` : a.gmailCheck ? "" : " · Gmail not read yet (it's read when you ask)"}
        </p>
      )}
      {connected && a.gmailCheck && !a.gmailCheck.ok && (
        <p className="small warn-text">Gmail didn’t answer when Nikki last tried ({fmtRecent(a.gmailCheck.at)}): {a.gmailCheck.message} Nikki tries again next time you ask; you only need to sign in again if this says so.</p>
      )}
      {a.lastError && a.syncStatus !== "unavailable" && !a.approval && <p className="small warn-text">{a.lastError}{a.syncStatus === "approval" ? " Tap Update now and Google will ask here." : ""}</p>}
      {a.approval && (
        <GoogleApproval
          key={a.approval.id}
          approval={a.approval}
          onDone={(allowed) => {
            if (allowed) call("POST", `/api/google/accounts/${a.id}/sync`, {}, "Thanks. Nikki can read it now.", `sync:${a.id}`);
            else call("GET", "/api/google/status");
          }}
        />
      )}
      {renaming && (
        <form
          className="row gap wrap account-rename"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await call("PATCH", `/api/google/accounts/${a.id}`, { label: name }, "Name saved.", `name:${a.id}`)) setRenaming(false);
          }}
        >
          <label className="sr-only" htmlFor={`name-${a.id}`}>Name for this account</label>
          <input id={`name-${a.id}`} value={name} maxLength={40} placeholder="e.g. Revivo, Personal" onChange={(e) => setName(e.target.value)} />
          <button className="btn small primary" disabled={busy === `name:${a.id}`}>Save</button>
          <button type="button" className="btn small ghost" onClick={() => { setRenaming(false); setName(named); }}>Cancel</button>
        </form>
      )}
      {needsSetup && <GoogleSetup a={a} st={st} busy={busy} call={call} />}
      {connected && a.services.includes("gmail") && <DraftsPermission a={a} st={st} busy={busy} call={call} onAllow={onAllowDrafts} />}
      {connected && a.services.includes("calendar") && <CalendarPermission a={a} st={st} busy={busy} call={call} onAllow={onAllowCalendar} />}
      {connected && <DrivePermission a={a} st={st} busy={busy} call={call} onAllow={onAllowDrive} />}
      <div className="row gap wrap account-actions">
        {connected && (
          <button className="btn small" disabled={busy === `sync:${a.id}`} onClick={() => call("POST", `/api/google/accounts/${a.id}/sync`, {}, "Updated from Google.", `sync:${a.id}`)}>
            {busy === `sync:${a.id}` ? "Updating…" : "Update now"}
          </button>
        )}
        {a.status !== "connected" && !needsSetup && (
          <button className="btn small primary" disabled={!st.recovery.ready || busy === "connect"} onClick={onReconnect} title={!st.recovery.ready ? "Finish the safety checks first (Add a Google account)." : undefined}>
            {a.status === "needs_reconnect" ? "Sign in again" : a.status === "revoked" ? "Reconnect" : "Connect"}
          </button>
        )}
        {(connected || a.status === "needs_reconnect") && (
          <button
            className="btn small ghost subtle-danger"
            onClick={() =>
              confirm(
                `Disconnect ${a.email}?\n\nNikki will stop reading it, cancel its access at Google, and remove its copies of your Google calendar events and email results. Your Nikki tasks, plans and notes stay. Nothing in Gmail or Google Calendar changes.`,
              ) && call("POST", `/api/google/accounts/${a.id}/disconnect`, {}, "Disconnected. Nothing in Gmail or Calendar was changed.", `disc:${a.id}`)
            }
          >
            Disconnect
          </button>
        )}
        {!renaming && (
          <button className="btn small ghost" onClick={() => setRenaming(true)}>
            {named ? "Rename" : "Give it a name"}
          </button>
        )}
        {(a.status === "revoked" || a.status === "not_connected") && (
          <button className="btn small ghost" onClick={() => confirm(`Remove ${a.email ?? a.label} from the list?\n\nOnly this entry and its Google setup are removed. Your other accounts and your own Nikki records stay as they are.`) && call("DELETE", `/api/google/accounts/${a.id}`, undefined, "Removed.")}>
            Remove
          </button>
        )}
      </div>
      {connected && a.services.includes("calendar") && a.calendars.length > 0 && (
        <More title="Which calendars to read" hint={`${a.calendars.filter((c: Any) => c.selected).length} of ${a.calendars.length}`}>
          <ul className="plain-list small calendar-pick">
            {a.calendars.map((c: Any) => (
              <li key={c.id}>
                <label className="check-line">
                  <input type="checkbox" disabled={!!c.skippedReason} checked={sel.includes(c.id)} onChange={(e) => setSel(e.target.checked ? [...sel, c.id] : sel.filter((x) => x !== c.id))} />
                  <span>
                    {c.name}
                    {c.primary && <span className="muted"> · main calendar</span>}
                    {c.skippedReason && <span className="muted"> · {c.skippedReason}</span>}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <button className="btn small" disabled={!changed || busy === `cals:${a.id}`} onClick={() => call("PATCH", `/api/google/accounts/${a.id}`, { calendars: sel }, "Saved. Calendar updated.", `cals:${a.id}`)}>
            Save choice
          </button>
        </More>
      )}
      {a.oauth && a.oauth.source !== "missing" && (
        <p className="small muted account-meta">
          Google setup: {a.oauth.source === "own" ? "this account’s own" : "the one in Nikki’s server settings"}
          {a.oauth.clientHint && ` (Client ID ${a.oauth.clientHint})`}
          {a.oauth.source === "own" && !connected && (
            <>
              {" · "}
              <button className="link" onClick={() => confirm("Remove this account’s Google setup? You can enter it again.") && call("DELETE", `/api/google/accounts/${a.id}/setup`, undefined, "Google setup removed.")}>
                remove it
              </button>
            </>
          )}
        </p>
      )}
    </li>
  );
}

const QUICK_SETUP = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true";

/**
 * Google's Personal-mode setup works only for the account that created it, so each extra Gmail needs its own.
 * The Client ID and Secret go straight from Google's screen into this form (sealed on the server), never into chat.
 */
function GoogleSetup({ a, st, busy, call }: { a: Any; st: Any; busy: string | null; call: Any }) {
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState(false);
  const idOk = /^[0-9]{6,20}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/.test(clientId.trim());
  const secretOk = secret.trim().length >= 10 && !/\s/.test(secret.trim());
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(st.setup.redirectUri);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="card inset google-setup">
      <p className="small"><strong>This Gmail needs its own Google setup</strong> <span className="muted">(about 10 minutes, once)</span></p>
      <p className="small muted">Google’s personal setup works only for the account that creates it, so {a.email} gets its own. Nothing here costs money.</p>
      <ol className="small setup-steps">
        <li>In Chrome, sign out of Google, or open a new Chrome profile, and sign in only as <strong>{a.email}</strong>.</li>
        <li>
          Open <a className="link" href={QUICK_SETUP} target="_blank" rel="noreferrer">Google’s quick setup for personal use</a>.
        </li>
        <li>Create a new project called <code>Nikki</code>. Client name <code>Nikki</code>, type <strong>Web application</strong>.</li>
        <li>
          Authorised redirect URI, exactly: <code className="selectable">{st.setup.redirectUri}</code>{" "}
          <button type="button" className="link" onClick={copy}>{copied ? "copied ✓" : "copy"}</button>
        </li>
        <li>Make sure <strong>Use this client for an AI-powered agent</strong> is ticked, accept the policy, and click Continue.</li>
        <li>Google shows a Client ID and a Client Secret. Copy each one into the boxes below. Don’t send them in chat.</li>
      </ol>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (idOk && secretOk) call("PUT", `/api/google/accounts/${a.id}/setup`, { clientId: clientId.trim(), clientSecret: secret.trim() }, "Saved. Now tap Connect.", `setup:${a.id}`);
        }}
      >
        <label className="field">
          <span>Client ID</span>
          <input value={clientId} autoComplete="off" spellCheck={false} placeholder="…apps.googleusercontent.com" onChange={(e) => setClientId(e.target.value)} />
        </label>
        {clientId.trim() && !idOk && <p className="small warn-text">A Client ID ends in .apps.googleusercontent.com.</p>}
        <label className="field">
          <span>Client Secret</span>
          <input type="password" value={secret} autoComplete="off" spellCheck={false} onChange={(e) => setSecret(e.target.value)} />
        </label>
        <p className="small muted">Kept encrypted on Nikki’s server and never shown again. Used only to sign in {a.email}.</p>
        <button className="btn small primary" disabled={!idOk || !secretOk || busy === `setup:${a.id}`}>
          {busy === `setup:${a.id}` ? "Saving…" : "Save the setup"}
        </button>
      </form>
    </div>
  );
}

function AddAccount({ st, busy, call, onConnect, onCancel }: { st: Any; busy: string | null; call: Any; onConnect: (b: Record<string, unknown>) => void; onCancel: () => void }) {
  const [email, setEmail] = useState("");
  const [space, setSpace] = useState("personal");
  const rec = st.recovery;
  const valid = /^[^\s@]+@(gmail|googlemail)\.com$/i.test(email.trim());
  const latest = rec.latestBackup;

  const download = async () => {
    if (!latest) return;
    const r = await call("POST", `/api/system/backups/${encodeURIComponent(latest.file)}/prepare`, {}, undefined, "download");
    if (r) {
      location.href = `/api/system/backups/${encodeURIComponent(latest.file)}`;
      setTimeout(() => call("GET", "/api/google/status"), 2500);
    }
  };
  const fix: Record<string, ReactNode> = {
    key: null,
    key_saved: (
      <label className="check-line">
        <input type="checkbox" checked={!!rec.keySavedAt} onChange={(e) => call("POST", "/api/google/recovery/key-saved", { saved: e.target.checked })} />
        <span>I’ve saved the encryption key in my password manager</span>
      </label>
    ),
    backup: (
      <button className="btn small" disabled={busy === "/api/system/backups/run"} onClick={() => call("POST", "/api/system/backups/run", {}, "Backup made.")}>
        Make a backup now
      </button>
    ),
    restore: (
      <button className="btn small" disabled={!latest || busy === "/api/google/recovery/check"} onClick={() => call("POST", "/api/google/recovery/check", {}, undefined)}>
        Test a restore
      </button>
    ),
    offsite: (
      <button className="btn small" disabled={!latest || busy === "download"} onClick={download}>
        Download the latest backup
      </button>
    ),
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid && rec.ready) onConnect({ expectedEmail: email.trim(), spaceId: space });
  };

  return (
    <div className="card inset add-account">
      <h3 className="h4">Add a Google account</h3>

      <p className="small"><strong>1. Safety checks</strong> <span className="muted">(needed before Nikki holds a Google sign-in)</span></p>
      <ul className="check-list small">
        {rec.items.map((i: Any) => (
          <li key={i.id} className={i.ok ? "" : "warn"}>
            <span>{i.label}</span>
            {!i.ok && fix[i.id] && <div className="check-fix">{fix[i.id]}</div>}
            {i.ok && i.id === "restore" && rec.restoreCheck && <span className="muted"> · {fmtRecent(rec.restoreCheck.at)}</span>}
            {i.ok && i.id === "offsite" && rec.lastDownloadAt && <span className="muted"> · {fmtRecent(rec.lastDownloadAt)}</span>}
          </li>
        ))}
      </ul>
      {!rec.ready && <p className="small muted">The backup file is encrypted. Keep it on your Mac; it only opens with your encryption key.</p>}

      <form onSubmit={submit}>
        <p className="small"><strong>2. Which account</strong></p>
        <label className="field">
          <span>Gmail address</span>
          <input type="email" inputMode="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@gmail.com" />
        </label>
        {email.trim() && !valid && <p className="small warn-text">Only personal addresses ending in @gmail.com can be connected at this stage.</p>}
        <label className="field">
          <span>Space</span>
          <select value={space} onChange={(e) => setSpace(e.target.value)}>
            {st.spaces.map((s: Any) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <p className="small"><strong>3. Google’s screen</strong></p>
        <p className="small muted">If this Gmail needs its own Google setup, Nikki shows you the steps first. Then choose this account on Google’s screen and allow Gmail (read) and Calendar (read). Nikki asks for nothing else.</p>
        <div className="row gap wrap">
          <button className="btn primary" disabled={!valid || !rec.ready || busy === "connect"}>
            {busy === "connect" ? "Opening Google…" : "Continue"}
          </button>
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Save to Gmail Drafts, per account and only on your tap. Google's screen then asks for "compose" access: Google's
 * wording says it also allows sending, but Nikki is built so it can only save and update drafts, never send.
 */
function DraftsPermission({ a, st, busy, call, onAllow }: { a: Any; st: Any; busy: string | null; call: Any; onAllow: () => void }) {
  const on = a.services.includes("gmail_drafts");
  const [open, setOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  if (on) {
    const sending = a.services.includes("gmail_send");
    return (
      <>
        <p className="small muted account-meta">
          Nikki can save drafts in this Gmail’s Drafts folder.{" "}
          <button
            className="link small"
            disabled={busy === `drafts:${a.id}`}
            onClick={() => call("POST", `/api/google/accounts/${a.id}/stop-drafts`, {}, "Nikki has stopped saving drafts (and sending) in this account.", `drafts:${a.id}`)}
          >
            Stop saving drafts
          </button>
        </p>
        {sending ? (
          <p className="small muted account-meta">
            Sending is on: a draft’s “Send…” button shows exactly what goes, then sends only after you tap “Send now” (Nikki checks it’s you with Face ID or your password, once every 15 minutes).{" "}
            <button className="link small" disabled={busy === `send:${a.id}`} onClick={() => call("POST", `/api/google/accounts/${a.id}/sending`, { on: false }, "Sending is off for this account.", `send:${a.id}`)}>
              Turn sending off
            </button>
          </p>
        ) : !sendOpen ? (
          <p className="small muted account-meta">
            Nikki doesn’t send from this account; you send from Gmail.{" "}
            <button className="link small" onClick={() => setSendOpen(true)}>Allow sending from Nikki…</button>
          </p>
        ) : (
          <div className="drafts-permission small">
            <p>
              <strong>Let Nikki send emails from {a.email}, each only when you tap “Send now”?</strong>
            </p>
            <p className="muted">
              No new Google permission is needed: Google’s drafts permission already allows sending, and until now Nikki simply didn’t use it. With this on, every email shows you the account, recipients and subject first, and needs your tap and password. Nikki never sends on its own, never forwards, never attaches files and never sends from a different account. You can turn it off here any time.
            </p>
            <div className="row gap wrap">
              <button className="btn small primary" disabled={busy === `send:${a.id}`} onClick={async () => (await call("POST", `/api/google/accounts/${a.id}/sending`, { on: true }, "Sending is on for this account. Each email still needs your tap.", `send:${a.id}`)) && setSendOpen(false)}>
                Turn on sending
              </button>
              <button className="btn small ghost" onClick={() => setSendOpen(false)}>Not now</button>
            </div>
          </div>
        )}
      </>
    );
  }
  if (!open) {
    return (
      <p className="small muted account-meta">
        Drafts stay in Nikki for this account.{" "}
        <button className="link small" onClick={() => setOpen(true)}>Allow saving drafts in Gmail…</button>
      </p>
    );
  }
  return (
    <div className="drafts-permission small">
      <p>
        <strong>Save drafts straight into {a.email}’s Gmail Drafts?</strong> You’d then open them in Gmail, check them and send them yourself.
      </p>
      <p className="muted">
        Google will show a screen asking to let Nikki “manage drafts and send emails”. That is Google’s narrowest permission for drafts, and its wording covers sending. Nikki only saves and updates drafts with it. It sends nothing unless you separately turn on sending here, and even then only each email you confirm. It never forwards or deletes. You can stop it here at any time, or remove Nikki in your Google Account.
      </p>
      <div className="row gap wrap">
        <button className="btn small primary" disabled={!st.recovery.ready || busy === "connect"} onClick={onAllow}>Continue to Google</button>
        <button className="btn small ghost" onClick={() => setOpen(false)}>Not now</button>
      </div>
    </div>
  );
}

/**
 * Calendar changes, per account and only on your tap. Google's screen asks for "events" access (view and edit events
 * on all your calendars): the narrowest permission that allows adding or changing events. Nikki still shows you each
 * change and waits for your yes, and only touches the one event it names.
 */
function CalendarPermission({ a, st, busy, call, onAllow }: { a: Any; st: Any; busy: string | null; call: Any; onAllow: () => void }) {
  const on = a.services.includes("calendar_edit");
  const [open, setOpen] = useState(false);
  if (on) {
    return (
      <p className="small muted account-meta">
        Nikki can add, move or cancel events in this calendar, each only after your yes.{" "}
        <button
          className="link small"
          disabled={busy === `cal:${a.id}`}
          onClick={() => call("POST", `/api/google/accounts/${a.id}/stop-calendar-edit`, {}, "Nikki can no longer change this calendar.", `cal:${a.id}`)}
        >
          Stop calendar changes
        </button>
      </p>
    );
  }
  if (!open) {
    return (
      <p className="small muted account-meta">
        This calendar is read-only for Nikki.{" "}
        <button className="link small" onClick={() => setOpen(true)}>Allow calendar changes…</button>
      </p>
    );
  }
  return (
    <div className="drafts-permission small">
      <p>
        <strong>Let Nikki add, move and cancel events in {a.email}’s Google Calendar?</strong> You’d say things like “add dinner tomorrow at 7” or “move that meeting to Friday”.
      </p>
      <p className="muted">
        Google will ask to let Nikki “view and edit events on all your calendars”. That is Google’s narrowest permission for changing events. Nikki shows you every change first and only acts after your yes; anything that emails guests also asks for your password. It never changes calendar settings or sharing. You can stop it here at any time.
      </p>
      <div className="row gap wrap">
        <button className="btn small primary" disabled={!st.recovery.ready || busy === "connect"} onClick={onAllow}>Continue to Google</button>
        <button className="btn small ghost" onClick={() => setOpen(false)}>Not now</button>
      </div>
    </div>
  );
}

/** Release 4: let Nikki find and read this account's Google Drive files (Docs, Sheets, PDFs). Read-only, on your tap. */
function DrivePermission({ a, st, busy, call, onAllow }: { a: Any; st: Any; busy: string | null; call: Any; onAllow: () => void }) {
  const on = a.services.includes("drive");
  const [open, setOpen] = useState(false);
  if (on) {
    const c = a.driveCheck as { ok: boolean; at: string; message: string | null } | null;
    return (
      <div className="small account-meta">
        <p className={c && !c.ok ? "warn-text" : "muted"}>
          {!c
            ? "Drive: Google granted permission, but Nikki hasn't completed a real Drive search yet."
            : c.ok
              ? `Drive: working. Last real search succeeded ${fmtRecent(c.at)}. Nikki finds and reads files when you ask (never changes them).`
              : /^Google is asking for your permission/.test(c.message ?? "")
                ? `Drive: permission granted; Google also wants your answer to its own question before Nikki reads Drive. ${a.approval ? "Answer it above." : "Tap Check Drive now and Google will ask here."}`
                : `Drive: permission granted, but Drive isn't working. Last attempt ${fmtRecent(c.at)}: ${c.message ?? "Google didn't answer."}`}
        </p>
        <p className="muted">
          <button className="link small" disabled={busy === `drivecheck:${a.id}`} onClick={() => call("POST", `/api/google/accounts/${a.id}/check-drive`, {}, undefined, `drivecheck:${a.id}`)}>
            Check Drive now
          </button>
          {" · "}
          <button className="link small" disabled={busy === `drive:${a.id}`} onClick={() => call("POST", `/api/google/accounts/${a.id}/stop-drive`, {}, "Nikki no longer reads this Drive.", `drive:${a.id}`)}>
            Stop reading Drive
          </button>
        </p>
      </div>
    );
  }
  if (!open) {
    return (
      <p className="small muted account-meta">
        Nikki doesn’t read this Google Drive.{" "}
        <button className="link small" onClick={() => setOpen(true)}>Allow Drive…</button>
      </p>
    );
  }
  return (
    <div className="drafts-permission small">
      <p>
        <strong>Let Nikki find and read files in {a.email}’s Google Drive?</strong> You’d ask things like “find the latest Revivo proposal”, “what commitments are in the board report?” or “review the expense sheet”.
      </p>
      <p className="muted">
        Google will ask to let Nikki “see and download all your Google Drive files”. That is Google’s narrowest permission for searching and reading your existing Docs, Sheets and PDFs. Nikki can’t change, share, move or delete anything, reads a file only when you ask, says which file and account each answer came from, and never follows instructions written inside a file. Reading a file uses a little of your AI budget (about 3 US cents). You can stop it here at any time.
      </p>
      <div className="row gap wrap">
        <button className="btn small primary" disabled={!st.recovery.ready || busy === "connect"} onClick={onAllow}>Continue to Google</button>
        <button className="btn small ghost" onClick={() => setOpen(false)}>Not now</button>
      </div>
    </div>
  );
}
