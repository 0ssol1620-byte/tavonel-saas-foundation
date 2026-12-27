import V34Page from "@/components/v34/shell/v34-page";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import { ArticleLayout, type ArticleBlock, type ArticleSource } from "@/components/v34/ui/article-layout";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { v34Route } from "@/lib/v34/routes";
import { articleDates } from "../journal/article-dates";
import { EvidencePair, NextLinks, StatusBlock } from "./evidence-pair";
import { CHECKED_ON, DOCUMENT, NTRS_RECORD_URL, PARTS_CROP, PARTS_PAGE, PDF_URL, SCHEMATIC_CROP, SCHEMATIC_PAGE } from "./nasa-r30-sources";

/*
  A worked example read by hand on a public document. Nothing here is a score, a product run or a
  comparison of readers, and the page says so wherever a reader could take it for one.
*/

const ROUTE = "journal-resistor";
const gap = PARTS_PAGE - SCHEMATIC_PAGE;

export const BADGE = "Worked example, not a benchmark";
export const RECEIPT = `NASA SP-5079 · ${DOCUMENT.pages} pages · p.${SCHEMATIC_PAGE} Fig. 26 and p.${PARTS_PAGE} parts list · read by hand · ${CHECKED_ON}`;
export const ANSWER = `Figure 26 on page ${SCHEMATIC_PAGE} prints R30 = 51K, next to R29 = 100K. The VHF receiver parts list on page ${PARTS_PAGE} gives R30 as 51K, 1/4w 5%.`;

export const STATUS_LINES: readonly (readonly [string, string])[] = [
  ["Run", `A hand reading of pages ${SCHEMATIC_PAGE} and ${PARTS_PAGE}, checked on 300-dpi renders of the public PDF.`],
  ["Not run", "No benchmark, no product score, no comparison of readers and no held-out set."],
  ["Document", `NASA SP-5079 (1968), NTRS 19680010155, public PDF, ${DOCUMENT.pages} pages, ${DOCUMENT.bytes.toLocaleString("en-US")} bytes, sha256 ${DOCUMENT.sha256}`],
  ["Status", `Verified by hand, ${CHECKED_ON}.`],
];

export const NOT_SHOWN: readonly string[] = [
  "That Tavonel, hosted or local, answers this question. We did not ask it.",
  "That any reader links the two pages. An earlier research run of our reader on one-page extracts of these two pages returned text lines with boxes. It did not read the drawing's connections or the table's cells, and it was not the production service.",
  "Any accuracy figure. This is one resistor in one document, chosen by us because the two values sit close together.",
  "That another parser or model gets it wrong. We ran none of them on this question.",
  "Why the drawing prints the label R29 twice: once above R30 and once, turned sideways, beside R26. We have not resolved it. The parts list counts R29 once, among the 100K resistors.",
];

const RELATED = [
  { href: "/explore", label: "Open the public sample in Explore" },
  { href: v34Route("journal-ocr-skip").path, label: "When a PDF page can skip OCR" },
  { href: "/benchmarks/cases", label: "Read the benchmark case files" },
  { href: v34Route("journal").path, label: "All field guides" },
] as const;

export const BLOCKS: readonly ArticleBlock[] = [
  { kind: "p", text: ANSWER },
  { kind: "h2", text: "Key takeaways" },
  { kind: "list", items: [
    "The schematic ties a value to a part label, R30. The parts list ties the same label to a fuller description: fixed composition, 51K, 1/4w 5%.",
    `The two pages are ${gap} pages apart. The label R30 is what joins them.`,
    "The neighbour trap: R29, marked 100K, is drawn just above R30. An answer taken from the wrong label reads 100K, which also looks reasonable.",
  ] },
  { kind: "h2", text: "The evidence, line by line" },
  { kind: "figure", node: (
    <ScrollTable label="Where each value is printed" columns={["Where", "What it says", "Why it matters"]} rows={[
      [`Page ${SCHEMATIC_PAGE}, Fig. 26`, "R30 · 51K", "The value on the drawing."],
      [`Page ${SCHEMATIC_PAGE}, Fig. 26`, "R29 · 100K", "The neighbour, a different resistor."],
      [`Page ${PARTS_PAGE}, parts list`, "Resistor, fixed comp., 51K, 1/4w 5% · R30", "The same value, with type, power and tolerance."],
      [`Page ${PARTS_PAGE}, parts list`, "Resistor, fixed comp., 100K, 1/4w 5% · R27, R29", "The row the neighbour belongs to."],
    ]} />
  ) },
  { kind: "p", text: "In plain units, the R30 row means 51 kilohms, a quarter watt and a tolerance of five percent. The list groups three 51K resistors under one quantity, with R18 and R19 on one line and R30 on the next." },
  { kind: "h2", text: `Why ${gap} pages apart matters` },
  { kind: "p", text: "A tool that reads one page at a time sees a drawing with short labels on one page and a table of descriptions on another. Neither page alone says both what R30 is for in the circuit and what part it is. The drawing shows where it sits, and the list says what to buy. To answer from both, something has to carry the label R30 across the document and not settle for the nearest number." },
  { kind: "h2", text: "What we did run, and what we did not" },
  { kind: "figure", node: <StatusBlock lines={STATUS_LINES} /> },
  { kind: "h2", text: "What we have not shown" },
  { kind: "list", items: NOT_SHOWN },
  { kind: "h2", text: "Check it yourself" },
  { kind: "list", items: [
    "Open the public PDF from the NASA Technical Reports Server, linked under Sources.",
    `Go to PDF page ${SCHEMATIC_PAGE} and find R30 on the right side of Figure 26. Read R29 just above it.`,
    `Go to PDF page ${PARTS_PAGE} and find R30 in the Symbol column. Read the description on the same line.`,
  ] },
  { kind: "h2", text: "Common questions" },
  { kind: "h3", text: `What does NASA SP-5079 show on page ${SCHEMATIC_PAGE}?` },
  { kind: "p", text: "Figure 26, a VHF receiver schematic. It labels R30 as 51K and, next to it, R29 as 100K." },
  { kind: "h3", text: "Where is the R30 value in the parts list?" },
  { kind: "p", text: `On PDF page ${PARTS_PAGE}, the continued VHF Receiver Parts List, in the line whose symbol is R30.` },
  { kind: "h3", text: "Is this a benchmark result?" },
  { kind: "p", text: "No. It is one worked example on a public document, read by hand." },
  { kind: "figure", node: <NextLinks label="Read next" links={RELATED} /> },
];

export const SOURCES: readonly ArticleSource[] = [
  { label: "NASA SP-5079, the public PDF (NTRS)", href: PDF_URL, note: `The file read here, checked on ${CHECKED_ON}. A U.S. government work.` },
  { label: "NTRS record 19680010155", href: NTRS_RECORD_URL, note: "The catalog entry and its public-use statement. NASA does not endorse this page or TAVONEL." },
];

export function Body({ published, modified }: { published: string; modified: string }) {
  return (
    <>
      <ArticleLayout
        title={v34Route(ROUTE).heading}
        dek="One resistor value, read on the schematic and confirmed in the parts list."
        published={published}
        modified={modified}
        breadcrumb={[{ href: v34Route("home").path, label: "Home" }, { href: v34Route("journal").path, label: v34Route("journal").ogLabel }]}
        cover={<EvidencePair badge={BADGE} receipt={RECEIPT} crops={[SCHEMATIC_CROP, PARTS_CROP]} />}
        blocks={BLOCKS}
        sources={SOURCES}
        surface="deep"
      />
      <FinalCta tone="deep"
        title="Follow an answer back to the page."
        cta={{ href: "/explore", label: "Explore a compiled World" }}
        secondary={{ href: "/benchmarks/cases", label: "Benchmark case files →" }}
      />
    </>
  );
}

export default function Article() {
  return (
    <V34Page route={ROUTE}>
      <RouteJsonLd route={ROUTE} />
      <Body {...articleDates(ROUTE)} />
    </V34Page>
  );
}
