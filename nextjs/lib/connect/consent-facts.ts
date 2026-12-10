/*
  WO-CN-00 review fix (tier A, B1-B3): the fact each consent sentence relies on. Pure data, no import.

  "built" = a fact in the repository today (a policy document, a public page, a route). "committed" = a decision in
  ADR-0013 that a later work order must deliver; the sentence is not true until that work order lands, and the
  Bridge must not show it before. consent.test.ts fails for a sentence with no binding, for a binding that names no
  sentence, and for a binding whose cited line no longer contains its fragment. Paths are relative to the repository root.
*/

export type ConsentFactBinding = {
  readonly kind: "built" | "committed";
  readonly file: string;
  readonly line: number;
  /** Text that must appear on that line. */
  readonly contains: string;
};

export const CONSENT_FACTS: Readonly<Record<string, readonly ConsentFactBinding[]>> = {
  "BRIDGE_LOGIN_CONSENT.device": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "scoped, revocable, audited grant lets the customer's agent push approved items" },
  ],
  "BRIDGE_LOGIN_CONSENT.canDo": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "scoped, revocable, audited grant lets the customer's agent push approved items" },
  ],
  "BRIDGE_LOGIN_CONSENT.cannotDo": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 65, contains: "No tool" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 60, contains: "signed-in session (`recordedBy" },
  ],
  "ROUTE_CONSENT.approve.person": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 60, contains: "signed-in session (`recordedBy" },
  ],
  "BRIDGE_LOGIN_CONSENT.agentSees": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "The agent sees aggregates only." },
  ],
  "SHARE_WITH_AGENT_CONSENT.aggregates": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "The agent sees aggregates only." },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "two separate, revocable opt-ins" },
  ],
  "BRIDGE_LOGIN_CONSENT.limits": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 30, contains: "server-enforced envelope" },
  ],
  "ROUTE_CONSENT.approve.limits": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 30, contains: "server-enforced envelope" },
  ],
  "ROUTE_CONSENT.approve.sends": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 30, contains: "server-enforced envelope" },
  ],
  "BRIDGE_LOGIN_CONSENT.disconnect": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "scoped, revocable, audited grant" },
  ],
  "QUOTE_CONSENT.sends": [
    { kind: "built", file: "nextjs/lib/intake-approval.ts", line: 95, contains: "typeof entry.originalFilename !== \"string\"" },
    { kind: "built", file: "nextjs/app/api/v1/uploads/quote/route.ts", line: 107, contains: "const qualified = validateQualifiedDocumentInput({ originalFilename: entry.originalFilename" },
    { kind: "built", file: "shared/qualifiedDocumentInputs.ts", line: 131, contains: "lowerFilename.endsWith(extension)" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 73, contains: "The quote step sends a neutral name, never the real one." },
    { kind: "built", file: "nextjs/lib/intake-approval.ts", line: 96, contains: "typeof entry.contentSha256 !== \"string\"" },
    { kind: "built", file: "nextjs/lib/intake-approval.ts", line: 97, contains: "typeof entry.byteLength !== \"number\"" },
    { kind: "built", file: "nextjs/lib/intake-approval.ts", line: 98, contains: "typeof entry.mimeType !== \"string\"" },
    { kind: "built", file: "nextjs/lib/intake-approval.ts", line: 99, contains: "(claimedPages !== null && (typeof claimedPages" },
    { kind: "built", file: "nextjs/bridge/quote.py", line: 187, contains: "\"originalFilename\": neutral_name(number" },
  ],
  "QUOTE_CONSENT.names": [
    { kind: "built", file: "nextjs/bridge/quote.py", line: 187, contains: "\"originalFilename\": neutral_name(number" },
    { kind: "built", file: "nextjs/bridge/transfer.py", line: 661, contains: "return real if 0 < len(real)" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 73, contains: "The quote step sends a neutral name, never the real one." },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 75, contains: "approves the plan and only if they chose to share names" },
  ],
  "QUOTE_CONSENT.noContent": [
    { kind: "built", file: "nextjs/app/api/v1/uploads/quote/route.ts", line: 55, contains: "return refuse(\"METADATA_ONLY_ENDPOINT\", 415);" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "per-plan confirmation by default" },
  ],
  "ROUTE_CONSENT.cloud_native.when": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "per-plan confirmation by default" },
  ],
  "ROUTE_CONSENT.cloud_ocr.when": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "per-plan confirmation by default" },
  ],
  "ROUTE_CONSENT.moveToCloud.what": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 41, contains: "per-plan confirmation by default" },
  ],
  "QUOTE_CONSENT.advisory": [
    { kind: "built", file: "nextjs/app/api/v1/uploads/quote/route.ts", line: 44, contains: "Advisory only: this creates no hold." },
  ],
  "ROUTE_CONSENT.cloud_native.what": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 30, contains: "compile → review → active" },
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 64, contains: "[\"Cloudflare\", \"DNS, R2 object storage" },
  ],
  "ROUTE_CONSENT.cloud_ocr.what": [
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 64, contains: "[\"Cloudflare\", \"DNS, R2 object storage" },
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 67, contains: "[\"Mistral AI\", \"OCR: reads the sanitized page images" },
  ],
  "ROUTE_CONSENT.cloud.stored": [
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 64, contains: "[\"Cloudflare\", \"DNS, R2 object storage" },
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 65, contains: "[\"Google Cloud\", \"Content disarm and reconstruction" },
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 65, contains: "\"Seoul (asia-northeast3), set in the service configuration\"" },
  ],
  "ROUTE_CONSENT.cloud.search": [
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 66, contains: "[\"RunPod\", \"Scale-to-zero GPU OCR" },
  ],
  "ROUTE_CONSENT.cloud.region": [
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 66, contains: "[\"RunPod\", \"Scale-to-zero GPU OCR" },
    { kind: "built", file: "nextjs/app/subprocessors/page.tsx", line: 66, contains: "Not pinned. The endpoints are addressed by id and TAVONEL sets no region for them" },
    { kind: "built", file: "nextjs/public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md", line: 19, contains: "The service does not guarantee that all document processing remains in Korea." },
  ],
  "ROUTE_CONSENT.cloud.kept": [
    { kind: "built", file: "nextjs/app/privacy/page.tsx", line: 155, contains: "Data remains until workspace deletion, a verified deletion request, or a legal retention duty applies." },
  ],
  "ROUTE_CONSENT.cloud.protected": [
    { kind: "built", file: "nextjs/app/privacy/page.tsx", line: 155, contains: "A source is written once under a content hash" },
    { kind: "built", file: "nextjs/public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md", line: 39, contains: "during which the storage provider refuses their removal" },
  ],
  "ROUTE_CONSENT.cloud.delete": [
    { kind: "built", file: "nextjs/app/privacy/page.tsx", line: 177, contains: "A workspace owner or administrator can request" },
    { kind: "built", file: "nextjs/public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md", line: 39, contains: "makes affected material eligible for physical purge" },
  ],
  "ROUTE_CONSENT.cloud.training": [
    { kind: "built", file: "nextjs/public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md", line: 13, contains: "does not use customer document contents to train shared models" },
  ],
  "ROUTE_CONSENT.cloud.providers": [
    { kind: "built", file: "nextjs/public/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md", line: 19, contains: "published at https://tavonel.com/subprocessors" },
  ],
  "ROUTE_CONSENT.local_native.what": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
  ],
  "ROUTE_CONSENT.local_native.later": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
  ],
  "ROUTE_CONSENT.local_only.what": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 43, contains: "`local_only` is an explicit grant property" },
  ],
  "ROUTE_CONSENT.local_only.skipped": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
  ],
  "ROUTE_CONSENT.local_only.offer": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
  ],
  "ROUTE_CONSENT.approve.stays": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 33, contains: "Local build is one route, not the lesser one" },
  ],
  "ROUTE_CONSENT.moveToCloud.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 43, contains: "`local_only` is an explicit grant property" },
  ],
  "ROUTE_CONSENT.local_only.aiApp": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "host model is itself a data recipient" },
  ],
  "SHARE_WITH_AGENT_CONSENT.names": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "host model is itself a data recipient" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "two separate, revocable opt-ins" },
  ],
  "SHARE_WITH_AGENT_CONSENT.redacted_content": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "host model is itself a data recipient" },
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "two separate, revocable opt-ins" },
  ],
  "SHARE_WITH_AGENT_CONSENT.change": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 28, contains: "two separate, revocable opt-ins" },
  ],
  "ROUTE_CONSENT.approve.stop": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 67, contains: "A person can pause or cancel the rest of a transfer at any time" },
  ],
  "CONTRIBUTION_CONSENT.private.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "private contribution (no reuse, deletion on request)" },
  ],
  "CONTRIBUTION_CONSENT.private.what": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "private contribution (no reuse, deletion on request)" },
  ],
  "CONTRIBUTION_CONSENT.private.reuse": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "private contribution (no reuse, deletion on request)" },
  ],
  "CONTRIBUTION_CONSENT.private.delete": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "private contribution (no reuse, deletion on request)" },
  ],
  "CONTRIBUTION_CONSENT.private.label": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 42, contains: "labelled `LOCAL_UNVERIFIED`" },
  ],
  "CONTRIBUTION_CONSENT.catalog.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.grant": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.covers": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.withdraw": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.rights": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.review": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.noTraining": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "CONTRIBUTION_CONSENT.catalog.trainingBox": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 47, contains: "catalog publication (non-exclusive, revocable for future distribution" },
  ],
  "ROUTE_CONSENT.cloud_native.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 55, contains: "The route kinds are" },
  ],
  "ROUTE_CONSENT.cloud_ocr.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 55, contains: "The route kinds are" },
  ],
  "ROUTE_CONSENT.local_native.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 43, contains: "`local_only` is an explicit grant property" },
  ],
  "ROUTE_CONSENT.local_only.heading": [
    { kind: "committed", file: "docs/adr/0013-connect-world-lifecycle.md", line: 43, contains: "`local_only` is an explicit grant property" },
  ],
};

/*
  Facts the consent text cannot yet rest on, kept where a test can see them so they are not forgotten. Each entry names the
  sentences it affects. Close one by moving its evidence into CONSENT_FACTS and deleting it here, in the same commit as the
  sentence change; consent.test.ts pins this list.
*/
export type OpenFact = { readonly id: string; readonly question: string; readonly affects: readonly string[]; readonly owner: string };

export const OPEN_FACTS: readonly OpenFact[] = [
  {
    id: "cloud-native-compile-location",
    question:
      "Where the cloud-native compile runs, and whether any provider beyond Cloudflare, Google Cloud and RunPod sees the text during compile, is not stated in the processing addendum, the privacy notice or the subprocessors page. The sentence says only that the files are compiled there.",
    affects: ["ROUTE_CONSENT.cloud_native.what"],
    owner: "lead / privacy owner",
  },
  {
    id: "stored-document-name-when-names-not-shared",
    question:
      "When the person does not share names, which name does the stored document carry? Bridge-lite (WO-CN-24) sends the neutral name as originalFilename at the upload capability unless names are shared, but where the server persists that field, and which name the Library then shows, was not verified. The quote route needs no change: it accepts a neutral name.",
    affects: ["QUOTE_CONSENT.names"],
    owner: "WO-CN-06 / WO-CN-07",
  },
];
