import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readTavonelSheets } from "./tavonel-sheets";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("2026-09-05 production hardening", () => {
  it("renders Pricing from the request-time commercial state before hydration", () => {
    const server = read("app/pricing/page.tsx");
    const client = read("components/pricing-page-client.tsx");
    expect(server).toContain('export const dynamic = "force-dynamic"');
    expect(server).toContain("readPublicStatusV2()");
    expect(server).toContain("status.availableActions.purchasePlan.enabled");
    expect(server).toContain("status.availableActions.createAccount.enabled");
    expect(client).toContain("useState(initialLiveCheckout)");
    expect(client).toContain("useState(initialSelfService)");
    expect(client.indexOf('className="plans"')).toBeLessThan(client.indexOf('className="usage-estimator"'));
    expect(client).not.toContain('className="plans rv"');
    expect(client).not.toContain('className="usage-estimator rv"');
    expect(client).not.toContain('className="status-fold rv"');
  });

  it("keeps the live legal surfaces dynamic and removes the stale pilot statement from privacy", () => {
    expect(read("app/terms/page.tsx")).toContain('export const dynamic = "force-dynamic"');
    expect(read("app/refunds/page.tsx")).toContain('export const dynamic = "force-dynamic"');
    const privacy = read("app/privacy/page.tsx");
    expect(privacy).not.toContain("controlled private pilot");
    expect(privacy).toContain("production data path for the TAVONEL service");
  });

  it("keeps source intake available after the first World and tells the truth about one-file compiles", () => {
    const workspace = read("app/workspace/page.tsx");
    expect(workspace).not.toContain("!activeWorld && !candidateNeedsDecision ? (");
    expect(workspace).toContain("Add more files while your published knowledge stays available.");
    expect(workspace).toContain("Add more files while the prepared version waits for your review.");
    const triageReview = workspace.replace(/\/\*[\s\S]*?\*\//g, "").match(/<IntakeTriageReview\b[\s\S]*?\n\s*\/>/)?.[0];
    expect(triageReview).toBeDefined();
    expect(triageReview).toContain("disabled={busy || !stagedPageCounts || !stagedQuote || !stagedVerdict.ok || !intakeOpen}");
    expect(triageReview).toContain("onLegacyFallback={(approvalLineage) => void startStagedCompile(approvalLineage)}");
    expect(triageReview).toContain("onProcessingApproval={startTriageCompile}");
    expect(workspace).toContain("Compile one or more ready sources");
    expect(workspace).not.toContain("Compile at least two ready sources");
    expect(workspace).toContain('navigateSurface("connections")');
  });

  /*
    BQ-093, tightened 2026-09-17: Knowledge lists a source exactly once. The board is the list;
    the card below it keeps the count and the compile action, and the per-source "include in the
    next candidate" tick sits on the row it applies to -- as a SIBLING of the disclosure button,
    because a checkbox inside a <button> is not operable.
  */
  it("lists a source once on Knowledge, with the candidate tick on the row", () => {
    const workspace = read("app/workspace/page.tsx");
    const board = read("components/pipeline-board.tsx");
    expect(workspace).not.toContain('<ul className="document-meta">');
    expect(workspace).toContain("selectableIds={intakeOpen ? compilableDocumentIds : []}");
    expect(board).toContain('className="board-row-head"');
    expect(board).toContain('className="board-row-select"');
  });

  /*
    BQ-020, tightened 2026-09-17: one <h1> per page. The shell prints the surface title as an h1
    on every surface but Home, and the intake renders on Knowledge as well as Home, so the drop
    box may only claim the h1 on a new workspace's Home.
  */
  it("gives the workspace page exactly one h1", () => {
    const workspace = read("app/workspace/page.tsx");
    expect(workspace).toContain('workspaceState.mode === "new" && surface === "home" ? (');
    // Four mutually exclusive render branches: signed out, the plan state on Home (hotfix PR #227,
    // state hero off there), intake held on a new Home, and intake open on a new Home. Only one appears on a page.
    expect(workspace).toContain(') : !intakeOpen ? (');
    expect(workspace).toContain('stateHero={workspaceState.mode !== "new" && workspaceState.mode !== "source_pending" && workspaceState.mode !== "plan_required"}');
    expect(workspace.match(/<h1[ >]/g) ?? []).toHaveLength(4);
    expect(read("components/workspace-ultimate-shell.tsx").match(/<h1[ >]/g) ?? []).toHaveLength(2);
  });

  /*
    Moved 2026-09-17 with BQ-021/BQ-022/BQ-083, same intent: the workspace shows the real
    lifecycle, from the durable record, the moment a compile exists.

    The four-literal array and the bare WAITING return were
    the shape the stage had when it drew four panes and computed each pane's label from the
    state the job was in this second. Both are gone by design -- one chapter plays at a time,
    its names come from PIPELINE_STAGES, and the label comes from how far the run has got.
  */
  it("shows the real four-stage lifecycle as soon as a durable compile exists", () => {
    const workspace = read("app/workspace/page.tsx");
    const stage = read("components/compile-stage.tsx");
    expect(workspace).toContain("compileJob || hasActiveSourceWork(pipelineRows)");
    expect(stage).toContain("state?: CompileState | null");
    // Four chapters, and a position in them taken from the job record.
    expect(read("lib/compile-stage-view.ts")).toContain("const POSITION: Record<CompileState, number>");
    expect(stage).toContain("PIPELINE_STAGES.map((stage, index)");
    expect(stage).toContain('const stageState = failed ? "stopped" : attention ? "attention"');
  });

  /*
    Moved 2026-09-17 with BQ-025: "Add sources" is no longer in this list because it was one of
    four controls performing one act. The drop box directly below the completion panel is that
    control, and the panel's job -- making the export and the evidence reachable rather than
    buried -- is what is still asserted here.
  */
  it("makes completion actions explicit instead of burying the export", () => {
    const workspace = read("app/workspace/page.tsx");
    for (const label of ["Open World", "Ask", "Download signed package", "View evidence", "Verify export"]) {
      expect(workspace, label).toContain(label);
    }
    // And the act the panel no longer duplicates still has its one control on the same screen.
    expect(workspace).toContain('id="workspace-intake-title"');
  });

  it("prevents empty grid cells and document-wide mobile code overflow", () => {
    const css = readTavonelSheets();
    expect(css).toContain(".input-formats > :last-child:nth-child(odd)");
    expect(css).toContain(".tiles > :last-child:nth-child(odd)");
    expect(css).toContain(".source-routes {");
    expect(css).toContain(".source-route {");
    expect(css).toContain(".docs-code { width: 100%; max-width: 100%; min-width: 0;");
    expect(css).toContain(".docs-endpoint { width: 100%; max-width: 100%; min-width: 0;");
  });

  /*
    BQ-018. This guard used to require the provenance tether to be hidden below 820px, which was
    the right rule for a device that only worked on a wide screen. The device is gone: a 1px
    bezier drawn between two boxes vanished on scroll, could not be read by anything but an eye on
    a desktop, and stood in for a relationship rather than stating one. What replaced it is a
    shared --verified ring and a matching locator at both ends, which is why the guard now checks
    that neither the drawing nor its component can come back.
  */
  it("states the source relationship at both ends rather than drawing a line between them", () => {
    const css = read("components/world-visual/world-visual.module.css").replace(/\r\n/g, "\n");
    expect(css).not.toContain(".tether");
    expect(css.slice(css.indexOf("@media (max-width: 820px)"))).toContain(".edges { display: none; }");
    expect(existsSync(join(root, "components/world-visual/provenance-tether.tsx"))).toBe(false);
    expect(existsSync(join(root, "components/evidence-tether.tsx"))).toBe(false);
    const stage = read("components/explore/explore-stage.module.css");
    expect(stage).toContain('.sourcePane[data-linked="1"] [data-source-sheet]');
    expect(read("components/explore/evidence-act.tsx")).toContain('data-source-locator=""');
  });

  it("keeps the Explore stage header links a 44px touch target without moving them", () => {
    const css = read("components/explore/explore-stage.module.css").replace(/\r\n/g, "\n");
    const rule = /\.siteLinks a \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/min-height:\s*44px/);
    const pad = /padding-inline:\s*(\d+)px/.exec(rule)?.[1];
    const margin = /margin-inline:\s*-(\d+)px/.exec(rule)?.[1];
    expect(pad, "padding-inline").toBeDefined();
    expect(margin, "margin-inline").toBe(pad);
  });

  /*
    E1 (s55 mobile check). On a phone the five header controls used to wrap inside one flex line, so
    the arrow fell alone onto its own row at 412-430px and shared one with "Technical details" at
    360-390px, by a pixel of label width. The phone header is two fixed rows instead: the site links
    and the arrow, then MCP and Technical details in halves. The row a control sits in is a grid
    placement, not a width race, and none of these placements may be dropped.
  */
  it("places the Explore phone header controls on a fixed two-row grid instead of a flex wrap", () => {
    const css = read("components/explore/explore-stage.module.css").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const open = css.search(/@media \(max-width: 430px\) \{\s*\.headTools \{/);
    expect(open, "a max-width: 430px block that starts with .headTools").toBeGreaterThanOrEqual(0);
    const block = css.slice(open, css.indexOf("\n}\n", open));
    expect(block).toMatch(/\.headTools \{[^}]*display:\s*grid/);
    expect(block).toMatch(/\.headTools \{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
    expect(block).toMatch(/\.headTools \{[^}]*width:\s*100%/);
    expect(block).toMatch(/\.siteLinks \{[^}]*grid-column:\s*1 \/ 4/);
    expect(block).toMatch(/\.siteLinks \{[^}]*justify-content:\s*flex-start/);
    expect(block).toMatch(/\.close \{[^}]*grid-column:\s*4;[^}]*grid-row:\s*1/);
    expect(block).toMatch(/\.mcpButton \{[^}]*grid-column:\s*1 \/ 3/);
    expect(block).toMatch(/\.technicalButton \{[^}]*grid-column:\s*3 \/ 5/);
  });

  /*
    The substrings moved with the 2026-09-11 IA redesign, and what they guard did not.

    The check was `PRIMARY_NAV.map` in the phone component, from when the panel was that flat
    list. The panel is now the four `NAV_GROUPS` as nested disclosures, so the old substring
    would pass on a component that had stopped rendering any navigation at all -- it is the
    group source that has to be named. `display: block` at the breakpoint stays: that one rule
    is the difference between a phone having a menu and a phone having none.
  */
  it("keeps a reachable mobile primary navigation instead of removing the information architecture", () => {
    const css = readTavonelSheets();
    const nav = read("components/mobile-primary-nav.tsx");
    expect(css).toContain(".mobile-primary-nav { display: block; }");
    // NAV PANELS 2026-11-09: the rows are the bar's own, rendered by the header into the sheet.
    expect(nav).toContain("{children}");
    expect(read("components/public-site-chrome.tsx")).toContain("<NavSections sheet />");
    expect(read("components/public-site-chrome.tsx")).toContain("HEADER_NAV.map");
    /*
      BQ-013. The landmark still has a name; the name is now in the language of the page.

      `/ko` rendered an English `aria-label` around Korean links, which is the same half-applied
      localisation the visible labels had. The guard checks that the label exists in both, rather
      than pinning the English literal and so requiring the Korean page to keep it.
    */
    expect(nav).toContain('aria-label="Mobile sections"');
    // The accordion is a disclosure, not a dialog: Tab must leave it. A focus trap imported here
    // would pass every geometry assertion in the suite. The import, not the word: both
    // components explain in prose why they do not reach for that hook.
    expect(nav).not.toContain("from \"@/components/world-visual/use-dialog-focus\"");
  });

  it("keeps the desktop section row as links, with disclosure buttons and no false menu controls", () => {
    // NAV PANELS 2026-11-09: the header renders the row (server); the client file only moves state.
    const nav = read("components/public-site-chrome.tsx");
    const client = read("components/site-nav/desktop-primary-nav.tsx");
    expect(nav).toContain("HEADER_NAV.map");
    // BQ-013: the landmark keeps its name, in the language of the page it is on.
    expect(nav).toContain('aria-label="Sections"');
    // NAV PANELS 2026-11-09: `aria-expanded`/`aria-controls` on a `<button>`, and no `role="menu"`
    // promising arrow keys this navigation does not implement. The labels stay links.
    expect(nav).toContain('aria-expanded="false"');
    expect(nav).toContain("aria-controls={panelId}");
    expect(client).toContain("href={href as Route}");
    expect(client).toContain('"aria-current": navCurrent(match, also, pathname)');
    expect(client).not.toContain("role=\"menu\"");
    expect(client).not.toContain("from \"@/components/world-visual/use-dialog-focus\"");
    expect(nav).not.toContain("role=\"menu\"");
    expect(nav).not.toContain("from \"@/components/world-visual/use-dialog-focus\"");
  });

  /*
    The compact intake keeps a drop affordance. Founder report, 2026-09-06.

    The hierarchy pass shrank `.workspace-intake` to a one-row bar as soon as a source exists,
    and the toolbar rule folded in from `ux-polish.css` gave it the plain hairline and a transparent ground.
    The section still accepts drops, so what it lost was only the ability to say so: the founder
    saw the full drop zone while documents were still null and could not find where files went
    once the first one loaded. The `[data-active="true"]` highlight went with it, outranked by
    the more specific toolbar selector, so dragging over the bar gave no feedback either.

    Both halves are asserted, because either one alone leaves the bar unreadable as a target.
  */
  /*
    Moved 2026-09-17 with BQ-023/D6, and the intent is now stronger than the rule it replaces.

    This used to assert that a returning workspace's intake kept a dashed edge, because a
    dashed edge was the cheapest thing left that still said "target" after two passes had
    compacted the box into an action bar. The box is not compacted any more: it is a real box
    with a solid border on its own ground at every width, which is what the dashed edge was
    standing in for. The assertions move to the sheet that now owns the geometry.
  */
  it("keeps the workspace intake readable as a drop target", () => {
    // Newlines are normalised: this repository checks CSS out with CRLF on Windows and LF in CI.
    const css = read("app/workspace-no1.css").replace(/\r\n/g, "\n");
    const polish = read("app/workspace-final-polish.css").replace(/\r\n/g, "\n");
    // A visible border and a ground of its own, never a bare hairline rule.
    expect(css).toContain("border: 1px solid var(--hairline-hi); border-radius: var(--ws-radius); background: var(--g1);");
    // The drag highlight still wins over the returning-workspace variant.
    expect(css).toContain('.one-path-workspace .workspace-intake[data-active="true"] { border-color: var(--verified); background: var(--verified-deep); }');
    // A returning workspace gets a shorter box, not a toolbar.
    expect(css).toContain('.one-path-workspace .workspace-intake[data-existing-documents="1"] .workspace-intake-copy { min-height: 200px; }');
    expect(css).not.toContain("var(--text-xlo)");
    // And nothing compacts it back by reading an English button title.
    expect(polish).not.toContain(':has(.document-meta li) .workspace-intake');
    expect(polish.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("button[title^=");
  });

  it("removes the full-viewport floor from short landing scenes but keeps the film immersive", () => {
    const css = readTavonelSheets();
    expect(css).toContain(".landing-page .scene:not(.film)");
    expect(css).toContain("min-height: auto");
    expect(css).toContain(".landing-page .scene.film { min-height: 100svh");
  });

  it("centres the wide compile film instead of pushing it beyond the viewport", () => {
    const css = readTavonelSheets();
    expect(css).toContain("--compile-film-width: min(94vw, 1580px)");
    expect(css).toContain("calc((100% - var(--compile-film-width)) / 2)");
    expect(css).not.toContain("min(94vw, 1580px)) / 2 * -1");
    expect(css).toContain("--compile-film-width: min(94vw, 1700px)");
  });

  it("does not sell collaboration that has not shipped", () => {
    const catalog = read("lib/billing-catalog.ts");
    expect(catalog).not.toContain("Shared workspace onboarding");
    // Starter/Pro rename (2026-11-10, founder, intended): guided onboarding is Enterprise only, so it is not a Pro feature.
    expect(catalog).not.toContain('"Guided corpus onboarding"');
    expect(catalog).toContain('saleChannel: "contact"');
  });

  it("has one definitive Knowledge Compiler URL and production-gates capture routes", () => {
    // The /product/knowledge-compiler stub page is deleted (3-8a); next.config.mjs V34_REDIRECTS owns the 308.
    expect(read("app/sitemap.ts")).not.toContain('"/product/knowledge-compiler"');
    expect(read("app/dev/layout.tsx")).toContain('process.env.VERCEL_ENV === "production"');
    // /film is a held V34 route: its layout uses the release helper's fail-closed rule (lib/v34/release.ts).
    expect(read("app/film/layout.tsx")).toContain("if (!heldVisible()) notFound();");
  });

  /*
    Two of the four lines below moved with the facts they pinned, in the 2026-09-16 site review.

    `/product/continuous-knowledge` was barred here because `app/robots.ts` disallowed it while it
    was a `notFound()` stub. It is a published page in the sitemap now, robots.txt no longer
    withholds it, and `lib/seo-surface.test.ts` reads the three files against each other -- so
    keeping the ban would have been this file enforcing the old state against the new one.

    "self-service evaluation" went for the opposite reason. G1-001: `activationPolicy.customerData`
    is closed, so a line telling a model that TAVONEL offers self-service evaluation described a
    compile this deployment refuses. What replaces it is the deployment-state sentence the header,
    /pricing, /security and /status all render, so the file a model reads and the page a person
    reads say the same thing.

    2026-12-09: the gate those sentences were written against is open. `/api/status/v2` reports
    `compileCustomerDocuments` and `purchasePlan` enabled, `/pricing` renders its buy controls, and
    a workspace opens on a free 7-day evaluation -- so "arranged with us rather than opened by a
    checkout" described a deployment that no longer exists, and a model reading it was told the
    opposite of what a visitor is. What is pinned now is the state both are told: an account, the
    evaluation with its bounds, and the pricing page answering per plan. `self-service evaluation`
    stays out for the reason it went in -- it is a name no page uses.
  */
  it("does not tell language models that the live service is a private pilot", () => {
    const llms = read("public/llms.txt");
    expect(llms).not.toContain("TAVONEL is a private pilot");
    expect(llms).not.toContain("https://tavonel.com/film");
    expect(llms, "the deployment state a model is told is the one a visitor is told")
      .toContain("whether it is bought online or requested");
    expect(llms, "and the evaluation is stated with the bounds the page states")
      .toContain("50 files and 50 standard pages");
    expect(llms, "and no name is used that no page uses").not.toContain("self-service evaluation");
  });
});

/*
  V34 (D33 §4 #5): a held route answers 404 in production, so the registry's held routes are in no
  surface that advertises a page. The registry sets `sitemap` from `release`; this reads the files.
*/
describe("held V34 routes are advertised nowhere", async () => {
  const { V34_HELD_ROUTES } = await import("@/lib/v34/routes");
  const sitemapSource = read("app/sitemap.ts");
  const llms = read("public/llms.txt");
  const robots = read("app/robots.ts");

  it.each(V34_HELD_ROUTES.map((route) => [route.path] as const))("%s is not in the sitemap, llms.txt or robots.txt", (path) => {
    expect(sitemapSource).not.toContain(`"${path}"`);
    expect(llms).not.toContain(`https://tavonel.com${path})`);
    // A 404 is not made indexable-or-not by robots.txt, and a Disallow line would announce the route.
    expect(robots).not.toContain(`"${path}"`);
  });
});
/*
  E10. A dimmed (unchanged) object's label is text: it may be quieter than a changed one, but not
  fainter than the 4.5:1 floor. --text-lo on the paper ground is 5.69:1 at full strength, so any
  opacity below 0.9 puts the label under the floor.
*/
describe("an unchanged object stays readable", () => {
  it("dims a node-state=dim label by no more than the contrast floor allows", () => {
    const css = read("components/world-visual/world-visual.module.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /\.node\[data-node-state="dim"\] > \* \{([^}]*)\}/.exec(css)?.[1] ?? "";
    const opacity = parseFloat(/opacity:\s*([\d.]+)/.exec(rule)?.[1] ?? "NaN");
    expect(opacity).toBeGreaterThanOrEqual(0.9);
    expect(opacity).toBeLessThan(1);
  });
});
/*
  E2. The sheet's footer holds the three source links. The sheet scrolls inside its own box, so a footer
  that is only the last row leaves the links up to 2,700px below the visible edge; it is pinned to the
  sheet's bottom instead.
*/
describe("the source links stay inside the visible sheet", () => {
  it("pins the sheet footer to the bottom of the scrolling sheet", () => {
    const css = read("components/explore/explore-stage.module.css").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /\.sourcePane \[data-source-sheet\] > footer \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/position:\s*sticky/);
    expect(rule).toMatch(/bottom:\s*0/);
    expect(rule).toMatch(/background:\s*var\(--g1\)/);
  });
});
/*
  E4. The sheet's two-column switch is a container query on the sheet, not a viewport media query: the
  same sheet is 650px wide in /explore's Evidence act at 1440 and several times that on the landing.
*/
describe("the source sheet picks its columns by its own width", () => {
  const css = read("components/world-visual/world-visual.module.css").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  it("declares the sheet as an inline-size container and switches at 760px of it", () => {
    expect(css).toMatch(/\.sheet \{[^}]*container:\s*sheet\s*\/\s*inline-size/);
    expect(css).toContain("@container sheet (min-width: 760px)");
  });
  it("no longer lets the viewport choose the sheet's columns", () => {
    expect(css).not.toMatch(/@media \(min-width: 1100px\) \{[^@]*\.sheetBody \{ grid-template-columns/);
    const container = css.slice(css.indexOf("@container sheet"));
    expect(container).toContain("grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr)");
  });
});
/*
  E6. Every CTA in the stage -- the next-act control and the closing row -- is the 8px CTA, and the filled
  one paints the V34 action colour. The stage is outside `.site`, so it restates the radius token with its own
  value as the fallback; this holds the restatement to the token sheet, and the radius to the CTAs only
  (the rail's segments, the Ask bar and the header links keep theirs). Dark-theme stage 2.4: the stage is on the
  deep ground, so the action is the deep ground's, --v34-d-signal (the lime, the same value as --v34-lime), which the
  container wrapper carries: no fallback literal is restated any more.
*/
describe("the stage's CTAs are the 8px CTA", () => {
  const strip = (source: string) => source.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const stage = strip(read("components/explore/explore-stage.module.css"));
  const tokens = read("components/v34/tokens.module.css");
  const body = (selector: string) => new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\{([^}]*)\\}").exec(stage)?.[1] ?? "";

  it("restates the button radius with the token sheet's own value, and takes the action colour from the deep palette with no literal", () => {
    expect(stage).toContain("--stage-radius-button: var(--v34-radius-button, 8px);");
    expect(tokens).toContain("--v34-radius-button: 8px;");
    expect(stage).toContain("--stage-action: var(--v34-d-signal);");
    expect(tokens).toContain("--v34-d-signal: #6cf4c3;");
    expect(tokens).toContain("--v34-lime: #6cf4c3;");
  });

  it("gives the next-act control and the closing row's links the CTA radius, and the filled ones the action colour", () => {
    expect(body(".nextStep button,\n.nextStep a")).toContain("border-radius: var(--stage-radius-button)");
    expect(body(".next > div a")).toContain("border-radius: var(--stage-radius-button)");
    for (const selector of ['.nextStep a[data-primary="1"]', '.next a[data-primary="1"]']) {
      expect(body(selector), selector).toContain("background: var(--stage-action)");
    }
  });

  it("leaves the rail's segments and the Ask bar at their own radius", () => {
    expect(body(".rail button")).not.toContain("--stage-radius-button");
    expect(body(".askBar")).not.toContain("--stage-radius-button");
  });
});
