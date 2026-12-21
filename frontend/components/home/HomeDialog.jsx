"use client";

import { useEffect, useRef } from "react";

export default function HomeDialog({ titleId, onClose, busy, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector("input[autofocus], input[data-initial-focus]")?.focus();
    return () => dialog.close();
  }, []);

  return <dialog ref={ref} className="home-dialog" aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    {children}
  </dialog>;
}
