import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { api, ApiError } from "../api";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const passkeysSupported = () => typeof window !== "undefined" && !!window.PublicKeyCredential;
/** What to call it on this device. */
export const passkeyName = () => (/iPhone|iPad/.test(navigator.userAgent) ? "Face ID" : /Macintosh/.test(navigator.userAgent) ? "Touch ID" : "your passkey");

const friendly = (e: unknown) => {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return "Cancelled. You can try again or use your password.";
  if (name === "InvalidStateError") return "This device already has a passkey for Nikki.";
  return (e as Error)?.message || "That didn't work. Use your password.";
};

/** Confirms it's you with Face ID / Touch ID / a passkey (same effect as typing the password). */
export async function verifyWithPasskey(): Promise<void> {
  const optionsJSON = await api<Any>("POST", "/api/auth/passkey/verify-options", {});
  let response;
  try {
    response = await startAuthentication({ optionsJSON });
  } catch (e) {
    throw new ApiError(friendly(e), 0, "passkey_cancelled");
  }
  await api("POST", "/api/auth/passkey/verify", { response });
}

/** "Do you have a passkey?" for the step-up window. */
export function useHasPasskey() {
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!passkeysSupported()) return;
    api<{ passkeys: Any[] }>("GET", "/api/auth/passkeys").then((r) => setHas(r.passkeys.length > 0), () => undefined);
  }, []);
  return has;
}

/** Context → Security: set up Face ID for approvals on this device, see and remove passkeys. */
export function PasskeySection({ run, toast }: { run: <T>(fn: () => Promise<T>) => Promise<T>; toast: (t: { text: string; tone?: "error" }) => void }) {
  const [list, setList] = useState<Any[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<{ passkeys: Any[] }>("GET", "/api/auth/passkeys").then((r) => setList(r.passkeys), () => setList([]));
  useEffect(() => {
    load();
  }, []);
  const add = async () => {
    setBusy(true);
    try {
      const optionsJSON = await run(() => api<Any>("POST", "/api/auth/passkeys/register-options", {}));
      let response;
      try {
        response = await startRegistration({ optionsJSON });
      } catch (e) {
        throw new Error(friendly(e));
      }
      await api("POST", "/api/auth/passkeys/register", { response });
      toast({ text: `${passkeyName()} is set up for approvals on this device.` });
      await load();
    } catch (e) {
      if ((e as ApiError).code !== "cancelled") toast({ text: (e as Error).message, tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    try {
      await run(() => api("DELETE", `/api/auth/passkeys/${encodeURIComponent(id)}`));
      toast({ text: "Removed. Nikki asks for your password on that device instead." });
      await load();
    } catch (e) {
      if ((e as ApiError).code !== "cancelled") toast({ text: (e as Error).message, tone: "error" });
    }
  };
  return (
    <>
      <p className="small muted">
        Confirm sensitive steps (like sending an email) with {passkeyName()} instead of retyping your password. It’s built into your device: nothing is
        paid, and your face or fingerprint never leaves the phone. Signing in still uses your password, and your password always works instead.
      </p>
      {list && list.length > 0 && (
        <ul className="plain-list small">
          {list.map((p) => (
            <li key={p.id} className="row gap center-y" style={{ justifyContent: "space-between", padding: "6px 0" }}>
              <span>
                <strong>{p.label}</strong>
                <br />
                <span className="muted">{p.lastUsedAt ? `Last used ${new Date(p.lastUsedAt).toLocaleDateString()}` : "Not used yet"}</span>
              </span>
              <button className="btn small ghost" onClick={() => remove(p.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {passkeysSupported() ? (
        <button className="btn small" disabled={busy} onClick={add}>
          {busy ? "Waiting for your device…" : list && list.length ? "Add another device" : `Use ${passkeyName()} on this device`}
        </button>
      ) : (
        <p className="small muted">This browser doesn’t support passkeys.</p>
      )}
    </>
  );
}
