"use client";

import { useEffect, useState } from "react";
import styles from "./overview.module.css";

const SECTIONS = [
  ["overview", "Overview"],
  ["honesty-notes", "Honesty notes"],
  ["results", "Benchmarks"],
  ["methodology", "Methodology"],
] as const;

/* The current section is the last one whose top has passed under the sticky strip. */
export function Subnav() {
  const [current, setCurrent] = useState<string>(SECTIONS[0][0]);

  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const line = (document.querySelector(`.${styles.subnav}`)?.getBoundingClientRect().bottom ?? 0) + 24;
      const passed = SECTIONS.filter(([id]) => (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <= line);
      setCurrent(passed.at(-1)?.[0] ?? SECTIONS[0][0]);
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return (
    <nav className={styles.subnav} aria-label="On this page">
      {SECTIONS.map(([id, label]) => (
        <a key={id} href={`#${id}`} aria-current={current === id ? "location" : undefined}>{label}</a>
      ))}
    </nav>
  );
}
