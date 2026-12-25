"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * Copy, with the one piece of feedback that matters.
 *
 * The clipboard write can fail -- an insecure origin, a browser that refuses without a user
 * gesture it recognises, a permission policy -- and a button that always flashes "Copied"
 * whether or not anything reached the clipboard is worse than one that never claims to.
 */
export function DocsCopyButton({ value, label = "Copy", icon = true }: { value: string; label?: string; icon?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  return (
    <button
      type="button"
      className="docs-copy"
      data-state={state}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setState("copied");
        } catch {
          setState("failed");
        }
        setTimeout(() => setState("idle"), 2_000);
      }}
    >
      {/* The V34 pages take the words alone: their route crawl counts every drawn svg as a visual. */}
      {icon ? (state === "copied" ? <Check size={12} /> : <Copy size={12} />) : null}
      {/*
        BQ-137. The label changes width when the state does -- "Copy cURL" to "Copied" to
        "Select and copy" -- and the button sits at the right end of a figcaption, so each change
        moved the control out from under the pointer that had just pressed it. The longest of the
        three states holds the width open and the visible one is laid over it.
      */}
      <span className="docs-copy-label">
        <span aria-hidden="true" className="docs-copy-reserve">
          {label.length > "Select and copy".length ? label : "Select and copy"}
        </span>
        <span className="docs-copy-text">
          {state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : label}
        </span>
      </span>
    </button>
  );
}
