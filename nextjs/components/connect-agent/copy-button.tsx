"use client";

import { useRef, useState } from "react";
import s from "./agent-page.module.css";

/*
  Copies one block of text. If the browser refuses (no clipboard permission, an insecure frame), the text is selected in
  place and the status line says to copy it by hand: the failure is stated, never swallowed. With no script at all the block
  is still plain selectable text.
*/
export function CopyButton({ text, label, copy, copied, failed }: { text: string; label: string; copy: string; copied: string; failed: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 4000);
  }

  return (
    <span className={s.copyWrap}>
      <button type="button" className={s.copyButton} onClick={onCopy} aria-label={`${copy}: ${label}`}>
        {state === "copied" ? copied : copy}
      </button>
      <span role="status" className={s.copyStatus}>{state === "copied" ? copied : state === "failed" ? failed : ""}</span>
    </span>
  );
}
