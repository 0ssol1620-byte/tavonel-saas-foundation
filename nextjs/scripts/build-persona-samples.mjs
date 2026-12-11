/**
 * Build the three persona sample documents (D5 of the 2026-12-11 overhaul) and everything a page needs to show one.
 *
 *   node scripts/build-persona-samples.mjs
 *
 * What it makes, deterministically (no timestamps, no run ids, same bytes every run):
 *
 *   1. Three small PDFs with a real text layer -- a quarterly filing excerpt, a commercial lease abstract and a
 *      page of personal notes. Every person, company, address and figure is invented, and every page says so in
 *      its own header and footer, so a crop of the page still carries the label.
 *   2. The compiler input for each: the regions come out of `extractRegionsWithPageCount`, the same extractor
 *      `scripts/build-explore-sample.mjs` runs over the Apple filings, so geometry is read back out of the bytes
 *      and never typed in. This script never writes a bounding box by hand.
 *   3. WebP rasters of every page and of each highlighted region, content-addressed, written to
 *      `public/evidence/` and held to the 60 KB / AVIF-or-WebP rule of `lib/v34/visual-assets.ts`.
 *   4. The generated block of `lib/v34/persona-samples.ts`, between its two markers. The compile digests next to
 *      it are NOT written here: `compileCollectionCandidate` is TypeScript, so `lib/v34/persona-samples.test.ts`
 *      compiles the inputs, fails on a mismatch and prints what to paste. Same terms as `lib/explore-sample.ts`.
 *
 * Why not pull in a PDF library: the app takes no new dependency for this, and a text-only page needs a catalog,
 * a page tree, two standard fonts and one content stream per page. The writer below is that and nothing else.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/*
  A copy of extractRegionsWithPageCount from scripts/build-explore-sample.mjs (the /explore Apple sample's extractor),
  identical except that it takes pdfjs getDocument options. The Apple filings embed their fonts; these PDFs name
  Helvetica without embedding it, so pdfjs needs standardFontDataUrl or it measures every right edge with a fallback
  face. It is a copy, not an import, because the CI affected-integration map does not list build-explore-sample.mjs and
  a change to that file fails closed there. The bbox1000 values are still read from the PDF text layer, never typed.
*/
function ensurePromiseWithResolvers() {
  if (typeof Promise.withResolvers === "function") return;
  Promise.withResolvers = function withResolvers() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}

/**
 * Read real text-layer geometry from selected pages of the official filing.
 * `selectedPages` is 1-based and only reduces demo scope; the returned page numbers remain the
 * original filing's page numbers and `pageCount` is always the full PDF page count.
 * @param {Buffer | Uint8Array} bytes
 * @param {string} documentId
 * @param {number[] | null} [selectedPages=null]
 */
async function extractRegionsWithPageCount(bytes, documentId, selectedPages = null, documentOptions = {}) {
  ensurePromiseWithResolvers();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, ...documentOptions });
  const pdf = await task.promise;
  const pageNumbers = selectedPages ?? Array.from({ length: pdf.numPages }, (_, index) => index + 1);
  const regions = [];
  let order = 0;

  for (const pageNumber of pageNumbers) {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
      throw new Error(`explore_sample_page_out_of_range:${pageNumber}/${pdf.numPages}`);
    }
    const page = await pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const raw = content.items
      .filter((item) => typeof item.str === "string" && item.str.trim().length > 0)
      .map((item) => ({
        text: item.str.replace(/\s+/g, " ").trim(),
        left: item.transform[4],
        right: item.transform[4] + Math.max(item.width ?? 0, 1),
        baseline: item.transform[5],
        height: Math.max(item.height ?? 0, 1),
      }));

    // Merge runs that sit on the same baseline into a readable line first. SEC tables often emit
    // one run per cell; paragraphs often emit one run per line.
    const sorted = raw.sort((a, b) => b.baseline - a.baseline || a.left - b.left);
    const lines = [];
    for (const item of sorted) {
      const line = lines.find((candidate) => Math.abs(candidate.baseline - item.baseline) <= 2.5);
      if (line) line.items.push(item);
      else lines.push({ baseline: item.baseline, items: [item] });
    }
    const normalizedLines = lines
      .map((line) => {
        const items = line.items.sort((a, b) => a.left - b.left);
        return {
          text: items.map((item) => item.text).join(" ").replace(/\s+/g, " ").trim(),
          left: Math.min(...items.map((item) => item.left)),
          right: Math.max(...items.map((item) => item.right)),
          baseline: line.baseline,
          height: Math.max(...items.map((item) => item.height)),
        };
      })
      .filter((line) => line.text.length > 0)
      .sort((a, b) => b.baseline - a.baseline);

    // Paragraph groups are separated by a noticeably larger vertical gap. Keep tables readable
    // by allowing dense rows to remain one evidence region; the exact bbox still comes from PDF.
    let group = [];
    const flush = () => {
      if (group.length === 0) return;
      const text = group.map((line) => line.text).join(" ").replace(/\s+/g, " ").trim();
      if (text.length === 0) { group = []; return; }
      const left = Math.min(...group.map((line) => line.left));
      const right = Math.max(...group.map((line) => line.right));
      const top = Math.max(...group.map((line) => line.baseline + line.height));
      const bottom = Math.min(...group.map((line) => line.baseline));
      const scale = (value, extent) => Math.max(0, Math.min(1000, Math.round((value / extent) * 1000)));
      regions.push({
        regionId: `${documentId}-p${pageNumber}-r${order}`,
        pageIndex0: pageNumber - 1,
        pageNumber1: pageNumber,
        order,
        blockType: "paragraph",
        text,
        bbox1000: [
          scale(left, viewport.width),
          scale(viewport.height - top, viewport.height),
          scale(right, viewport.width),
          scale(viewport.height - bottom, viewport.height),
        ],
        confidence: 1,
        authority: null,
      });
      order += 1;
      group = [];
    };

    for (const line of normalizedLines) {
      const previous = group[group.length - 1];
      if (previous && previous.baseline - line.baseline > Math.max(previous.height, line.height) * 2.2 + 3) flush();
      group.push(line);
    }
    flush();
    page.cleanup();
  }

  await task.destroy();
  return { regions, pageCount: pdf.numPages };
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const evidenceDir = join(root, "public", "evidence");
const moduleFile = join(root, "lib", "v34", "persona-samples.ts");
const MARKER_OPEN = "// <generated by scripts/build-persona-samples.mjs>";
const MARKER_CLOSE = "// </generated>";

/** US Letter, the proportion of every page the site already shows (1400 x 1812 for the Apple pages). */
const PAGE = { width: 612, height: 792 };
const RASTER_WIDTH = 900;
const REGION_SCALE = 1.6;
const MAX_BYTES = 60 * 1024;

/** The label every page carries, top and bottom, in the page itself. */
const LABEL = "SYNTHETIC SAMPLE - invented company, people and figures. Not a real document.";

/*
  Layout: a block is a run of lines 14 pt apart, blocks are 34 pt apart. The extractor starts a new region when the
  baseline gap exceeds 2.2 x the line height + 3 (about 25 pt at 10 pt type), so each block below is exactly one
  region and a reader can point at it. A row of a table is one line: its cells are separate text runs on the same
  baseline, which the extractor joins, and no cell is ever addressed on its own (capability manifest:
  `no_table_or_formula_extraction`).
*/
const LINE = 14;
const BLOCK_GAP = 34;

/**
 * @typedef {{ x: number, text: string, bold?: boolean }} Cell
 * @typedef {{ id: string, lines: Cell[][], size?: number }} Block
 * @typedef {{ blocks: Block[] }} PageSpec
 */

/** One line of text as a single run, or several cells on one baseline. */
const L = (text, x = 56, bold = false) => [{ x, text, bold }];
/** A statement row: a label and up to three right-hand columns. */
const ROW = (label, a, b, bold = false) => [
  { x: 56, text: label, bold },
  ...(a === undefined ? [] : [{ x: 392, text: a, bold }]),
  ...(b === undefined ? [] : [{ x: 488, text: b, bold }]),
];

const HEADER = (kind) => ({ id: "header", lines: [L(LABEL, 56, true), L(kind, 56)] });
const FOOTER = (n, of) => ({ id: "footer", lines: [L(`${LABEL} Page ${n} of ${of}.`, 56)], size: 8 });

/**
 * The three documents. `authority` is the compiler's class for the kind of document each one imitates (official filing,
 * contract, informal note); it says nothing about the sample being genuine, and every page says it is not, in the page
 * itself. `picks` are the regions a page will show as evidence: `match` is matched against the text
 * the extractor read, so a pick follows the content if the layout moves, and the build fails if it finds none.
 */
const DOCUMENTS = [
  {
    id: "northvale-q3-2026-10q-excerpt",
    persona: "finance",
    authority: "official",
    title: "Northvale Instruments, Inc. - Form 10-Q excerpt, quarter ended September 30, 2026",
    pages: [
      {
        blocks: [
          HEADER("Northvale Instruments, Inc. | Form 10-Q (excerpt) | Quarter ended September 30, 2026"),
          { id: "stmt-title", lines: [L("CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS (unaudited)", 56, true), L("(in millions of U.S. dollars)")] },
          { id: "stmt-head", lines: [ROW("", "Q3 2026", "Q3 2025", true)] },
          { id: "stmt-revenue", lines: [ROW("Revenue", "412.6", "371.9"), ROW("Cost of revenue", "238.8", "220.4"), ROW("Gross profit", "173.8", "151.5", true)] },
          { id: "stmt-opex", lines: [ROW("Research and development", "61.2", "55.3"), ROW("Selling, general and administrative", "58.9", "54.1"), ROW("Total operating expenses", "120.1", "109.4", true)] },
          { id: "stmt-income", lines: [ROW("Operating income", "53.7", "42.1", true), ROW("Interest expense, net", "2.3", "2.9"), ROW("Income before income taxes", "51.4", "39.2"), ROW("Provision for income taxes", "10.8", "8.2"), ROW("Net income", "40.6", "31.0", true)] },
          { id: "stmt-note", lines: [L("Amounts may not sum because of rounding. Per-share data is omitted from this excerpt.")] },
          FOOTER(1, 2),
        ],
      },
      {
        blocks: [
          HEADER("Northvale Instruments, Inc. | Form 10-Q (excerpt) | Management's discussion"),
          { id: "mdna-revenue", lines: [L("Revenue", 56, true), L("Revenue for the third quarter of 2026 was $412.6 million, an increase of $40.7 million, or 10.9%,"), L("compared with $371.9 million in the third quarter of 2025. The increase came from higher unit shipments"), L("of the NV-300 sensor line, partly offset by lower service revenue.")] },
          { id: "mdna-margin", lines: [L("Gross margin and operating income", 56, true), L("Gross profit was $173.8 million, or 42.1% of revenue, compared with 40.7% a year earlier. Operating income"), L("rose to $53.7 million from $42.1 million, as revenue growth outpaced the growth in operating expenses.")] },
          { id: "liquidity", lines: [L("Liquidity", 56, true), L("As of September 30, 2026 we held cash and cash equivalents of $96.4 million and had $150.0 million"), L("available under our revolving credit facility, which matures on March 31, 2029. We had no borrowings"), L("outstanding under the facility at quarter end.")] },
          { id: "risk", lines: [L("Risk factor update", 56, true), L("Two customers accounted for 38% of third-quarter revenue. The loss of either customer, or a material"), L("reduction in its orders, would reduce our revenue and operating income.")] },
          FOOTER(2, 2),
        ],
      },
    ],
    picks: [
      { key: "operating-income", match: /^Operating income 53\.7/, question: "What was Northvale's operating income in the third quarter of 2026?" },
      { key: "revenue-growth", match: /^Revenue Revenue for the third quarter of 2026 was \$412\.6 million/, question: "How much did revenue grow, and why?" },
      { key: "credit-facility", match: /^Liquidity As of September 30, 2026/, question: "How much credit was available, and when does the facility mature?" },
      { key: "customer-concentration", match: /^Risk factor update Two customers/, question: "How concentrated is Northvale's revenue?" },
    ],
  },
  {
    id: "harbor-lane-suite-4b-lease-abstract",
    persona: "property",
    authority: "contractual",
    title: "Harbor Lane Offices, Suite 4B - lease abstract",
    pages: [
      {
        blocks: [
          HEADER("Lease abstract | Harbor Lane Offices, Suite 4B | Brightwater Holdings LLC (landlord) / Cedar & Finch Studio LLC (tenant)"),
          { id: "premises", lines: [L("1. Premises", 56, true), L("Suite 4B, fourth floor, Harbor Lane Offices, 118 Quay Street. Rentable area 2,400 square feet."), L("Use: general office and design studio.")] },
          { id: "term", lines: [L("2. Term", 56, true), L("The term is five years, commencing January 1, 2026 and expiring December 31, 2030.")] },
          { id: "rent", lines: [L("3. Base rent", 56, true), L("Base rent is $8,400 per month in the first lease year. Base rent increases by 3% on each"), L("anniversary of the commencement date. Rent is due on the first day of each month.")] },
          { id: "deposit", lines: [L("4. Security deposit", 56, true), L("The tenant paid a security deposit of $16,800, equal to two months of first-year base rent."), L("The landlord returns the deposit within 45 days after the term ends, less any amounts owed.")] },
          FOOTER(1, 2),
        ],
      },
      {
        blocks: [
          HEADER("Lease abstract | Harbor Lane Offices, Suite 4B | Options and termination"),
          { id: "renewal", lines: [L("5. Renewal option", 56, true), L("The tenant may renew once, for three years, by giving written notice at least 180 days before the"), L("term expires. Rent for the renewal term is reset to 95% of the then-current market rent.")] },
          { id: "early-termination", lines: [L("6. Early termination", 56, true), L("After the 36th month the tenant may end the lease early on 120 days' written notice and payment"), L("of a termination fee equal to four months of then-current base rent.")] },
          { id: "assignment", lines: [L("7. Assignment and subletting", 56, true), L("The tenant may not assign the lease or sublet any part of the premises without the landlord's"), L("prior written consent, which the landlord will not unreasonably withhold.")] },
          { id: "maintenance", lines: [L("8. Operating costs", 56, true), L("The tenant pays its 4.2% share of building operating costs above a 2026 base year. The landlord"), L("repairs the roof, structure and common areas.")] },
          FOOTER(2, 2),
        ],
      },
    ],
    picks: [
      { key: "base-rent", match: /^3\. Base rent/, question: "What is the rent, and how does it change each year?" },
      { key: "early-termination", match: /^6\. Early termination/, question: "Can the tenant leave early, and what does it cost?" },
      { key: "renewal", match: /^5\. Renewal option/, question: "How does the tenant renew, and by when must it say so?" },
      { key: "deposit", match: /^4\. Security deposit/, question: "How large is the security deposit?" },
    ],
  },
  {
    id: "moreno-household-notes-2026-q4",
    persona: "personal",
    authority: "informal",
    title: "A. Moreno - household notes, autumn 2026",
    pages: [
      {
        blocks: [
          HEADER("Personal notes | A. Moreno (invented) | October - December 2026"),
          { id: "kitchen-quote", lines: [L("Kitchen renovation", 56, true), L("Quote from Ridgeline Builders (invented): $18,400 for cabinets, counters and install."), L("Deposit is 30%, $5,520, due December 18. Work starts January 12 and takes about three weeks.")] },
          { id: "kitchen-warranty", lines: [L("Kitchen warranty", 56, true), L("Two years on workmanship, ten years on the cabinet hinges. Keep the signed quote and the final"), L("invoice together in the house folder.")] },
          { id: "water-heater", lines: [L("Water heater", 56, true), L("Installed March 2021, six-year tank warranty. Replace before the warranty ends in March 2027.")] },
          FOOTER(1, 2),
        ],
      },
      {
        blocks: [
          HEADER("Personal notes | A. Moreno (invented) | Dates and renewals"),
          { id: "passport", lines: [L("Passport", 56, true), L("Expires March 9, 2027, which is before the Lisbon trip starts on May 14, 2027. Renew it first:"), L("the office quotes six weeks, so book the appointment this week.")] },
          { id: "insurance", lines: [L("Home insurance", 56, true), L("Renews February 1, 2027. Current premium is $1,284 a year. Ask for a quote from a second insurer"), L("before January 15.")] },
          { id: "lisbon", lines: [L("Lisbon trip", 56, true), L("May 14 to May 21, 2027. Flights are booked. The apartment deposit of $300 is due April 1.")] },
          FOOTER(2, 2),
        ],
      },
    ],
    picks: [
      { key: "deposit-due", match: /^Kitchen renovation Quote/, question: "What is the kitchen deposit, and when is it due?" },
      { key: "passport", match: /^Passport Expires/, question: "When does the passport expire, and why does that matter?" },
      { key: "insurance", match: /^Home insurance Renews/, question: "When does the home insurance renew, and what does it cost?" },
      { key: "water-heater", match: /^Water heater Installed/, question: "When does the water heater warranty end?" },
    ],
  },
];

const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/* ------------------------------------------------------------------ PDF writer */

const esc = (text) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

function assertAscii(text, where) {
  if (/[^\x20-\x7e]/.test(text)) throw new Error(`persona_sample_non_ascii:${where}:${text}`);
}

function pageStream(page, docId, pageNumber) {
  const out = [];
  let top = 56;
  for (const block of page.blocks) {
    const size = block.size ?? 10;
    let first = true;
    for (const line of block.lines) {
      if (!first) top += LINE;
      first = false;
      for (const cell of line) {
        assertAscii(cell.text, `${docId}:p${pageNumber}:${block.id}`);
        if (cell.text === "") continue;
        out.push(`BT /${cell.bold ? "F2" : "F1"} ${size} Tf 1 0 0 1 ${cell.x} ${PAGE.height - top} Tm (${esc(cell.text)}) Tj ET`);
      }
    }
    top += BLOCK_GAP;
  }
  if (top > PAGE.height - 40) throw new Error(`persona_sample_page_overflow:${docId}:p${pageNumber}`);
  return out.join("\n");
}

function buildPdf(doc) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalog = add("");
  const pages = add("");
  const regular = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids = [];
  doc.pages.forEach((page, index) => {
    const stream = pageStream(page, doc.id, index + 1);
    const contents = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 ${regular} 0 R /F2 ${bold} 0 R >> >> /Contents ${contents} 0 R >>`));
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objects[pages - 1] = `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/* ------------------------------------------------------------------ rasters */

const require = createRequire(join(root, "package.json"));
const pdfjsEntry = require.resolve("pdfjs-dist/package.json");
const fromPdfjs = createRequire(pdfjsEntry);
const { createCanvas } = await import(pathToFileURL(fromPdfjs.resolve("@napi-rs/canvas")).href);
const pdfjs = await import(pathToFileURL(join(dirname(pdfjsEntry), "legacy", "build", "pdf.mjs")).href);
/* The PDFs name Helvetica without embedding it, so pdfjs needs its standard-font data to measure and to paint it. */
const FONT_OPTIONS = { standardFontDataUrl: `${join(dirname(pdfjsEntry), "standard_fonts")}/` };

function paint(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, context, viewport };
}

/** The highest quality that fits the byte budget; a raster that cannot fit at q40 is a build failure, not a bigger budget. */
function encode(canvas, label) {
  for (const quality of [82, 74, 66, 58, 50, 42]) {
    const bytes = canvas.toBuffer("image/webp", quality);
    if (bytes.length <= MAX_BYTES) return bytes;
  }
  throw new Error(`persona_sample_raster_over_budget:${label}`);
}

const short = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);
const pad = (n) => String(n).padStart(3, "0");

async function main() {
  rmSync(evidenceDir, { recursive: true, force: true });
  mkdirSync(evidenceDir, { recursive: true });
  const samples = [];

  for (const doc of DOCUMENTS) {
    const pdf = buildPdf(doc);
    const documentSha = sha256(pdf);
    const { regions: extracted, pageCount } = await extractRegionsWithPageCount(pdf, doc.id, null, FONT_OPTIONS);
    if (pageCount !== doc.pages.length) throw new Error(`persona_sample_page_count:${doc.id}:${pageCount}`);
    const regions = extracted.map((region) => ({ ...region, authority: doc.authority }));
    const input = {
      documentId: doc.id,
      versionKey: documentSha.slice("sha256:".length),
      sanitizedKey: `public/evidence/${doc.id}.pdf`,
      ocrJsonKey: `public/evidence/${doc.id}/${documentSha.slice("sha256:".length)}/text-layer.json`,
      pageCount,
      text: regions.map((region) => region.text).join("\n").trim(),
      inputSha256: documentSha,
      sourceImmutableKey: `public/evidence/${doc.id}.pdf`,
      regions,
    };

    const task = pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: false, isEvalSupported: false, ...FONT_OPTIONS });
    const pdfDocument = await task.promise;
    const pageEntries = [];
    for (let number = 1; number <= pageCount; number += 1) {
      const page = await pdfDocument.getPage(number);
      const natural = page.getViewport({ scale: 1 });
      const full = paint(page, RASTER_WIDTH / natural.width);
      await page.render({ canvasContext: full.context, viewport: full.viewport, canvas: full.canvas }).promise;
      const bytes = encode(full.canvas, `${doc.id}-p${number}`);
      const file = `${doc.id}-p${pad(number)}-${short(bytes)}.webp`;
      writeFileSync(join(evidenceDir, file), bytes);
      pageEntries.push({ page: number, file: `/evidence/${file}`, width: full.canvas.width, height: full.canvas.height, bytes: bytes.length, sha256: sha256(bytes) });

      const picked = doc.picks.filter((pick) => regions.some((region) => region.pageNumber1 === number && pick.match.test(region.text)));
      if (picked.length === 0) { page.cleanup(); continue; }
      const zoom = paint(page, (RASTER_WIDTH / natural.width) * REGION_SCALE);
      await page.render({ canvasContext: zoom.context, viewport: zoom.viewport, canvas: zoom.canvas }).promise;
      for (const pick of picked) {
        const region = regions.find((candidate) => candidate.pageNumber1 === number && pick.match.test(candidate.text));
        const [left, top, right, bottom] = region.bbox1000;
        /* A little air so a descender is not cut: 6 per mille of the page each side, clamped. The box the reader is
           told about stays the compiler's own `bbox1000`; only the picture is padded. */
        const pad6 = (value, extent) => Math.max(0, Math.min(extent, value));
        const x = Math.round(pad6(((left - 6) / 1000) * zoom.canvas.width, zoom.canvas.width));
        const y = Math.round(pad6(((top - 6) / 1000) * zoom.canvas.height, zoom.canvas.height));
        const x2 = Math.round(pad6(((right + 6) / 1000) * zoom.canvas.width, zoom.canvas.width));
        const y2 = Math.round(pad6(((bottom + 6) / 1000) * zoom.canvas.height, zoom.canvas.height));
        const width = Math.max(1, x2 - x);
        const height = Math.max(1, y2 - y);
        const crop = createCanvas(width, height);
        const context = crop.getContext("2d");
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(zoom.canvas, x, y, width, height, 0, 0, width, height);
        const cropBytes = encode(crop, `${doc.id}-p${number}-${pick.key}`);
        const cropFile = `${doc.id}-p${pad(number)}-${pick.key}-${short(cropBytes)}.webp`;
        writeFileSync(join(evidenceDir, cropFile), cropBytes);
        pick.found = {
          regionId: region.regionId,
          page: number,
          bbox1000: region.bbox1000,
          excerpt: region.text,
          crop: { file: `/evidence/${cropFile}`, width, height, bytes: cropBytes.length, sha256: sha256(cropBytes) },
        };
      }
      page.cleanup();
    }
    await task.destroy();

    for (const pick of doc.picks) if (!pick.found) throw new Error(`persona_sample_pick_not_found:${doc.id}:${pick.key}`);
    samples.push({
      persona: doc.persona,
      document: {
        documentId: doc.id,
        title: doc.title,
        sha256: documentSha,
        bytes: pdf.length,
        pageCount,
        regionCount: regions.length,
        pages: pageEntries,
      },
      highlights: doc.picks.map((pick) => ({ key: pick.key, question: pick.question, ...pick.found })),
      input,
    });
    /* The PDF itself is not committed: the generator is, and it rebuilds the same bytes. Its sha256 is. */
  }

  const body = [
    MARKER_OPEN,
    `export const PERSONA_SAMPLE_BUILD = ${JSON.stringify({ generator: "scripts/build-persona-samples.mjs", pageWidth: RASTER_WIDTH, regionScale: REGION_SCALE, maxBytes: MAX_BYTES, label: LABEL }, null, 2)} as const;`,
    "",
    `export const PERSONA_SAMPLE_DATA = ${JSON.stringify(samples, null, 2)} as const;`,
    MARKER_CLOSE,
  ].join("\n");
  const existing = readFileSync(moduleFile, "utf8");
  const open = existing.indexOf(MARKER_OPEN);
  const close = existing.indexOf(MARKER_CLOSE);
  if (open < 0 || close < 0) throw new Error("persona_samples_module_markers_missing");
  writeFileSync(moduleFile, `${existing.slice(0, open)}${body}${existing.slice(close + MARKER_CLOSE.length)}`);

  const files = readdirSync(evidenceDir);
  console.log(`persona samples: ${samples.length} documents, ${files.length} rasters in public/evidence`);
  for (const sample of samples) {
    console.log(`  ${sample.persona}  ${sample.document.documentId}  ${sample.document.pageCount} pages  ${sample.document.regionCount} regions  ${sample.highlights.length} highlights`);
  }
}

await main();
