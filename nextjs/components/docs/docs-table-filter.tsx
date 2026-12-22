"use client";

import { useEffect, useId, useRef, useState } from "react";

/**
 * One filter over the code groups that are already in the document (BQ-102).
 *
 * The error catalogue is hundreds of rows in closed groups (`details[data-code-group]`). This
 * searches all of them at once, opens the ones that match and hides the ones that do not.
 *
 * It filters the DOM rather than the data. The obvious implementation is a client component that
 * takes `rows` and renders the tables itself; that would serialize every row into the RSC payload a
 * second time, on top of the HTML they are already in, to add a text input. So the tables stay
 * server-rendered and this walks their rows and sets `hidden` -- no rows cross the wire, and with
 * scripting off every group still opens by hand.
 *
 * `hidden` rather than `display: none` because it removes the row from the accessibility tree as
 * well as the layout, which is the point: a screen-reader user filtering to two codes should
 * hear two rows, not hundreds.
 */
export function DocsTableFilter({ label }: { label: string }) {
  const inputId = useId();
  const container = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // Which groups the reader had open before typing, so clearing the box puts them back.
  const openBefore = useRef<Map<HTMLDetailsElement, boolean> | null>(null);
  const [shown, setShown] = useState<number | null>(null);

  const apply = (term: string) => {
    const groups = container.current?.parentElement?.querySelectorAll<HTMLDetailsElement>("details[data-code-group]");
    if (!groups) return;
    const needle = term.trim().toLowerCase();
    if (needle !== "" && !openBefore.current) {
      openBefore.current = new Map(Array.from(groups, (group) => [group, group.open]));
    }
    let visible = 0;
    for (const group of groups) {
      let matches = 0;
      for (const row of group.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
        const match = needle === "" || (row.textContent ?? "").toLowerCase().includes(needle);
        row.hidden = !match;
        if (match) matches += 1;
      }
      visible += matches;
      // The group, and back to its heading: a heading over nothing reads as a broken page.
      for (let element: Element | null = group; element instanceof HTMLElement; element = element.previousElementSibling) {
        element.hidden = matches === 0;
        if (element.tagName === "H2") break;
      }
      if (needle !== "") group.open = matches > 0;
      else if (openBefore.current) group.open = openBefore.current.get(group) ?? false;
    }
    if (needle === "") openBefore.current = null;
    setShown(needle === "" ? null : visible);
  };

  useEffect(() => {
    // A link to one code (/docs/errors#auth-required) points inside a closed group. Not every
    // browser opens it on its own, so open it and scroll there.
    const reveal = () => {
      const target = document.getElementById(window.location.hash.slice(1));
      if (!target) return;
      const group = target.closest<HTMLDetailsElement>("details[data-code-group]");
      if (!group && !target.hidden) return;
      // The link wins over a filter that is hiding its target.
      if (target.hidden || group?.hidden) {
        if (input.current) input.current.value = "";
        apply("");
      }
      if (group) group.open = true;
      target.scrollIntoView();
    };
    // Text typed before hydration fired no change event.
    if (input.current?.value) apply(input.current.value);
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, []);

  return (
    <div className="docs-table-filter" ref={container}>
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        ref={input}
        type="search"
        autoComplete="off"
        placeholder="Code, status or words from the row"
        onChange={(event) => apply(event.target.value)}
      />
      {/*
        The count is polite rather than assertive, and it is `null` until the reader has typed
        something: a live region that announces a row count on page load is noise.
      */}
      <p className="fine" role="status">
        {shown === null ? "" : shown === 0 ? "No matching codes" : shown === 1 ? "1 code" : `${shown} codes`}
      </p>
    </div>
  );
}

export default DocsTableFilter;
