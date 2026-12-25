"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import s from "./code-block.module.css";

/**
 * One tab per client. Every panel is in the server's HTML and the inactive ones are `hidden`, so a
 * reader without JavaScript or an agent reading the page still finds each client's block.
 */
export function ClientTabs({ label, tabs }: { label: string; tabs: ReadonlyArray<{ name: string; content: ReactNode }> }) {
  const [active, setActive] = useState(0);
  const uid = useId();
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? tabs.length - 1
      : null;
    if (next === null) return;
    event.preventDefault();
    setActive(next);
    buttons.current[next]?.focus();
  };

  return (
    <>
      <div className={s.tabs} role="tablist" aria-label={label}>
        {tabs.map((tab, index) => (
          <button
            key={tab.name}
            ref={(node) => { buttons.current[index] = node; }}
            type="button"
            role="tab"
            id={`${uid}tab${index}`}
            className={s.tab}
            aria-selected={index === active}
            aria-controls={`${uid}panel${index}`}
            tabIndex={index === active ? 0 : -1}
            onClick={() => setActive(index)}
            onKeyDown={(event) => onKey(event, index)}
          >
            {tab.name}
          </button>
        ))}
      </div>
      {tabs.map((tab, index) => (
        <div key={tab.name} id={`${uid}panel${index}`} className={s.panel} role="tabpanel" aria-labelledby={`${uid}tab${index}`} hidden={index !== active}>
          {tab.content}
        </div>
      ))}
    </>
  );
}
