"use client";

import { useRef, useState } from "react";
import { failureMessage, inspectPdf, isFlagged, type RotationReport } from "@/lib/pdf-rotation";
import s from "./pdf-rotation-checker.module.css";

const MAX_BYTES = 200 * 1024 * 1024;
/** The table stays usable on a very long file. The JSON report always holds every page. */
const MAX_ROWS = 500;

type State =
  | { readonly status: "idle" }
  | { readonly status: "reading"; readonly done: number; readonly total: number }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "done"; readonly report: RotationReport };

async function loadPdfjs() {
  const pdfjs = await import("pdfjs-dist");
  // The worker is served by this site: nothing is fetched from a third party.
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  return pdfjs;
}

function download(report: RotationReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "pdf-rotation-report.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export default function PdfRotationChecker() {
  const [state, setState] = useState<State>({ status: "idle" });
  const [dragging, setDragging] = useState(false);
  // A second file chosen while the first is still being read must win.
  const run = useRef(0);

  async function check(file: File | undefined) {
    if (!file) return;
    const current = ++run.current;
    const show = (next: State) => {
      if (run.current === current) setState(next);
    };
    if (file.size > MAX_BYTES) {
      show({ status: "failed", message: "This file is over 200 MB, which is too large to check in a browser tab." });
      return;
    }
    show({ status: "reading", done: 0, total: 0 });
    try {
      const pdfjs = await loadPdfjs();
      const data = new Uint8Array(await file.arrayBuffer());
      const report = await inspectPdf(pdfjs, data, (done, total) => {
        if (done % 25 === 0) show({ status: "reading", done, total });
      });
      show({ status: "done", report });
    } catch (error) {
      show({ status: "failed", message: failureMessage(error) });
    }
  }

  const report = state.status === "done" ? state.report : null;
  const flagged = report ? report.pages.filter(isFlagged) : [];

  return (
    // Masked for session replay: nothing read from the visitor's file is recorded.
    <div className={s.tool} data-clarity-mask="true">
      <label
        className={dragging ? `${s.drop} ${s.over}` : s.drop}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void check(event.dataTransfer.files[0]);
        }}
      >
        <span className={s.dropTitle}>Choose a PDF or drop it here</span>
        <input
          className={s.input}
          type="file"
          accept="application/pdf,.pdf"
          onChange={(event) => {
            void check(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </label>

      <p className={s.status} role="status">
        {state.status === "reading" ? (state.total ? `Reading page ${state.done} of ${state.total}…` : "Reading the file…") : null}
        {state.status === "failed" ? <span className={s.error}>{state.message}</span> : null}
        {report ? `Checked ${report.totalPages} ${report.totalPages === 1 ? "page" : "pages"}. ${report.flaggedPages} ${report.flaggedPages === 1 ? "is" : "are"} rotated or landscape.` : null}
      </p>

      {report ? (
        <>
          <dl className={s.summary}>
            <div className={s.stat}><dt>Total pages</dt><dd>{report.totalPages}</dd></div>
            <div className={s.stat}><dt>Rotated (non-0°)</dt><dd data-flag={report.rotatedPages > 0}>{report.rotatedPages}</dd></div>
            <div className={s.stat}><dt>Landscape</dt><dd data-flag={report.landscapePages > 0}>{report.landscapePages}</dd></div>
          </dl>

          {flagged.length ? (
            <div className={s.scroll} role="region" aria-label="Rotated and landscape pages" tabIndex={0}>
              <table className={s.table}>
                <thead>
                  <tr>
                    <th scope="col">Page</th>
                    <th scope="col">/Rotate</th>
                    <th scope="col">Shown as</th>
                    <th scope="col">Size shown (pt)</th>
                  </tr>
                </thead>
                <tbody>
                  {flagged.slice(0, MAX_ROWS).map((page) => (
                    <tr key={page.page}>
                      <th scope="row">{page.page}</th>
                      <td data-flag={page.rotated}>{page.rotate}°</td>
                      <td data-flag={page.orientation === "landscape"}>{page.orientation}</td>
                      <td>{page.displayWidthPt} × {page.displayHeightPt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={s.note}>No page declares a rotation or a landscape box. A sideways scan on an upright page would not show up here.</p>
          )}
          {flagged.length > MAX_ROWS ? <p className={s.note}>Showing the first {MAX_ROWS} flagged pages. The JSON report has all of them.</p> : null}

          <button type="button" className={s.button} onClick={() => download(report)}>Download JSON report</button>
        </>
      ) : null}
    </div>
  );
}
