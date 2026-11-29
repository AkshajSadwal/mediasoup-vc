"use client";

import Link from "next/link";
import { useState } from "react";
import { signIn, signOut } from "next-auth/react";

const proofKey = "rauma-account-deletion-proof";

async function request(session, endpoint, body) {
  const response = await fetch("/api/auth/" + endpoint, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (session.backendToken || "") },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Could not confirm account deletion. Try signing in again.");
  return data;
}

export default function DeleteAccount({ session, fromGoogle = false }) {
  const [open, setOpen] = useState(fromGoogle);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [accepted, setAccepted] = useState(null);
  const google = session?.user?.provider === "google";

  async function submit(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (google && !fromGoogle) {
        const { challenge } = await request(session, "deletion-proof", {});
        sessionStorage.setItem(proofKey, JSON.stringify({ challenge, userId: session.user.id }));
        await signIn("google", { callbackUrl: "/account-deletion" }, { prompt: "select_account" });
        return;
      }
      let body = { confirm: true, password };
      if (fromGoogle) {
        const proof = JSON.parse(sessionStorage.getItem(proofKey) || "null");
        if (!google || !proof || proof.userId !== session.user.id) {
          throw new Error("Sign in to the original Google account and restart deletion from Account settings.");
        }
        body = { confirm: true, challenge: proof.challenge };
      }
      const result = await request(session, "account-deletion", body);
      setAccepted(result.complete ? "Your account was deleted." :
        "Your account is closed. Rauma will retry removal of remaining local data.");
      setPassword("");
      try { sessionStorage.removeItem(proofKey); } catch { /* storage is optional for password accounts */ }
      void signOut({ redirect: false }).catch(() => undefined);
    } catch (failure) {
      setError(failure.message || "Could not delete the account.");
    } finally { setBusy(false); }
  }

  if (accepted) return <p className="rounded-xl bg-slate-100 p-3 text-sm" role="status">{accepted} <Link className="underline" href="/">Return home</Link></p>;
  if (!session?.user?.id) return <p className="mt-4">Account verification expired. <Link className="underline" href="/">Return home</Link> and start again from Account settings.</p>;
  return <section className="mt-5 border-t border-[#edf1f6] pt-4">
    {!open ? <button className="min-h-11 rounded-xl px-3 text-sm font-semibold text-red-700 hover:bg-red-50"
      type="button" onClick={() => setOpen(true)}>Delete account</button> :
      <form className="grid gap-3 text-sm" onSubmit={submit}>
        <h3 className="text-base font-semibold text-red-800">Permanently delete account</h3>
        <p>This removes access to your account, your profile and meeting permissions. Shared meeting records remain for other participants.</p>
        {!!session.user?.username && <p>Account: <strong>{session.user.username}</strong></p>}
        {!google && !fromGoogle && <label className="grid gap-1">Current password
          <input type="password" required maxLength={128} autoComplete="current-password" value={password}
            onChange={(event) => setPassword(event.target.value)} className="min-h-11 rounded-xl border px-3" />
        </label>}
        {google && !fromGoogle && <p>Verify the same Google account to continue.</p>}
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <div className="flex flex-wrap gap-2">
          {fromGoogle ? <Link className="inline-flex min-h-11 items-center px-3 font-semibold" href="/">Cancel</Link> :
            <button type="button" className="min-h-11 px-3 font-semibold" disabled={busy}
              onClick={() => { setOpen(false); setError(""); setPassword(""); }}>Cancel</button>}
          <button className="min-h-11 rounded-xl bg-red-700 px-4 font-semibold text-white disabled:opacity-60"
            disabled={busy || !session.backendToken} type="submit">
            {busy ? "Working…" : google && !fromGoogle ? "Verify with Google" : "Permanently delete account"}
          </button>
        </div>
      </form>}
  </section>;
}
