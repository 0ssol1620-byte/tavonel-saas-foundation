import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import TermsPage from "../app/terms/page";
import SubprocessorsPage from "../app/subprocessors/page";
import { nativeTextIntakeFormats } from "../../shared/nativeTextInputs";
import { DISPLAY_FILENAME_MAX } from "./source-display-name";
import { DISPLAY_FILENAME_SEND_ENABLED } from "./display-filename-rollout";
import { REFUND_MAX_CONSUMED_FRACTION, REFUND_WINDOW_DAYS } from "./billing-catalog";

vi.mock("next/navigation", () => ({
  usePathname: () => "/terms",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
}));

/*
  One agreement on the public surfaces.

  An owner accepts the hashed 2026-09-30 terms and processing addendum. /terms, /privacy, /trust
  and /refunds may not publish a second, different contract beside them: /terms renders the
  accepted file itself, the old drafts are replaced for an accepting workspace, and the money and
  transfer sentences say the same thing on every page that states them.
*/
const read = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");
const withoutComments = (source: string) =>
  source.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");

const TERMS = "public/policy/TAVONEL_SELF_SERVICE_TERMS_2026-09-30.md";
const ADDENDUM = "public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md";
const manifest = JSON.parse(read("public/policy/processing-terms-2026-09-30.json"));
const terms = read(TERMS);
const addendum = read(ADDENDUM);

describe("the published 2026-09-30 documents", () => {
  it("are the bytes the manifest hashes, with LF line endings", () => {
    for (const [path, entry] of [[TERMS, manifest.terms], [ADDENDUM, manifest.processing]] as const) {
      const bytes = readFileSync(resolve(import.meta.dirname, "..", path));
      expect(bytes.includes(13), `${path} must stay LF: the receipt hashes the bytes`).toBe(false);
      expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(entry.sha256);
    }
  });

  it("replace the earlier drafts for an accepting workspace and yield to executed agreements", () => {
    expect(terms).toContain("replace every earlier draft of the terms of service and every earlier draft data processing agreement");
    expect(terms).toContain("do not form a second agreement");
    expect(terms).toContain("A separately executed agreement, including an enterprise, data-processing or transfer agreement, prevails for its stated scope.");
    expect(addendum).toContain("it replaces every earlier draft data processing agreement published on this site");
    expect(addendum).toContain("A separately executed data-processing or transfer agreement prevails within its scope");
  });

  it("require TAVONEL's agreement before transfer-restricted data, not the customer acting alone", () => {
    expect(addendum).toContain("TAVONEL and the customer agree that arrangement before the affected personal data is submitted");
    expect(addendum).not.toContain("that arrangement must be in place before");
    expect(terms).toContain("until TAVONEL and you have agreed that arrangement");
  });

  it("pause renewal while processing is unavailable and resume only on confirmation", () => {
    expect(terms).toContain("If processing is unavailable for your workspace, renewal of its paid subscription is paused rather than charged.");
    expect(terms).toContain("resumes only after you confirm the resumption, because the payment provider may charge immediately");
    expect(terms).toContain("Pausing does not by itself refund a completed payment.");
    expect(terms).toContain("a renewal or resumption does not ask you to accept them again");
  });

  it("describe the deletion periods as configuration, not a deadline", () => {
    expect(addendum).toContain("recovery protection of 28 days from object creation");
    expect(addendum).toContain("eligible for physical purge 30 days after the verified request");
    expect(addendum).toContain("not a guaranteed completion deadline");
  });

  it("claim no legal review or certification", () => {
    for (const document of [terms, addendum]) {
      expect(document).not.toMatch(/reviewed by (?:a )?(?:lawyer|counsel)|legally reviewed|certified compliant/i);
    }
  });
});

describe("the refund amendment draft", () => {
  const draft = read("../docs/policy/TERMS_REFUND_AMENDMENT_DRAFT_2027-01-02.md").replace(/\r\n/g, "\n");
  const between = (name: string) => draft.split(`<!-- ${name}:start -->`)[1].split(`<!-- ${name}:end -->`)[0].trim();

  it("states the window and consumption line the billing catalog holds", () => {
    const proposed = between("proposed");
    expect(proposed).toContain(`within ${REFUND_WINDOW_DAYS} calendar days of your latest subscription payment`);
    expect(proposed).toContain(`fewer than ${Math.round(REFUND_MAX_CONSUMED_FRACTION * 100)}% of your plan's included pages`);
    expect(proposed).toContain("This rule does not limit your mandatory rights.");
  });

  it("amends sentences the published terms still carry, and is marked not in force", () => {
    expect(terms).toContain(between("current"));
    expect(draft).toContain("DRAFT, not in force");
    expect(manifest.terms.path).toBe("/policy/TAVONEL_SELF_SERVICE_TERMS_2026-09-30.md");
  });
});

describe("/terms is the accepted terms, not a second contract", () => {
  const page = read("app/terms/page.tsx");
  const copy = withoutComments(page);

  it("renders the manifest's terms file and fails closed on a hash mismatch", () => {
    expect(page).toContain('import manifest from "@/public/policy/processing-terms-2026-09-30.json"');
    expect(page).toContain("readPublished(manifest.terms)");
    expect(page).toContain("if (digest !== document.sha256) throw");
    expect(page).toContain("<LegalOperatorDisclosure />");
    expect(page).toContain("href={manifest.processing.path}");
  });

  it("renders every heading and the operator disclosure from the published file", () => {
    const operator = {
      TAVONEL_LEGAL_BUSINESS_NAME: "Example Operator",
      TAVONEL_LEGAL_REPRESENTATIVE: "Example Representative",
      TAVONEL_LEGAL_BUSINESS_NUMBER: "123-45-67890",
      TAVONEL_LEGAL_ADDRESS: "Example Address",
      TAVONEL_LEGAL_PHONE: "+82 2 0000 0000",
      TAVONEL_LEGAL_EMAIL: "operator@example.com",
    };
    for (const [key, value] of Object.entries(operator)) vi.stubEnv(key, value);
    try {
      const html = renderToStaticMarkup(TermsPage());
      for (const heading of terms.match(/^## .+$/gm)!) {
        expect(html).toMatch(new RegExp(`<h2[^>]*>${heading.slice(3).replace(/&/g, "&amp;").replace(/'/g, "&#x27;")}</h2>`));
      }
      expect(html).toContain("Example Operator");
      expect(html).toContain('<a href="mailto:support@tavonel.com">support@tavonel.com</a>');
      expect(html).toContain(manifest.terms.sha256);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("carries none of the superseded draft clauses", () => {
    for (const draft of ["Indemnity", "defend and indemnify", "continuing to use the service", "LEGAL_DRAFT_NOTICE", "readCommercialState", "renews automatically each month"]) {
      expect(copy, `"${draft}" belongs to the replaced draft`).not.toContain(draft);
    }
  });
});

describe("the old drafts are archived everywhere they are reachable", () => {
  it("each served draft DPA says it is archived and replaced by the addendum", () => {
    const v2 = read("public/policy/TAVONEL_DPA_v2_2026-09-23.md").replace(/\s+/g, " ");
    expect(v2).toContain("**Archived — enterprise negotiation template.**");
    expect(v2).toContain("/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md replaces this draft");
    expect(v2).toContain("No signed bilateral agreement exists on these terms unless both parties execute one.");
    const v1 = read("public/policy/TAVONEL_DPA_v1_2026-09-11.md");
    expect(v1).toContain("**Archived — superseded.**");
  });

  it("every public link to the v2 draft labels it archived, and the shared records cite the addendum", () => {
    // V34: the /enterprise links are FileOrRouteLink over the RETAINED paths in the route's content file.
    const enterprise = withoutComments(["enterprise-content.ts", "enterprise.tsx"]
      .map((name) => read(`components/v34/routes/enterprise/${name}`)).join("\n"));
    expect(enterprise).toContain("archived 2026-09-23 template</FileOrRouteLink>");
    expect(enterprise).toContain('addendum: "/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md"');
    expect(enterprise).toContain("href={RETAINED.addendum}");
    expect(enterprise).not.toMatch(/>data processing agreement<\/a>\s+is\s+available as a draft/);
    expect(read("lib/public-trust-contract.ts")).not.toContain("TAVONEL_DPA_v2");
    expect(read("content/trust/provisions.ts")).toContain('label: "Enterprise DPA template (archived draft)"');
  });

  it("the in-place notice no longer calls the pages Draft v1 beside a versioned agreement", async () => {
    const { LEGAL_DRAFT_NOTICE, LEGAL_LAST_UPDATED } = await import("./operations");
    // P2-34 (D-21) changed /privacy and /subprocessors on 2026-10-19, GX-03 changed them again on 2026-11-09,
    // WO-LF-0 changed /privacy's deletion paragraph (local-folder agent) on 2026-11-27, and the
    // 2026-12-10 change names Mistral's OCR API as the reader and dates the notice to it, and the
    // 2026-12-21 change states that Zero Data Retention is active and the PDF is sent inline to /v1/ocr.
    // The 2026-12-22 change adds the MCP and external AI host connectors section to /privacy, and the
    // 2026-12-23 change names the OpenGateway shadow evaluation leg under International processing.
    // 2027-01-01 adds what is received from the AI host and corrects who runs the search models.
    // 2027-01-02 separates the text route from the rasterized PDF route and names the display name.
    // 2027-01-03 describes DeepInfra as planned and inactive.
    expect(LEGAL_LAST_UPDATED).toBe("2027-01-03");
    expect(LEGAL_DRAFT_NOTICE).not.toContain("Draft v1");
    expect(LEGAL_DRAFT_NOTICE).toContain("versioned self-service terms and processing addendum");
  });
});

describe("/privacy, /trust and /refunds state the same terms", () => {
  it("/privacy requires agreed transfer terms and links the addendum", () => {
    const privacy = withoutComments(read("app/privacy/page.tsx"));
    expect(privacy).toContain("we agree it with that customer before processing the affected documents");
    expect(privacy).toContain("href={processingTerms.processing.path}");
    expect(privacy).not.toContain("Our draft data processing agreement");
  });

  it("/trust links the addendum and no unlabelled draft", () => {
    const trust = withoutComments(read("app/trust/page.tsx"));
    expect(trust).not.toContain("remains clearly labelled as a draft");
    expect(trust.match(/TAVONEL_DPA_v2_2026-09-23\.md/g)).toHaveLength(1);
  });

  /*
    P2-34 (D-21; ANALYTICS-ACTIVATION-2026-10-17 §4.5 items 1-3 and 5, approved 2026-10-17). The Vercel
    Web Analytics notice is the approved draft word for word, and the two session-storage rows name
    keys the code really writes, only to sessionStorage, and hands to nothing that sends.
  */
  it("/privacy and /subprocessors state what Vercel Web Analytics receives, in the approved words", () => {
    const privacy = withoutComments(read("app/privacy/page.tsx"));
    // GX-03 (founder, 2026-11-09): page views are cookieless, run before a choice and stop at a refusal.
    expect(privacy).toContain("Vercel Web Analytics, run by our hosting provider, counts page views on public marketing pages without cookies or storage on your device. It stops if you decline analytics. With your permission it also counts the same selected interactions. It receives the page address without query parameters, the referring address, your browser, operating system and device type, and an approximate location derived from the request. Vercel tells visits apart with a hash of the request that it discards after 24 hours. We do not send document contents, filenames, questions, account identifiers or workspace events to Vercel Web Analytics.");
    expect(privacy).not.toContain("Our separate Vercel website analytics uses no analytics cookies.");
    expect(privacy).toContain('"Counts page views on public marketing pages unless you decline analytics, and selected clicks only after you allow it. Sets no cookie and stores nothing on your device",');
    expect(withoutComments(read("app/subprocessors/page.tsx"))).toContain('["Vercel", "Website and serverless application hosting, and cookieless website analytics", "Requests, operational logs, application metadata, public-page views unless a visitor declines analytics, and selected interactions with analytics consent (no workspace events)",');
  });

  it("/privacy states the MCP connector key, what is sent to the external AI host, and whose terms govern it", () => {
    const privacy = withoutComments(read("app/privacy/page.tsx"));
    expect(privacy).toContain("<h2>MCP and external AI host connectors</h2>");
    // (1) a connection creates a revocable key, visible and revocable under Workspace › Developers
    expect(privacy).toContain("creates an access key for that client, in the form tvnl_mcp_…");
    expect(privacy).toContain("under Workspace › Developers, where you can revoke it at any time");
    // (2) read-only tool results are transmitted to the host the user chose
    expect(privacy).toContain("The connector can only read.");
    expect(privacy).toContain("is transmitted to the external AI host you connected");
    // (3) the host provider's terms and privacy policy govern its processing
    expect(privacy).toContain("governed by its provider&apos;s terms and privacy policy, not by this notice");
    // No claim the code does not back: a connector key is revoked or replaced, not rotated.
    expect(privacy).not.toMatch(/rotat/i);
    // (4) what is received from the host, why and for how long, with no period the code does not apply
    expect(privacy).toContain("<h3>What we receive from the AI host</h3>");
    expect(privacy).toContain("does not write your question or search text to our database or application logs");
    expect(privacy).toContain("which works for 15 minutes");
    expect(privacy).toContain("An access key works for 1 hour and is stored only as a hash.");
    expect(privacy).toContain("up to 30 days from its last use");
    expect(privacy).not.toContain("90 days");
    // (5) the search models are where the code sends them (lib/retrieval-runtime-config.ts)
    expect(read("lib/retrieval-runtime-config.ts")).toContain('RETRIEVAL_MODEL_PROVIDER = "cloudflare"');
    expect(privacy).toContain("search models that TAVONEL runs on Cloudflare Workers AI");
    expect(privacy).not.toMatch(/RunPod also runs the search models/);
  });

  it("/privacy and /subprocessors do not say a native text source is rasterized or read by OCR", () => {
    // The code fact: these formats go to /v1/sanitize-text, which renders no PDF.
    expect(nativeTextIntakeFormats).toEqual(["md", "txt", "csv", "json"]);
    for (const path of ["app/privacy/page.tsx", "app/subprocessors/page.tsx"]) {
      const copy = withoutComments(read(path));
      expect(copy, path).toContain("MD, TXT, CSV and JSON");
      expect(copy, path).not.toMatch(/rasterizes and scans every source/);
    }
  });

  it("/privacy states what happens to an optional source display name", () => {
    const privacy = withoutComments(read("app/privacy/page.tsx"));
    expect(privacy).toContain("<h2>Source file names</h2>");
    expect(privacy).toContain(`limited to ${DISPLAY_FILENAME_MAX} characters`);
    // Turning the web switch on makes "switched off today" false: change the notice in the same commit.
    expect(DISPLAY_FILENAME_SEND_ENABLED).toBe(false);
    expect(privacy).toContain("That is switched off today, and TAVONEL&apos;s other upload clients do not send it.");
    expect(read("app/subprocessors/page.tsx")).toContain("Where a source has a stored display name, those results include it");
    expect(privacy).toContain("A deletion request for the source removes the stored name at once");
  });

  it("/privacy lists only session-storage keys the code writes and never sends", () => {
    const privacy = withoutComments(read("app/privacy/page.tsx"));
    expect(privacy.split('"Ours, session storage",')).toHaveLength(3);
    for (const [key, constant, file] of [
      ["tavonel.funnel-log", "LOG_KEY", "lib/funnel-events.ts"],
      ["tavonel.first-touch.v1", "ATTRIBUTION_KEY", "lib/recipe-intent.ts"],
    ] as const) {
      const source = read(file);
      expect(privacy).toContain(`"${key}",`);
      expect(source).toContain(`const ${constant} = "${key}";`);
      // Every other use of the key is a sessionStorage read or write: nothing hands it to a request.
      const count = (needle: string) => source.split(needle).length - 1;
      const storage = count(`window.sessionStorage.getItem(${constant})`) + count(`window.sessionStorage.setItem(${constant},`);
      expect(storage, `${constant} is read and written`).toBe(2);
      expect(count(constant), `${constant}: its declaration and sessionStorage calls only`).toBe(storage + 1);
    }
    // The first-touch record leaves lib/recipe-intent.ts once, to /login, which discards it.
    const login = read("app/login/login-client.tsx");
    expect(login.split("rememberFirstTouch(")).toHaveLength(2);
    expect(login).toMatch(/^\s*rememberFirstTouch\(window\.location\.search\);\r?$/m);
    expect(login).not.toContain("readFirstTouch");
  });

  it("/refunds pauses renewal on unavailability in both templates and promises no automatic refund", () => {
    const refunds = withoutComments(read("app/refunds/page.tsx"));
    expect(refunds.match(/paused rather than charged/g)).toHaveLength(2);
    expect(refunds).toContain("Paddle may charge immediately when a subscription resumes");
    expect(refunds.match(/does not by itself\s+refund a completed payment/g)).toHaveLength(2);
  });
});

/*
  WO-SUBPROC-1. /subprocessors names every provider the code can send customer data to.

  Every external origin written in the Foundation's runtime code, the CDR worker and the OCR workers is either a row
  on the page or carries a reason it receives no customer data. A new provider module therefore
  fails here until someone decides which it is. Origins read only from environment variables (the
  OCR and retrieval endpoints, the OAuth secret broker, the operations alert webhook) are invisible
  to this scan; the first two sit under RunPod hosts that are literal elsewhere in the code.
*/
const NOT_A_PROCESSOR = "link, public source or own domain: no customer data is sent";
const ORIGIN_OWNERS: ReadonlyArray<readonly [suffix: string, owner: string]> = [
  ["supabase.co", "Supabase"],
  ["vercel.app", "Vercel"],
  ["r2.cloudflarestorage.com", "Cloudflare"],
  ["a.run.app", "Google Cloud"],
  ["sts.googleapis.com", "Google Cloud"],
  ["iamcredentials.googleapis.com", "Google Cloud"],
  ["api.runpod.ai", "RunPod"],
  ["api.runpod.io", "RunPod"],
  ["api.mistral.ai", "Mistral AI"],
  ["api.anthropic.com", "Anthropic"],
  ["paddle.com", "Paddle"],
  ["api.resend.com", "Resend"],
  // Read from SENTRY_DSN only (lib/sentry-server.ts writes no host), so see ENV_ONLY_OWNERS below.
  ["sentry.io", "Sentry"],
  ["accounts.google.com", "Google"],
  ["oauth2.googleapis.com", "Google"],
  ["google-analytics.com", "Google"],
  ["googletagmanager.com", "Google"],
  ["www.googleapis.com", "Google Drive"],
  ["clarity.ms", "Microsoft"],
  ["dropboxapi.com", "Dropbox"],
  ["dropbox.com", "Dropbox"],
  ["graph.microsoft.com", "Microsoft OneDrive and SharePoint"],
  ["login.microsoftonline.com", "Microsoft OneDrive and SharePoint"],
  // Model weights a worker downloads; nothing of a customer's is uploaded.
  ["www.modelscope.cn", NOT_A_PROCESSOR],
  // Documentation links the Connect host-setup builders print as sources: a person opens them, no customer data is sent to them.
  ...["cursor.com", "claude.com", "claude.ai", "help.openai.com", "learn.chatgpt.com"].map((host) => [host, NOT_A_PROCESSOR] as const),
  ...["tavonel.com", "schema.org", "w3.org", "rfc-editor.org", "csrc.nist.gov", "arxiv.org", "doi.org", "github.com",
    "huggingface.co", "surgehq.ai", "modelcontextprotocol.io", "developers.openai.com", "gutenberg.org", "sec.gov", "census.gov",
    "eia.gov", "fhfa.gov", "nasa.gov"].map((suffix) => [suffix, NOT_A_PROCESSOR] as const),
  // TAVONEL's own public profiles, named in the sameAs of the site-wide JSON-LD (app/layout.tsx); nothing is sent to them.
  ...["x.com", "threads.com", "npmjs.com"].map((suffix) => [suffix, NOT_A_PROCESSOR] as const),
  // Public benchmark citation links on /benchmarks only: a visitor opens them, no customer data is sent to them.
  ...["hindsight.ai", "honcho.dev", "supermemory.ai", "getzep.com"].map((suffix) => [suffix, NOT_A_PROCESSOR] as const),
  // Vendor documentation the NotebookLM comparison cites (s56): a visitor opens it, no customer data is sent to it.
  ...["support.google.com", "docs.cloud.google.com"].map((host) => [host, NOT_A_PROCESSOR] as const),
  // Vendor articles the failure guides cite (s56): a visitor opens them, no customer data is sent to them.
  ...["extend.ai", "reducto.ai", "llamaindex.ai"].map((suffix) => [suffix, NOT_A_PROCESSOR] as const),
  // The paper the AI ontology guide cites (s56): a visitor opens it, no customer data is sent to it.
  ["aclanthology.org", NOT_A_PROCESSOR],
  // Pages the Mem0 and Zep comparisons cite (s56): a visitor opens them, no customer data is sent to them.
  ...["mem0.ai", "caura.ai"].map((suffix) => [suffix, NOT_A_PROCESSOR] as const),
];
// Rows kept while a deployed build can still reach a provider the code no longer names. Delete with the row.
const WITHDRAWING: ReadonlySet<string> = new Set(["OpenGateway"]);
// Providers whose host is configured by environment variable and never typed in the code, so the scan below cannot see them.
const ENV_ONLY_OWNERS: ReadonlySet<string> = new Set(["Sentry"]);
const ownerOf = (host: string) =>
  ORIGIN_OWNERS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`))?.[1] ?? null;

function runtimeOrigins(): Map<string, string> {
  const repo = resolve(import.meta.dirname, "..", "..");
  const roots = ["nextjs/app", "nextjs/lib", "nextjs/components", "nextjs/middleware.ts",
    "quarantine-sidecar/foundation-cdr-worker/src", "quarantine-sidecar/foundation-cdr-worker/wrangler.jsonc", "workers"];
  const files = roots.flatMap((root) => {
    const path = join(repo, root);
    return statSync(path).isFile() ? [path] : readdirSync(path, { recursive: true }).map((name) => join(path, String(name)));
  }).filter((file) => /\.(ts|tsx|mjs|js|jsonc|py)$/.test(file) && !/\.(test|spec)\.|[\\/](__tests__|node_modules)[\\/]/.test(file)
    // Python tests sit in tests/ or are named test_*.py.
    && !/[\\/](tests[\\/].*|test_[^\\/]*)\.py$/.test(file));
  const hosts = new Map<string, string>();
  for (const file of files) {
    for (const match of readFileSync(file, "utf8").matchAll(/https?:\/\/([a-z0-9*.-]+\.[a-z]{2,})/gi)) {
      const host = match[1].toLowerCase().replace(/^\*\./, "");
      if (/(^|\.)(localhost|example\.(com|org|net)|[a-z0-9-]+\.(test|invalid|example|local))$/.test(host)) continue;
      if (!hosts.has(host)) hosts.set(host, file.slice(repo.length + 1));
    }
  }
  return hosts;
}

describe("/subprocessors names every provider the code can send customer data to", () => {
  const html = renderToStaticMarkup(SubprocessorsPage());
  const rows = [...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map((match) => match[1].replace(/&amp;/g, "&"));

  it("lists exactly the providers the code reaches, once each", () => {
    const owners = new Set(ORIGIN_OWNERS.map(([, owner]) => owner).filter((owner) => owner !== NOT_A_PROCESSOR));
    expect(new Set(rows).size).toBe(rows.length);
    expect([...rows].sort()).toEqual([...owners, ...WITHDRAWING].sort());
  });

  it("finds no external origin in the runtime code without an owner", () => {
    const origins = runtimeOrigins();
    expect(origins.size, "the scan must see the code it guards").toBeGreaterThan(20);
    expect(origins.has("api.resend.com") && origins.has("cohlugjzf0dk9i.api.runpod.ai")).toBe(true);
    expect(origins.get("api.mistral.ai"), "the scan must reach the worker tree").toBeDefined();
    expect(origins.has("apis.opengateway.ai"), "no runtime code may name the withdrawn provider").toBe(false);
    const unowned = [...origins].filter(([host]) => ownerOf(host) === null).map(([host, file]) => `${host} (${file})`);
    expect(unowned, "add a /subprocessors row, or a reason it receives no customer data").toEqual([]);
    // And no row survives the code that reached it.
    const reached = new Set([...origins.keys()].map(ownerOf));
    expect(rows.filter((row) => !reached.has(row) && !ENV_ONLY_OWNERS.has(row) && !WITHDRAWING.has(row))).toEqual([]);
  });

  it("does not let a new provider pass as a known one", () => {
    for (const host of ["api.openai.com", "api.anthropic.com.attacker.net", "generativelanguage.googleapis.com", "o123.ingest.notsentry.example.net",
      "notsentry.io", "notpaddle.com", "apis.opengateway.ai.attacker.net", "runpod.ai.attacker.net"]) {
      expect(ownerOf(host), host).toBeNull();
    }
  });

  it("says page-image reading is off by default and sends nothing today", () => {
    expect(html).toContain("Off by default. No page image is sent today.");
    expect(html).toContain("page-image reading for Ask answers is off by default and sends nothing today");
    expect(html).toContain("the 30-day notice above applies before it is turned on for customer data");
  });

  // DeepInfra is described ahead of any code. Wiring it in must move it into PROCESSORS and drop this wording.
  it("keeps DeepInfra marked as planned and out of the processor rows", () => {
    expect(rows).not.toContain("DeepInfra");
    expect(html).toContain("DeepInfra is not a subprocessor of TAVONEL today and receives no data.");
    expect(html).toContain("switched off by default until TAVONEL approves a pilot and confirms a data processing agreement");
    expect(withoutComments(read("app/privacy/page.tsx"))).toContain("It receives no data today.");
    expect([...runtimeOrigins().keys()].filter((host) => host.includes("deepinfra"))).toEqual([]);
  });

  it("separates the services a customer connects from the ones TAVONEL chose", () => {
    const copy = withoutComments(read("app/subprocessors/page.tsx"));
    expect(copy).toContain("<h2>Services you connect yourself</h2>");
    expect(copy).toContain("TAVONEL asks for read-only access and never changes anything in your account.");
    expect(copy).toContain("lastUpdated={SUBPROCESSORS_LAST_UPDATED}");
    // The scopes the page calls read-only are the ones the authorization request carries.
    const scopes = read("lib/connector-oauth.ts");
    for (const scope of ["drive.readonly", "files.content.read", "Files.Read.All", "Sites.Read.All"]) expect(scopes).toContain(scope);
    expect(scopes).not.toMatch(/auth\/drive"|files\.content\.write|Files\.ReadWrite/);
  });
});
