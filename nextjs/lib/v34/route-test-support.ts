import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/*
  Shared by the V34 route tests. Node only: nothing the app builds imports this file.
*/

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'", nbsp: " " };

/** The page's HTML with the compile band cut out: the band is a table of the sample run's own figures, which the route copy scans must not read as page prose. */
export function withoutCompileBand(html: string): string {
  return html.replace(/<div[^>]*data-compile-band=""[\s\S]*?<\/figure><\/div>/, "");
}

/** The text of the one h1 in a server-rendered body: tags dropped, entities decoded, spaces collapsed. */
export function h1Text(html: string): string {
  const found = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)];
  if (found.length !== 1) throw new Error(`expected exactly one h1, found ${found.length}`);
  return found[0]![1]!
    .replace(/<[^>]*>/g, "")
    .replace(/&(#?\w+);/g, (entity, name: string) => ENTITIES[name] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
}

const NUMBER_WORDS = "zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve"
  + "|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty"
  + "|hundreds?|thousands?|millions?|dozens?|handful|couple|pair|score";

export const COUNTED_NOUNS = [
  "files?", "PDFs?", "pages?", "documents?", "records?", "sources?", "filings?", "reports?", "statements?", "rows?",
  "figures?", "periods?", "tools?", "clients?", "keys?", "answers?", "questions?", "days?", "steps?",
  // Batch 2 measurement: counts of the page's own lists and drawings that the nouns above missed.
  "things", "kinds", "items?", "dates?", "layers?", "frames?", "characters?", "branch(?:es)?", "events?", "fields?",
  "procedures?",
] as const;

/*
  A count typed into copy, where a figure needs a receipt or a computed value: a number word or
  digits, then up to four words (a hyphenated token such as 10-K is one word), then a counted noun.
  A possessive ends the phrase, so "one company's filings" counts the company. Digits or a word
  glued to a hyphen ("TRAPPIST-1", "non-zero") belong to an identifier and are not a count, and a
  word right after "<" is a JSX tag (`<Four items={…} />`, components/v34/routes/company).
  "one" before a singular noun is an article more often than a figure, so it is in the pattern only
  where a route asks for it ({ one: true }: /personal, /markets, /engineering and /teams, which were
  written to it). A route adds the nouns its own subject counts (`nouns`).
*/
type CountOptions = { one?: boolean; nouns?: readonly string[] };

export function typedCount({ one = false, nouns = [] }: CountOptions = {}): RegExp {
  const words = one ? `one|${NUMBER_WORDS}` : NUMBER_WORDS;
  return new RegExp(`(?:^|[^\\w<-])(?:(?:${words})(?:-[a-z]+)?|\\d+)\\s+(?:[\\w-]+\\s+){0,4}(?:${[...COUNTED_NOUNS, ...nouns].join("|")})\\b`, "i");
}

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const countsIn = (path: string, name: string, options: CountOptions) =>
  [...stripComments(readFileSync(path, "utf8")).matchAll(new RegExp(typedCount(options).source, "gi"))]
    .map((match) => `${name}: ${match[0].trim()}`);

/** Every typed count in a route folder's sources (`components/v34/routes/<folder>`), as "file: phrase". */
export function typedCounts(folder: string, options: CountOptions = {}): string[] {
  const dir = join(import.meta.dirname, "../../components/v34/routes", folder);
  return readdirSync(dir)
    .filter((name) => /\.tsx?$/.test(name))
    .flatMap((name) => countsIn(join(dir, name), name, options));
}

/** The same, for one shared source a route renders, named from the package root ("components/contact-form.tsx"). */
export function typedCountsInFile(file: string, options: CountOptions = {}): string[] {
  return countsIn(join(import.meta.dirname, "../..", file), file, options);
}

/*
  Words that are a plan label (lib/billing-catalog.ts) but are not used as one, each named with the file under
  components/v34 that writes it. Catalog v2 made Personal and Business plan labels. The /personal route carries its
  own name, the exemption the registry strings get in routes.test.ts, and the operator disclosure on /company labels
  the legal business rows. The plan-name guards remove exactly these strings before they look, so every other
  occurrence still fails, and an exemption whose text is gone fails too.
*/
const NOT_A_PLAN: ReadonlyArray<readonly [file: string, text: string]> = [
  ["routes/personal/personal.tsx", "export default function Personal("],
  ["routes/personal/personal.module.css", "Personal page only."],
  ["routes/company/company.tsx", '["Business", operator.businessName]'],
  ["routes/company/company.tsx", '["Business registration", operator.businessNumber]'],
  ["routes/company/company.tsx", '["Business address", operator.address]'],
];

/** A source's text with the named non-plan uses of a plan label removed; throws when a named use is gone. */
export function withoutNonPlanWords(file: string, text: string): string {
  const path = file.replaceAll("\\", "/");
  let out = text;
  for (const [suffix, words] of NOT_A_PLAN) {
    if (!path.endsWith(suffix)) continue;
    if (!out.includes(words)) throw new Error(`${suffix}: the plan-label exemption "${words}" is stale`);
    out = out.replaceAll(words, "");
  }
  return out;
}
