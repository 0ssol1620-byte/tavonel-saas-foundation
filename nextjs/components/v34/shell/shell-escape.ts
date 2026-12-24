/**
 * An Escape a shell surface consumes is the shell's alone (WO-CI-14). `consume` runs for every
 * Escape and returns true when it closed something; that press is then stopped, so no key listener
 * of the page acts on it too (the /explore workbench closed its evidence view on the same press).
 *
 * The listener sits on `window` in the capture phase, the first place a key event reaches, and is
 * added once when the shell mounts, not when a surface opens: the header mounts before `main`, so
 * it precedes every listener a page body adds, on window or document, capture or bubble. Stopping
 * propagation does not cancel the press, so a modal <dialog> still closes itself on it.
 * ponytail: a window capture listener added before the header mounted (a script outside React) would
 * still run first; the drawer pass arms its probe after mount and before opening, which is the order a page has.
 */
export function listenShellEscape(consume: () => boolean): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && consume()) event.stopImmediatePropagation();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
