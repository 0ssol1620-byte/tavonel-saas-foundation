"use client";

import { useEffect } from "react";

/*
  Marks the chapter being read with aria-current="location" in both copies of the guide's index. It renders
  nothing and sets the attribute on the server-rendered links, so the index works the same without script.
*/
export function GuideTocSpy({ ids }: { ids: readonly string[] }) {
  useEffect(() => {
    let frame = 0;
    let current = "";
    const update = () => {
      frame = 0;
      /* The chapter being read is the last one whose top has passed the upper third; at the foot, the last one. */
      const line = window.innerHeight / 3;
      const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      let next = ids[0] ?? "";
      for (const id of ids) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && (atEnd || top <= line)) next = id;
      }
      if (next === current) return;
      current = next;
      for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-guide-rail] a")) {
        if (link.hash !== `#${next}`) {
          link.removeAttribute("aria-current");
          continue;
        }
        link.setAttribute("aria-current", "location");
        /* Keep the marked row inside a rail that scrolls, without moving the page. */
        const rail = link.closest<HTMLElement>("[data-guide-rail]");
        if (!rail || rail.scrollHeight <= rail.clientHeight || link.offsetParent === null) continue;
        const box = rail.getBoundingClientRect();
        const row = link.getBoundingClientRect();
        if (row.bottom > box.bottom) rail.scrollTop += row.bottom - box.bottom;
        else if (row.top < box.top) rail.scrollTop -= box.top - row.top;
      }
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [ids]);
  return null;
}
