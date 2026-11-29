"use client";

import { useSession } from "next-auth/react";
import DeleteAccount from "@/components/home/DeleteAccount";

export default function AccountDeletionPage() {
  const { data: session, status } = useSession();
  return <main className="grid min-h-dvh place-items-center bg-slate-50 p-4 text-slate-900">
    <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-sm">
      <h1 className="text-xl font-bold">Rauma account verification</h1>
      {status === "loading" ? <p role="status">Checking your session…</p> : <DeleteAccount session={session} fromGoogle />}
    </div>
  </main>;
}
