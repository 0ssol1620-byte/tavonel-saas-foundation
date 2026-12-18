"use client";

import { useRef, useState } from "react";
import { trackFunnel } from "@/lib/funnel-events";
import type { PageCountResult } from "@/lib/page-count";
import { SOURCE_FIT_CEILING_SENTENCE, sourceFitReading, type SourceFitFile } from "@/lib/source-fit";

/*
  "Check your own files" on /pricing.

  Masterplan §0-2 #2: the page sells a page allowance and states the per-file ceiling three
  screens below the plan cards, so the first time a buyer meets the per-source page ceiling is
  usually after paying. This panel lets them meet it before, on the file they actually intend to compile.

  What it is not: an upload. Nothing leaves the browser -- `measureSelection` reads a PDF's page
  tree with pdf.js from the local File, and the verdicts come from `sourceFitReading`, which is
  the same `buildIntakeInventory` the workspace preflight runs. There is no endpoint behind this
  panel, no session, and no identifier: the only thing that leaves is a funnel event naming which
  of the four ceilings a selection missed and how many files did, which is what makes the
  rejection rate countable at all. `FUNNEL_DETAIL_KEYS` has no key for a filename or a count of
  pages, so neither can be attached even by accident.

  The `accept` list is a hint from the server (`deriveUploadAccept`), so the picker opens on the
  formats the reading chain reads without shipping the capability manifest into this bundle. A
  file chosen anyway (drag, or "All files") is judged like any other and says why it is refused.
*/
export default function SourceFitCheck({ accept }: { accept: readonly string[] }) {
  const [files, setFiles] = useState<readonly SourceFitFile[]>([]);
  const [counting, setCounting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /* The selection this run measured, so a slower earlier selection cannot overwrite a newer one. */
  const runRef = useRef(0);

  const reading = sourceFitReading(files);

  const onChoose = async (chosen: FileList | null) => {
    const list = Array.from(chosen ?? []);
    if (list.length === 0) return;
    const run = runRef.current + 1;
    runRef.current = run;
    const staged: SourceFitFile[] = list.map((file) => ({
      id: `${file.name}:${file.size}`,
      name: file.name,
      mime: file.type || null,
      bytes: file.size,
      measured: undefined,
    }));
    setFiles(staged);
    setCounting(true);
    let measured: PageCountResult[];
    try {
      // Loaded on first use: the page reader (pdf.js, plus fflate for the OOXML counters) is the
      // workspace's module, and a price list that ships it in its first chunk makes every reader
      // pay for a panel most of them never open.
      const { measureSelection } = await import("@/lib/page-count");
      measured = await measureSelection(list.map((chosen) => ({
        mimeType: chosen.type,
        name: chosen.name,
        size: chosen.size,
        bytes: async () => new Uint8Array(await chosen.arrayBuffer()),
      })));
    } catch {
      // A reader that will not start is a fact about this browser, not about the files; the
      // verdicts below say "checked when read" for those files and nothing is claimed here.
      measured = staged.map((): PageCountResult => ({ pages: null, reason: "PAGE_READER_UNAVAILABLE" }));
    }
    if (runRef.current !== run) return;
    const settled = staged.map((file, index) => ({ ...file, measured: measured[index] }));
    setFiles(settled);
    setCounting(false);
    const result = sourceFitReading(settled);
    if (result.event) trackFunnel(result.event.name, result.event.detail);
  };

  const reset = () => {
    runRef.current += 1;
    setFiles([]);
    setCounting(false);
    if (inputRef.current) inputRef.current.value = "";
  };

  const summary = reading.stillCounting || counting
    ? "Reading the page counts of your own files in this browser. Nothing is uploaded."
    : files.length === 0
      ? SOURCE_FIT_CEILING_SENTENCE
      : reading.refused > 0
        ? `${reading.fits} of ${files.length} ${files.length === 1 ? "file fits" : "files fit"}; ${reading.refused} would be refused before processing. Nothing has been uploaded.`
        : `${files.length} ${files.length === 1 ? "file fits" : "files fit"} as they are. Nothing has been uploaded.`;

  return (
    <div className="source-fit" data-source-fit="local">
      <p>{summary}</p>
      <p className="fine">
        {SOURCE_FIT_CEILING_SENTENCE} A PDF is counted in this browser from its page tree; a
        format that states no page count is checked when it is read, and this panel says so
        rather than showing a figure it does not have.
      </p>
      <div className="source-fit-actions">
        <button type="button" className="btn ghost" onClick={() => inputRef.current?.click()}>
          {files.length === 0 ? "Check your own files" : "Check another selection"}
        </button>
        {files.length > 0 && (
          <button type="button" className="btn ghost" onClick={reset}>Clear</button>
        )}
        <input
          ref={inputRef}
          id="source-fit-files"
          className="source-fit-input"
          type="file"
          multiple
          accept={accept.join(",")}
          onChange={(event) => void onChoose(event.currentTarget.files)}
          aria-label="Files to check against the per-file ceiling"
        />
      </div>
      {files.length > 0 && (
        <ul className="auth-facts" aria-live="polite">
          {reading.inventory.rows.map((row) => (
            <li key={row.id}>
              {row.sentence} <small>{row.pagesNote}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
