import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BILLING_OFFERS } from "./billing-catalog";
import { CLAIM_STATE } from "./claim-state";
import { readCapabilities } from "./capabilities";
import { CONTRACT_CLAUSES, CONTRACT_STATE, clause } from "./compiler-contract";
import { monthlyTotalUsd } from "../components/pricing-page-client";
import { DOCS_SECTIONS } from "./docs-content";
import { CAPABILITY_MANIFEST } from "../../shared/capabilityManifest";
import CHANNEL from "../public/developer/channel.json";

/**
 * Present-tense product claims, checked against the registries that already know the answer.
 *
 * `public-copy-purge.test.ts` bans a register -- the defensive sentence a page writes when it is
 * answering an accusation. This file bans the opposite failure, which audit M08 names: a sales
 * page asserting in the present tense something the code next door records as unbuilt. Three of
 * those were live at once.
 *
 *   M01  /product/document-understanding: "Tables keep their cell structure instead of collapsing
 *        into a paragraph", against a capability manifest whose every row preserves the page, the
 *        paragraph text and a bounding box and carries `no_table_or_formula_extraction`.
 *   M02  /product/compiled-world: "the same thing named in two documents is one thing in the
 *        world", against a Compiler Contract clause whose state is `direction` and whose body
 *        says the compiler is required to leave identity unresolved for a person.
 *   M03  the next card down: "what supports, supersedes, depends on or contradicts what", against
 *        a contract that names the emitted edges and a compiler that emits none of those four.
 *
 * The rule this file follows, and the reason it is not a fourth registry: every assertion reads
 * an existing module -- `shared/capabilityManifest.ts`, `lib/compiler-contract.ts`,
 * `lib/billing-catalog.ts`, `lib/capabilities.ts`, `lib/claim-state.ts` -- and fails when a page
 * disagrees with it. A claim becomes sayable by shipping the thing, which flips the registry,
 * which is what these tests read. M08's completion bar asks for exactly that CI check.
 */

const root = new URL("../", import.meta.url);
const read = (relative: string) => readFileSync(new URL(relative, root), "utf8");

/** Comments explain what was removed and must not themselves count as the thing removed. */
function strip(source: string) {
  return source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^[ \t]*\/\/.*$/gm, " ");
}

/*
  The surfaces a buyer reads, plus the two libraries whose strings render on them.

  `app/solutions/[slug]/page.tsx` is one file holding five pages; `lib/docs-content.ts` is the
  whole of /docs. Both are included as files rather than as routes for that reason.
*/
const BASE_CLAIM_SURFACES = [
  "app/page.tsx",
  /*
    Landing V2, 2026-09-19. `components/home-page-client.tsx` is deleted; the claims a buyer
    reads at `/` and `/ko` are in the copy deck, arranged by the composition. Both are listed,
    because `read` takes a literal path and never follows an import.
  */
  "components/landing-v2/landing-page.tsx",
  "lib/landing-v2-copy.ts",
  "components/pricing-page-client.tsx",
  "app/pricing/page.tsx",
  "app/product/page.tsx",
  // Added at integration (stage 2 C14): the page carrying the worst version of the abstention
  // claim was not on this list at all, so the guard could not have caught it. A category page
  // that says where its category stops is exactly the page a buyer reads for the limits.
  "app/knowledge-compiler/page.tsx",
  "app/product/compiled-world/page.tsx",
  "app/product/document-understanding/page.tsx",
  "app/solutions/[slug]/page.tsx",
  // 2026-11-09: the five proof framings moved here from the detail page; the same rules hold them.
  "lib/solution-proof-picks.ts",
  "app/explore/page.tsx",
  "components/explore/explore-stage.tsx",
  "lib/docs-content.ts",
  /*
    The cookbooks, 2026-09-11. Six drafts whose ready sections describe what the product does
    today -- what the reader preserves, which plan activates a World, what Ask does when nothing
    matched. That is the present tense this file exists to keep honest, and the route that
    arranges them holds no copy of its own.
  */
  "lib/cookbook-content.ts",
] as const;

/*
  V34 (D33 §4 #17). Every source file under components/v34 renders on a public page, and so does the
  walkthrough's copy deck. The rules are unchanged: the same phrases, read the same way. The registry
  (`lib/v34/routes.ts`) is not here, and that is deliberate: it is scanned by its own test for the
  rules that apply to descriptions, and the enterprise row has to name single sign-on as scoped.
*/
function v34Surfaces(directory = "components/v34"): string[] {
  return readdirSync(new URL(directory, root)).flatMap((name) => {
    const path = `${directory}/${name}`;
    if (statSync(fileURLToPath(new URL(path, root))).isDirectory()) return v34Surfaces(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const CLAIM_SURFACES: readonly string[] = [...BASE_CLAIM_SURFACES, ...v34Surfaces(), "lib/v34/walkthrough.ts"];

/*
  Phrases, not words, for the reason `public-copy-purge.test.ts` gives: banning "table" or
  "supersedes" produces a site that cannot describe its own roadmap. Each entry below is a
  sentence fragment that only occurs when a page is claiming the unbuilt thing in the present
  tense, and every one of them was on a public page in this branch's history.
*/
const OVERCLAIM_PHRASES = [
  // M01. The manifest preserves a paragraph and a box; no cell survives anything here.
  "cell structure",
  "keep their cell",
  "cells are preserved",
  // M02. Content-derived keys are real. Merging two strings for one thing is not.
  "is one thing in the world",
  "become one object",
  "merged into one object",
  "automatically merg",
  /*
    The same claim in the vocabulary the Core lane is building it in (core-identity CROSS-LANE
    to L1). Neither engine resolves an alias today: clause 02 is still `direction`, and the one
    surface that stages it says in its own first line that it is a staged example rather than a
    compiler run. `/docs` still needs to be able to *name* identity resolution to say it is what
    joining two corpora would require, so the banned forms are the ones that assert it happens.
  */
  /*
    Abstention is an ELIGIBILITY test, never a relevance or entailment one (evidence lane
    finding 1): grounded-ask abstains only when no chunk matched any token, and the compiled
    pipeline only when no source returned a candidate or the World Gate rejected every one.
    Measured on deliberately unanswerable questions, both paths answered every one of them with
    the nearest matching regions. So a page may say Ask declines when nothing matched; it may not
    say or imply it declines when the World cannot answer, which is a different and unbuilt
    capability. The banned forms are the assertive ones -- "abstains" and "abstention" stay
    usable, because the behaviour they name is real.
  */
  "abstains where the sources do not support",
  "abstains rather than composing",
  "support is insufficient",
  "declines when the world cannot answer",
  "cannot answer, it abstains",
  "resolves aliases",
  "alias matching",
  "aliases are matched",
  "entity resolution is",
  /*
    M03. Four predicates the compiler has never emitted, banned as the tuple a sales page writes
    when it is claiming them. The prose form is what is banned, not the predicate names: /docs
    has to be able to name `supports` and `depends_on` in order to say a query for them comes
    back empty, and it does that with the underscored identifiers this does not match.
  */
  "supports, supersedes, depends on",
  "supersedes, depends on or",
  "depends on or contradicts",
  // Sold capability with nothing behind it. `plan-entitlement.test.ts` guards the plan cards;
  // this guards the prose around them, where the same claim comes back as a sentence.
  "up to 5 seats",
  "per seat",
  "single sign-on",
  " sso",
  "scim",
  "role-based access",
  "when qualified",
] as const;

describe("product claims sync", () => {
  it("checks every surface it names, so a page cannot pass by not existing", () => {
    for (const surface of CLAIM_SURFACES) {
      expect(existsSync(new URL(surface, root)), `${surface} must exist to be checked`).toBe(true);
    }
  });

  it.each(CLAIM_SURFACES)("makes no unbuilt present-tense claim in %s", (surface) => {
    const source = strip(read(surface)).toLowerCase();
    const found = OVERCLAIM_PHRASES.filter((phrase) => source.includes(phrase));
    expect(found, `${surface} claims: ${found.join(", ")}`).toEqual([]);
  });

  /*
    The failure path of the test above, asserted rather than assumed.

    A phrase list is only a guard if a banned phrase actually trips it. This runs the same filter
    over the exact sentence M01 shipped, and requires a hit -- so a future refactor that breaks
    `strip` or the lowercasing fails here instead of passing everything silently.
  */
  it("trips on the sentence audit M01 found, so the guard is known to work", () => {
    const removed = "Tables keep their cell structure instead of collapsing into a paragraph.";
    const found = OVERCLAIM_PHRASES.filter((phrase) => removed.toLowerCase().includes(phrase));
    expect(found).toContain("cell structure");
  });

  it("trips on the sentence audit M03 found", () => {
    const removed = "Typed edges between objects: what supports, supersedes, depends on or contradicts what.";
    const found = OVERCLAIM_PHRASES.filter((phrase) => removed.toLowerCase().includes(phrase));
    expect(found.length, "M03's RELATIONS sentence must be caught").toBeGreaterThan(0);
  });

  /*
    Hard-coding beats drift only until someone edits one copy. These two pages must read the
    registry rather than restate it, so the check is on the import and not only on the wording.
  */
  it("derives the document-understanding read claim from the capability manifest", () => {
    const page = read("app/product/document-understanding/page.tsx");
    expect(page, "the READ card must import the manifest, not restate it")
      .toMatch(/from "\.\.\/\.\.\/\.\.\/\.\.\/shared\/capabilityManifest"/);
    expect(page).toContain("CAPABILITY_MANIFEST.entries");
    // The claim is only sayable while the manifest says it. Named here so a manifest change that
    // makes the copy false is a failing test rather than a silent public claim.
    const pdf = CAPABILITY_MANIFEST.entries.find((entry) => entry.mime === "application/pdf")!;
    expect(pdf.preserved).toEqual(["page", "paragraph_text", "bbox1000"]);
    expect(pdf.knownLimitations as readonly string[]).toContain("no_table_or_formula_extraction");
    expect(pdf.knownLimitations as readonly string[]).toContain("no_native_structure_reader_yet");
    /*
      Both derived sentences degrade loudly, not into malformed copy. A manifest that narrowed to
      one accepted Office/ODF format would make `slice(0, -1).join(", ")` print
      " and DOCX are converted ...", and an empty one " and undefined ...", on a public page.
      Asserted at source because the page throws at module scope: the same reason the M05 case
      reads the initialiser rather than rendering the component.
    */
    expect(page, "an empty Office list must throw rather than print ' and undefined'")
      .toContain("if (OFFICE.length === 0)");
    expect(page, "the conversion sentence must agree with the count the manifest gives it")
      .toContain("OFFICE.length > 1");
  });

  it("derives the compiled-world identity and relation claims from the compiler contract", () => {
    const page = read("app/product/compiled-world/page.tsx");
    expect(page, "the OBJECTS and RELATIONS cards must import their clause")
      .toContain('from "@/lib/compiler-contract"');
    expect(page).toContain('clause("stable-semantic-identity")');
    expect(page).toContain('clause("typed-dependencies")');
    /*
      BA-013 took the readiness ladder off the card -- the state word and "Not offered as a
      shipped capability in this deployment" printed under two of six product cards -- and left
      the pointer to the clause. So the tie to the registry is no longer a rendered label, and
      this pins the thing that replaced it, which fails harder: the page declares the two states
      its copy was written against and throws at module scope if either moves, so a clause that
      flips stops the build instead of relabelling a sentence that has become false. The
      assertion below on "are not merged automatically" is the other half of the same tie and is
      unchanged.
    */
    expect(page, "the page names the clause states its copy was written against")
      .toContain('IDENTITY.state !== "direction" || RELATIONS.state !== "demonstrated"');
    expect(page, "and a state change stops the build rather than relabelling stale copy")
      .toContain("re-derive the OBJECTS and RELATIONS cards");
    expect(clause("stable-semantic-identity").state).toBe("direction");
    expect(clause("typed-dependencies").state).toBe("demonstrated");
    expect(page, "the ladder vocabulary belongs to /product/continuous-knowledge, not to a card")
      .not.toContain("CONTRACT_STATE");
  });

  /*
    The copy and the clause state, tied together in both directions.

    While identity merge is `direction`, the card has to say it is not automatic. The day the
    clause flips to `demonstrated` this test fails, which is the point: the sentence is re-derived
    in the commit that ships the capability, not left standing as a truth that has changed.
  */
  it("keeps the identity card honest for whichever state the clause holds", () => {
    const card = strip(read("app/product/compiled-world/page.tsx")).toLowerCase();
    if (clause("stable-semantic-identity").state === "direction") {
      expect(card, "identity merge is a direction; the card must say it is not automatic")
        .toContain("are not merged automatically");
    } else {
      expect(card, "the clause ships; this card's sentence must be re-derived").toBe("re-derive me");
    }
  });

  it("names only relation predicates some engine emits", () => {
    const card = strip(read("app/product/compiled-world/page.tsx"));
    /*
      `lib/core-runtime-v2.ts` projects the claim-to-evidence edge, the claim-to-entity
      `mentions` relation and the `contradicts` candidate built from a validation_record since
      audit R3-K09, and the entity-to-entity `purchases_from` / `supplies` relations since
      ai-knowledge-compiler#193 (ADR-009). The TypeScript fallback engine
      emits a different set, whose two heuristics have a *document* as their subject -- which is
      why `mentions` and `mentions_entity` are not the same claim and are not written as one.
    */
    const live = read("lib/core-runtime-v2.ts");
    expect(live, "the live projection emits supported_by").toContain('type: "supported_by" as const');
    expect(live, "the live relation allowlist is the Core's own predicates, supply chain included")
      .toContain('const CORE_RELATION_PREDICATES = new Set(["mentions", "supplies", "purchases_from"])');
    expect(live, "a validation_record becomes a contradicts edge").toContain('type: "contradicts"');
    for (const predicate of ["supported_by", "mentions_entity", "discusses_topic"]) {
      expect(read("lib/collection-compiler.ts"), `the fallback engine emits ${predicate}`)
        .toContain(predicate);
    }
    for (const predicate of ["supported_by", "mentions", "contradicts"]) {
      expect(card, `the card names the emitted predicate ${predicate}`).toContain(predicate);
    }
    // A contradiction is a candidate a person resolves; the card may not say it is resolved.
    expect(card, "the contradiction limit travels with the predicate").toContain("candidate and sent to review");
  });

  /*
    Audit M05. The badge state, checked at the initialiser rather than in a browser.

    `/login` is a client component whose `commercialMode` was initialised to "pilot", so a live
    deployment served the words PRIVATE PILOT in its own first paint and removed them a moment
    later. The fix is the initial value, so that is what this reads.
  */
  it("never paints the pilot badge before /api/status has confirmed the mode", () => {
    const page = read("app/login/login-client.tsx");
    expect(page, "an unconfirmed commercial mode is null, not pilot")
      .toContain('useState<"pilot" | "live" | null>(null)');
    expect(strip(page), "the old initialiser must not come back")
      .not.toContain('useState<"pilot" | "live">("pilot")');
    expect(page, "the badge still renders only for a confirmed pilot")
      .toContain('commercialMode === "pilot" ?');
    expect(strip(page), "a malformed status body must not default the badge to pilot")
      .not.toMatch(/setCommercialMode\([^)]*\?\s*"live"\s*:\s*"pilot"\)/);
  });

  /*
    Audit M04. The two gates a buyer meets after paying, disclosed on the page where they pay,
    in the policy's own words rather than a paraphrase of them.
  */
  it("discloses the customer-data and promotion gates at the point of purchase", () => {
    const page = read("app/pricing/page.tsx");
    expect(page, "the gate text comes from the object /api/status serves")
      .toContain('from "@/lib/activation-policy"');
    expect(page).toContain("activationPolicy.customerData.reason");
    expect(page).toContain("activationPolicy.candidatePromotion.reason");
    expect(read("components/pricing-page-client.tsx"), "and the page renders it")
      .toContain("data-purchase-gate");
  });

  /*
    UX01. The customer-data gate, disclosed on the page where a developer meets it.

    /developers walks from "Compile and activate a World" to an authenticated read, and while the
    gate is closed a reader cannot take that first step on their own. So the note sits between the
    journey and the first example, in the policy's own words, beside the two actions a reader has
    today. It is read off the conditional rather than found anywhere in the file, so a note that
    outlived its gate fails.
  */
  it("discloses the closed customer-data gate on /developers before its authenticated examples", () => {
    // V34: the body is components/v34/routes/developers; the samples are stacked CodeBlocks, not tabs.
    const page = read("components/v34/routes/developers/developers.tsx");
    const words = read("components/v34/routes/developers/developers-content.ts");
    expect(page, "the gate text comes from the object /api/status serves")
      .toMatch(/import \{[^}]*\bactivationPolicy\b[^}]*\} from "@\/lib\/activation-policy"/);
    expect(page, "the public World action is the site's one constant for it")
      .toMatch(/import \{[^}]*\bEXPLORE_CTA\b[^}]*\} from "@\/lib\/site-navigation"/);

    const source = strip(page);
    expect(source).toContain("const gateClosed = !activationPolicy.customerData.enabled;");
    const gate = source.match(
      /\{gateClosed \? \(\s*(<p [^>]*>[\s\S]*?<\/p>)\s*\) : null\}/,
    );
    expect(gate, "the note renders only while the gate is closed").not.toBeNull();
    const [block, note] = gate!;
    expect(note, "the paragraph carries the marker the browser test finds it by")
      .toMatch(/^<p [^>]*data-capability-gate="customerData"/);
    expect(note, "the reason as the policy wrote it, not a paraphrase or a transform of it")
      .toContain("{activationPolicy.customerData.reason}");
    expect(note, "the public World, by its constant")
      .toMatch(/<Link [^>]*href=\{EXPLORE_CTA\.href as Route\}[^>]*>\{EXPLORE_CTA\.label\}<\/Link>/);
    expect(note, "and the conversation about the reader's own sources")
      .toMatch(/<Link [^>]*href=\{v34Route\("contact"\)\.path\}[^>]*>\{JOURNEY\.request\}<\/Link>/);
    expect(words).toContain('request: "Discuss your sources"');

    const at = source.indexOf(block);
    const journey = source.indexOf("{JOURNEY.items.map(");
    const examples = source.indexOf("{FIRST_CALL_SNIPPETS.map(");
    expect(journey, "the journey is still rendered from JOURNEY").toBeGreaterThan(-1);
    expect(examples, "the authenticated examples are still the first-call samples").toBeGreaterThan(-1);
    expect(at, "after the journey list closes").toBeGreaterThan(source.indexOf("</ol>", journey));
    expect(at, "before the first authenticated example").toBeLessThan(examples);
  });

  /*
    Audit P05. The capability table's levels are the levels the routes enforce.

    The table is rendered from `billingProductDecision`, so the Yes/No cannot drift. What can
    drift is the level written on each row, so each named route is grepped for the level it
    demands -- a route that tightens its gate fails here rather than leaving the table promising
    the old one.

    `activation` joined the two plan-only levels when World activation stopped being a plan-only
    question. A row advertised at that level has to be enforced by a route that asks for
    `activation` *and hands over a role*: the level on its own would admit a Developer-plan
    member, which is the row this table would then be promising wrongly.
  */
  it("states a plan capability at the level the route enforcing it demands", () => {
    const page = read("app/pricing/page.tsx");
    const rows = [...page.matchAll(/route: "([^"]+)", level: "(observer|connections|studio|activation)"/g)];
    expect(rows.length, "the capability table is still declared on the pricing page")
      .toBeGreaterThanOrEqual(5);
    for (const [, route, level] of rows) {
      const source = read(route!);
      if (level === "activation") {
        expect(source, `${route} is advertised as World activation and does not require it`)
          // Promote asks through authorizeWorldActivation (lib/trial-ai-access.ts), which hands the same
          // role to authorizeFoundationProduct(.., "activation", role) and adds the trial's one World.
          .toMatch(/authorizeFoundationProduct\([^)]*"activation",\s*\w+(?:\.\w+)*\.role\s*\)|authorizeWorldActivation\([^)]*\w+(?:\.\w+)*\.role,/s);
      } else if (level === "connections") {
        expect(source, `${route} is advertised as a paid-plan connection and does not require that level`)
          .toMatch(/(?:authorizeFoundationRequest|requireFoundationSession)\([^)]*"connections"/s);
      } else if (level === "studio") {
        expect(source, `${route} is advertised as Team-only and does not require it`)
          .toMatch(/(?:authorizeFoundationProduct|authorizeFoundationRequest|requireFoundationSession)\([^)]*"studio"/s);
      } else {
        expect(source, `${route} is advertised at the entry plan and requires a Team subscription`)
          .not.toMatch(/(?:authorizeFoundationRequest|requireFoundationSession)\([^)]*"studio"/);
      }
    }
    expect(page, "the cells are decided by the function the API calls")
      .toContain("billingProductDecision(account(code), row.level, TABLE_ROLE).ok");
  });

  /*
    Audit P03. The scenario table is arithmetic over two constants, recomputed here.

    A table of dollar figures on a pricing page goes stale the day a rate moves, and nobody
    notices until a customer does. This recomputes every cell from `STANDARD_UNITS_PER_PAGE`,
    `PROCESSING_UNIT_USD` and the catalog's `includedPages` -- the same inputs the reservation
    code charges against -- so a rate change fails the test instead of misquoting a buyer.
  */
  /*
    R1, delegated decision 2026-11-09. Nothing sells or bills a page past the included pages, so
    the table no longer prices one: a volume inside the plan is the subscription, and a volume past
    it has no published price (`null`, rendered "Arranged with us").
  */
  it("computes the pricing scenarios from the catalog, and prices no page past the plan", () => {
    const { personal, team, business } = BILLING_OFFERS;

    expect(monthlyTotalUsd(personal, personal.includedPages)).toBe(personal.priceUsd);
    expect(monthlyTotalUsd(team, team.includedPages)).toBe(team.priceUsd);
    expect(monthlyTotalUsd(business, business.includedPages)).toBe(business.priceUsd);
    // A volume under the included pages is the subscription and nothing else.
    expect(monthlyTotalUsd(team, 1)).toBe(team.priceUsd);
    // Failure path: one page past the included pages is not given a price.
    expect(monthlyTotalUsd(personal, personal.includedPages + 1)).toBeNull();
    expect(monthlyTotalUsd(personal, personal.includedPages * 2)).toBeNull();
    expect(monthlyTotalUsd(business, business.includedPages + 1)).toBeNull();

    const pricing = read("components/pricing-page-client.tsx");
    expect(pricing, "the volumes are derived from the catalog, not typed")
      .toContain("PERSONAL.includedPages");
    expect(pricing, "and the catalog is where those names come from")
      .toContain("personal: PERSONAL, developer: DEVELOPER, team: TEAM, business: BUSINESS } = BILLING_OFFERS");
    expect(pricing, "no scenario dollar figure is written into the page")
      .not.toMatch(/\$\d+\.\d\d/);
  });

  /*
    Audit P06 and P08: two facts a buyer could only find by reading SQL, and a link.

    P06 used to be pinned as *behaviour read out of the billing code* -- "nothing in the billing
    code removes a balance you already hold", which was true of `apply_foundation_billing_event_v4`
    as 0035 wrote it and said nothing about what the customer had bought. FD-03 settled the term:
    included pages belong to their billing month, do not roll over, and are not refunded on
    cancellation. So this pins the published term instead, and the rate beside it stays derived
    from the constants the reservation code charges against rather than typed.

    The term is no longer ahead of its enforcement:
    `supabase/migrations/20260911130000_included_page_expiry_at_renewal.sql` expires the previous
    month's remainder when the next month's grant lands, as a ledger row, and
    `lib/included-page-expiry-migration.test.ts` guards that. So these assertions pin the moment
    the code actually keeps -- *at the next grant* -- and not "at the end of each billing month",
    which is a boundary no column records and no job enforces. If a later edit puts the stronger
    sentence back on the page, this test is what fails.

    Stage-B integration: `lib/docs-content.ts`'s billing block carried the entitlements lane's
    behaviour sentence ("nothing in the billing code removes a balance you already hold"), which
    this merge made false -- git auto-merged that file because the ledger lane never touched it.
    Both buyer surfaces now state the same moment and both are pinned here, so they cannot drift
    apart again in one direction. The FD-03 hold test below releases itself on this tree, because
    a migration now writes `allowance_expired`; it stays because it is the rule, not the state.
  */
  it("states the page-expiry term and points Enterprise at the trust index", () => {
    const pricing = read("components/pricing-page-client.tsx");
    expect(pricing, "P06: the expiry moment is the next grant, not a period-end clock")
      .toContain("when the next month's pages are granted, whatever is left of the previous month expires");
    expect(pricing, "P06: unused included pages do not roll over, and are not refunded on cancellation")
      .toContain("do not roll over and are not refunded if you cancel");
    expect(pricing, "P06: the page does not promise a period-end boundary the schema has no column for")
      .not.toContain("expire at the end of each billing month");
    expect(read("lib/docs-content.ts"), "P06: the billing docs state the same expiry moment as the page")
      .toContain("when the next month's pages are granted, whatever is left of the previous month expires");
    // R1 (delegated decision 2026-11-09): no per-page price past the plan, on any public surface that
    // talks about plans -- neither by name nor as a literal cents figure (review PR201-R1 note 4).
    // Amendment 2 (founder, 2026-11-16) puts the V22 meter rates on /pricing, and only there: they are read from
    // `METER_RATES_USD`, never typed, and sit beside Request access. The literal-figure ban below still stands.
    expect(pricing, "the V22 meter rates on /pricing are the catalog's constants")
      .toContain("rate(METER_RATES_USD.pcu)");
    const R1_RATE = /per standard page|STANDARD_PAGE_USD|MAXIMUM_PAGE_USD|PROCESSING_UNIT_USD|\$\s?0\.\d/;
    for (const [surface, source] of [
      ["pricing", pricing], ["docs", read("lib/docs-content.ts")],
      ["enterprise", ["enterprise-content.ts", "enterprise.tsx"].map((name) => read(`components/v34/routes/enterprise/${name}`)).join("\n")], ["guide", read("lib/guide-content.ts")], ["integrations", read("app/integrations/page.tsx")],
    ] as const) {
      expect(source, `R1: ${surface} publishes no overage rate`).not.toMatch(R1_RATE);
    }
    expect("Additional pages are $0.04 each", "R1: the guard catches the old lede's literal form").toMatch(R1_RATE);
    expect("Maximum routed cost $0.06 / page", "R1: and the workspace's form").toMatch(R1_RATE);
    for (const [surface, source] of [["pricing", pricing], ["docs", read("lib/docs-content.ts")]] as const) {
      expect(source, `R1: ${surface} says where additional volume goes`).toMatch(/arranged with us|저희와 상담해 정합니다/);
    }
    expect(pricing, "P03: whether Ask and search consume pages")
      .toContain("What does not consume pages");
    expect(pricing, "P08: the Enterprise card reaches the trust index")
      .toContain('href: "/trust" as Route');
  });

  /*
    FD-03's hold, as a test. `allowance_expired` is the ledger `kind` an expiry has to write --
    the balance is a scalar and an expiry that is not a ledger row is a silent UPDATE -- so the
    presence of that token in a migration is the enforcement existing, and its absence is the
    enforcement not existing. Failure path: publish the term with no migration and this fails;
    land the migration and the copy becomes sayable without touching this file.
  */
  /*
    FD-04's line on `/refunds`, which was the one buyer surface that did not draw it.

    The live template said eligibility "may be limited after substantial processing has been
    consumed" -- a sentence a reader cannot apply to themselves and support cannot apply either.
    The entitlements lane published the derived line on `/pricing` and in the billing docs and
    could not reach this file; it also recorded that nothing pinned the rendered threshold. This
    is that pin, and it is on the derivation rather than on the numbers: a typed "14 days" or
    "10%" here would be a second source for a money term the catalog already holds.

    The template renders only when `liveChargesEnabled` is true. That is the gate, not this
    test -- §5 of `docs/policy/REFUND_THRESHOLD_DRAFT.md` is unanswered legal work, and the lane
    report makes answering it a precondition for opening checkout.
  */
  it("draws the refund line on /refunds from the catalog, not from a typed number", () => {
    const refunds = read("app/refunds/page.tsx");
    expect(refunds, "the window is the catalog's").toContain("{REFUND_WINDOW_DAYS}");
    expect(refunds, "the share is the catalog's").toContain("Math.round(REFUND_MAX_CONSUMED_FRACTION * 100)");
    for (const offer of ["personal", "developer", "team", "business"] as const) {
      expect(refunds, `${offer}'s page allowance is derived`).toContain(`refundablePageAllowance(BILLING_OFFERS.${offer})`);
    }
    const copy = strip(refunds);
    expect(copy, "the sentence that drew no line at all is gone").not.toContain("substantial processing");
    expect(copy, "statutory rights are assessed separately from the voluntary window")
      .toContain("regardless of how much of it you processed");
    /*
      The heading and the window paragraph above it typed "14" three times, which is the same
      term from a second source -- and the one that would have been missed when the window moved,
      because nothing rendered the two side by side. They are derived now, so the only literal
      day count left on the page is the payment provider's 3-5 working days, which is not ours.
    */
    expect(copy, "no day count typed beside the derived one").not.toMatch(/\b14[- ](calendar )?days?\b/);
    expect(copy, "no percentage typed beside the derived one").not.toMatch(/\b\d{1,3}%/);
  });

  it("does not publish the page-expiry term until a migration enforces it", () => {
    const migrations = new URL("../supabase/migrations/", root);
    const enforced = readdirSync(migrations)
      .some((file) => file.endsWith(".sql") && readFileSync(new URL(file, migrations), "utf8").includes("allowance_expired"));
    if (enforced) return;
    for (const surface of ["components/pricing-page-client.tsx", "lib/docs-content.ts"] as const) {
      expect(strip(read(surface)), `${surface}: FD-03 holds the expiry copy until LEDGER-EXPIRY lands`)
        .not.toMatch(/do not roll over|expires? at the end of each billing month/i);
    }
  });

  /*
    ST04. One status vocabulary, or a failing test.

    Three near-identical sets of state words exist on purpose -- `claim-state.ts` for a result,
    `capabilities.ts` for a live deployment row, `compiler-contract.ts` for a contract clause --
    and the risk is not that there are three, it is the fourth invented in the markup. So this
    collects the registered words and fails any *other* status-shaped badge appearing on a buyer
    surface: BETA, GA, ALPHA, PREVIEW, ROADMAP, PLANNED, COMING and friends have no definition
    anywhere in this repository and no page may introduce one.
  */
  const REGISTERED = new Set([
    ...Object.values(CLAIM_STATE).map((state) => state.label.toUpperCase()),
    ...Object.values(CONTRACT_STATE).map((state) => state.label.toUpperCase()),
    ...readCapabilities(null, false).map((capability) => capability.state.toUpperCase()),
  ]);

  const UNREGISTERED_STATUS_WORDS = [
    "BETA", "ALPHA", "GA", "GENERALLY AVAILABLE", "PREVIEW", "EARLY ACCESS", "ROADMAP",
    "PLANNED", "COMING", "IN PROGRESS", "WIP", "TBD", "DEPRECATED", "LEGACY", "EXPERIMENTAL",
  ];

  it("registers the status words the product already uses", () => {
    /*
      The four stages a reader has to be able to tell apart, each with a word already defined in
      the code: shipped against evidence, shown on a declared path, an open research question,
      and not built. There is no fifth, and inventing one on a page is what this guards.
    */
    expect(REGISTERED).toContain(CLAIM_STATE.qualified.label);        // shipped, with a receipt
    expect(REGISTERED).toContain(CLAIM_STATE.demonstrated.label);     // partial: shown, not proven
    expect(REGISTERED).toContain(CLAIM_STATE.research.label);         // experimental
    expect(REGISTERED).toContain(CONTRACT_STATE.direction.label);     // direction, not built
    for (const word of UNREGISTERED_STATUS_WORDS) {
      expect(REGISTERED, `"${word}" is not a status this product defines`).not.toContain(word);
    }
  });

  it.each(CLAIM_SURFACES)("introduces no unregistered status word on %s", (surface) => {
    const source = strip(read(surface));
    /*
      Rendered text only, and only where a status would sit: the contents of a JSX text node or a
      quoted string. Matching the whole file would catch `data-state`, an import path or a CSS
      class, none of which a reader sees.
    */
    const rendered = [
      ...[...source.matchAll(/>([^<>{}]{2,200})</g)].map((match) => match[1]!),
      ...[...source.matchAll(/"([^"\n]{2,200})"/g)].map((match) => match[1]!),
    ].join(" \n ");
    const found = UNREGISTERED_STATUS_WORDS.filter((word) =>
      new RegExp(`(^|[^A-Za-z])${word}([^A-Za-z]|$)`).test(rendered));
    expect(found, `${surface} renders an unregistered status word: ${found.join(", ")}`).toEqual([]);
  });
});

/*
  G3-027 / G3-028. `public/llms.txt` is the site's map for machines, and it was maintained by hand.

  It listed three of the twenty-two documentation sections and none of the five solutions, and it
  claimed the read recovers "tables" while the capability manifest carries
  `no_table_or_formula_extraction` on every row and /product/document-understanding derives the
  honest wording from it. A hand-maintained map fails silently: the page exists, works, and is
  simply never offered to the tool the file was written for.

  So the file is still hand-written -- it is prose, and a generated one would read like a sitemap --
  but the two things that go stale are checked against the modules that know: every docs section
  must appear, and no claim the manifest contradicts may.
*/
describe("llms.txt maps what the site actually publishes", () => {
  const llms = read("public/llms.txt");

  it.each(DOCS_SECTIONS.map((section) => section.slug))("maps /docs/%s", (slug) => {
    expect(llms, `/docs/${slug} exists and llms.txt does not offer it`).toContain(`https://tavonel.com/docs/${slug})`);
  });

  it("claims no table extraction, because the manifest carries none", () => {
    const pdf = CAPABILITY_MANIFEST.entries.find((entry) => entry.mime === "application/pdf");
    expect(pdf?.knownLimitations, "the limitation this assertion rests on").toContain("no_table_or_formula_extraction");
    expect(llms, 'llms.txt says the read recovers "tables"')
      .not.toMatch(/Recover text, layout, tables/i);
    expect(llms, "and states the limitation positively instead").toContain("A table's grid is not recovered");
  });

  /*
    SD-05. The file used to say the training-crawler policy was "unresolved" while robots.txt had
    resolved it, which is the same class of drift: a machine reading both got two answers.
  */
  it("states the crawler policy robots.txt enforces", () => {
    expect(llms).not.toContain("unresolved");
    // GX-01 (founder, 2026-11-09): AI crawlers allowed, Bytespider alone refused.
    expect(llms).toContain("search, answer-engine and AI crawlers may read every public marketing page");
    expect(llms).toContain("Bytespider is disallowed everywhere.");
  });
});

/*
  G1-025 / SD-06. "WHERE TO CHECK IT" is addressed to someone who can check it.

  The eight rows on /product/continuous-knowledge listed internal module paths -- lib/..., app/...,
  packages/... -- under that heading, eight times, on a page with no public repository anywhere on
  the site to open them in. The instruction could not be followed, and what it published instead
  was the shape of the private tree.

  This bans the repository prefixes rather than requiring a particular wording: what replaces them
  has to be something the reader can reach, and that is a path inside a package they downloaded, a
  public route, or a published file whose sha256 is in /developer/channel.json.
*/
describe("the Compiler Contract cites only what a reader can reach", () => {
  it.each(CONTRACT_CLAUSES.map((entry) => [entry.name, entry.evidence] as const))(
    "%s points at no internal path",
    (_name, evidence) => {
      for (const prefix of ["lib/", "app/", "scripts/", "shared/", "packages/", "public/", "drizzle/"]) {
        expect(evidence, `names the internal path "${prefix}..."`).not.toContain(prefix);
      }
      expect(evidence, "names a test file, which no reader has").not.toMatch(/\.test\.tsx?\b/);
    },
  );

  it("points at the public distribution record for every published file it names", () => {
    const named = CONTRACT_CLAUSES.flatMap((entry) =>
      [...entry.evidence.matchAll(/\/developer\/([\w.-]+)/g)].map((match) => match[1]!));
    expect(named.length, "at least one published file is cited").toBeGreaterThan(0);
    const published = new Set(Object.values(CHANNEL.assets).map((asset) => asset.url.split("/").at(-1)!));
    for (const match of named) {
      // A sentence period can land inside the match; the record itself is not one of its assets.
      const file = match.replace(/\.$/, "");
      if (file === "channel.json") continue;
      expect(published, `/developer/${file} is cited but not in channel.json`).toContain(file);
    }
  });
});
