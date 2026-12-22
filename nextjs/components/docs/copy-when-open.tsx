"use client";

import { useEffect, useRef, useState } from "react";
import { DocsCopyButton } from "@/components/docs-copy-button";

/**
 * The Copy button of a code block that sits inside a closed <details>.
 *
 * /api carries 218 example responses, each behind its own disclosure. A rendered Copy button is
 * ~570 bytes of SVG and label markup in the HTML, and the page used to carry one per example
 * whether or not anyone opened it (about 124 KB of a 1.26 MB document), plus the example body a
 * second time as a prop in the RSC payload. Nobody can press a button inside a closed disclosure,
 * so it is mounted when the disclosure first opens and not before.
 *
 * Nothing the reader can read is withheld: the example itself stays in the markup, closed or not.
 * The value copied is the text of the sibling <pre> -- `CodeTokens` keeps the characters unchanged
 * by construction (lib/docs-highlight.test.ts) -- so there is no second copy of the body to drift.
 *
 * The open state is watched with a MutationObserver on the `open` attribute rather than the
 * `toggle` event: it also fires for a fragment link or find-in-page opening the disclosure, and
 * it runs before the next paint, so the control is there in the first frame the block is visible.
 */
export function CopyWhenOpen({ label = "Copy" }: { label?: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  const [value, setValue] = useState<string | null>(null);

  useEffect(() => {
    const node = slot.current;
    const disclosure = node?.closest("details");
    if (!node || !disclosure) return;
    const read = () => {
      if (!disclosure.open) return false;
      setValue(node.closest("figure")?.querySelector("pre")?.textContent ?? "");
      return true;
    };
    if (read()) return;
    const observer = new MutationObserver(() => {
      if (read()) observer.disconnect();
    });
    observer.observe(disclosure, { attributes: true, attributeFilter: ["open"] });
    return () => observer.disconnect();
  }, []);

  return value === null ? <span ref={slot} /> : <DocsCopyButton value={value} label={label} />;
}
