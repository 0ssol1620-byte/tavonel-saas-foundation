import { createHash } from "node:crypto";
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isShardablePlan } from './run-repair-check.mjs';

const sha = value => /^[0-9a-f]{40}$/i.test(value ?? '');
export const AUDITED_REPAIR_ANCHOR_SHA = '6401c3524b5294f3a395acede35e4632eb89c0fb';
export const TESTED_FULL_PASS_SHA = '6401c3524b5294f3a395acede35e4632eb89c0fb';
const pendingFullDebt = ['PR-base full CI', 'PR-base full Launch QA', 'Lighthouse', 'full release build and exact Foundation/Core pair'];
const databaseBaselineEvidence = {
  runId: 37172599535,
  commit: '6401c3524b5294f3a395acede35e4632eb89c0fb',
  pullRequestBaseSha: '7a7b4fed9e7d45ec596057f7f1cc5d0672465326',
  conclusion: 'success',
  pgTapPassedPerRun: 1333,
  pgTapRuns: 2,
  latestMigrationReplayed: false,
  latestMigrationReplayEvidence: 'not replayed by the recorded replay list',
};
const pairedPublicUiCandidatePaths = [
  'app/chrome-v2.css',
  'app/landing-v2.css',
  'app/paper-product.css',
  'components/landing-v2/hero-film-disclosure.tsx',
  'components/landing-v2/hero-film.tsx',
  'components/landing-v2/landing-page.tsx',
  'e2e/landing-hero-film-loading.spec.ts',
  'e2e/launch-qa-mobile-nav.spec.ts',
  'e2e/site-nav.spec.ts',
  'lib/one-path-contract.test.ts',
  'lib/site-nav-model.test.ts',
  'lib/site-navigation.ts',
].sort();
const baselineVitest = [
  'lib/docs-content.test.ts', 'lib/docs-highlight.test.ts', 'lib/docs-navigation.test.ts',
  'lib/retrieval-docs-parity.test.ts', 'lib/openapi-compile-jobs.test.ts',
  'lib/openapi-completeness.test.ts', 'lib/openapi-contract.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/openapi-routes.test.ts',
  'lib/route-classification.test.ts', 'lib/production-route-surface.test.ts',
];
const baselineAuth = ['lib/connector-contract.test.ts', 'lib/connector-oauth-route.test.ts'];
export const SHARED_AUTH_BILLING_UNIT_TESTS = Object.freeze(['lib/durable-compile-orchestration.test.ts', 'lib/job-worker-route.test.ts']);
const docsContractTests = [
  'lib/docs-content.test.ts', 'lib/docs-highlight.test.ts', 'lib/docs-navigation.test.ts',
  'lib/retrieval-docs-parity.test.ts', 'lib/openapi-compile-jobs.test.ts',
  'lib/openapi-completeness.test.ts', 'lib/openapi-contract.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/openapi-routes.test.ts',
  'lib/developer-distribution.test.ts',
];
export const DOCS_PRICING_PREDECESSOR_SHA = '333688f096b2df59254e210b92d9491c7db6ac12';
export const DOCS_PRICING_FEATURE_PATHS = Object.freeze([
  'app/docs/page.tsx',
  'app/docs/[section]/page.tsx',
  'app/product-polish.css',
  'app/paper-product.css',
  'lib/docs-navigation.test.ts',
  'e2e/docs-reading-layout.spec.ts',
]);
const DOCS_PRICING_TRIGGER_PATHS = Object.freeze([
  'app/docs/page.tsx',
  'app/docs/[section]/page.tsx',
  'app/product-polish.css',
  'lib/docs-navigation.test.ts',
  'e2e/docs-reading-layout.spec.ts',
]);
const docsPricingBlobs = Object.freeze({
  'app/docs/page.tsx': { anchor: 'd4951fe8fab06a8fba30828e7e0d5a676bd9d07b', predecessor: 'd4951fe8fab06a8fba30828e7e0d5a676bd9d07b', candidate: '1dfcd722cdb72d9ac669677755c1a10cdd4694e5' },
  'app/docs/[section]/page.tsx': { anchor: '07d4543f24b06c410b8a13147c146a1c35d0033c', predecessor: '07d4543f24b06c410b8a13147c146a1c35d0033c', candidate: '39bd1adc6b57e00750d5a5ae7e3def42a1b3fda3' },
  'app/product-polish.css': { anchor: '645a73854ebd49d79f1b368d18ac62d424827efd', predecessor: '645a73854ebd49d79f1b368d18ac62d424827efd', candidate: '4d366bc7c5dc1740b997a228f16fe93c774f806c' },
  'app/paper-product.css': { anchor: 'ea81aa1a36afa673e905b8c9fd78fc58abc007fa', predecessor: '2191de5c2179e601c97154886534d8786e4ad405', candidate: '8d88c4fe255e984ac3336d7d5d19ff71151013c5' },
  'lib/docs-navigation.test.ts': { anchor: '27a19c495f128e42e802ea3fce13f00182c76726', predecessor: '27a19c495f128e42e802ea3fce13f00182c76726', candidate: '4b1bdbcd38336166528680b01e9f5477ca9132e8' },
  'e2e/docs-reading-layout.spec.ts': { anchor: 'ebe6a1e6ba37df99cc8139811c82584ed206a085', predecessor: 'ebe6a1e6ba37df99cc8139811c82584ed206a085', candidate: '7532c5a0d2b91f88f232ebcb80942c463742e2f5' },
});
// Final UI byte review and blob identities were supplied by the sole publishing root.
export const PUBLIC_EDITORIAL_PREDECESSOR_SHA = 'b1a69fc631ad381bd386a57f44aee2668b71a03d';
export const PUBLIC_EDITORIAL_SOURCE_BLOBS = Object.freeze({
  'app/chrome-v2.css': { predecessor: '3064d38ea14fd38bae953f72962ea2e79676e397', candidate: 'cc985994332d4b3b87a6fba5536322a3c67e97e4' },
  'app/docs/[section]/page.tsx': { predecessor: '39bd1adc6b57e00750d5a5ae7e3def42a1b3fda3', candidate: '0c79313a2cb99c63216dd51b6a5666f131444c2a' },
  'app/paper-product.css': { predecessor: '8d88c4fe255e984ac3336d7d5d19ff71151013c5', candidate: '71906f6260f209a4ac9883eb2844152762a5c2f2' },
  'components/docs/docs-toc.module.css': { predecessor: '595710a0c0b1136a3d1e3fb070cb798856e920b6', candidate: 'af1a86bea2ca75fb507722da7117335146f5fd18' },
  'components/landing-v2/landing-page.tsx': { predecessor: '35e91026f4444344a8011fe1bdf6a0a86c9553f2', candidate: '8eaad4eb13e76db17212130ccb9aefb6dcb7ea5a' },
  'components/mobile-primary-nav.tsx': { predecessor: '343da016d6e09c029dc24d019fa815d7fbedcc5b', candidate: '83fcb4cdd914b234dc51810051625dbbbf2e5705' },
  'components/pricing-page-client.tsx': { predecessor: 'eae460faaeee5c60966649c4124f631d0a0ffc1e', candidate: '146bc7154c8232f9a007f8638b0433f938268bb2' },
  'components/site-nav/desktop-primary-nav.tsx': { predecessor: 'ac8a85162913ccb7767077e660061771dc6598ce', candidate: '64a4196d57928460c1f6b40d62301a8e8df8f0c1' },
  'e2e/docs-reading-layout.spec.ts': { predecessor: '7532c5a0d2b91f88f232ebcb80942c463742e2f5', candidate: '43201c2258f36f68276883d526d22a0f13ca4941' },
  'e2e/landing-hero-mobile.spec.ts': { predecessor: 'd65421b0f2d0ff48bd5e3970388a9533562fd372', candidate: 'd60161508e446da423f35d00f81db5c45fb81e94' },
  'e2e/launch-qa-mobile-nav.spec.ts': { predecessor: 'ddc06f582de18fe14c2a52afd304a77721f1d004', candidate: 'fac602ce962b9daacf2c77b68d3823fe0cda7607' },
  'e2e/site-nav.spec.ts': { predecessor: '62ce6cfc6ba143b53eee2dd681956aba2fb4723c', candidate: 'da9c1b9b0750316f77f95fea1e875c89b90bd51d' },
  'lib/landing-v2-page.test.ts': { predecessor: '6b5f9f7e0c4f83fab07e023168d1ebeda31d7927', candidate: '0af2bc1b354cb6da5399e456d1d6c31f6adad9ec' },
  'lib/site-nav-model.test.ts': { predecessor: 'c9a62c98d6fae1b83a0c547224c137adc09213aa', candidate: 'dbbb591e363b75134eeef5fac892207dc9a747ca' },
  'lib/site-navigation.ts': { predecessor: 'c317e064948acf28e1c144cb93f1048623e44b2b', candidate: '4e0b2623c8149117b403fb43190fb3c3a856d97a' },
});
export const PUBLIC_EDITORIAL_FEATURE_PATHS = Object.freeze(Object.keys(PUBLIC_EDITORIAL_SOURCE_BLOBS).sort());
const PUBLIC_EDITORIAL_TRIGGER_PATHS = Object.freeze([
  'components/docs/docs-toc.module.css',
  'components/mobile-primary-nav.tsx',
  'components/pricing-page-client.tsx',
  'components/site-nav/desktop-primary-nav.tsx',
]);
const publicEditorialUnitTests = ['lib/docs-navigation.test.ts', 'lib/landing-v2-page.test.ts', 'lib/site-nav-model.test.ts'];
const publicEditorialBrowserTests = [
  'e2e/docs-reading-layout.spec.ts', 'e2e/landing-hero-mobile.spec.ts',
  'e2e/launch-qa-mobile-nav.spec.ts', 'e2e/site-nav.spec.ts',
];

// Root-reviewed legacy browser corrections; production UI and its existing bindings are unchanged.
export const LEGACY_PUBLIC_BROWSER_PREDECESSOR_SHA = 'e9bd49461fcb790d8110584551c16474ce387fa0';
export const LEGACY_PUBLIC_BROWSER_BLOBS = Object.freeze({
  'e2e/mobile-landing.spec.ts': { predecessor: '28460e5e01cc53f244be593254b4df6241d40857', candidate: '1ca9dd75cc6fa806ab853d9a25c3ab9f5bb8777e' },
  'e2e/site-chrome-v2.spec.ts': { predecessor: 'e6e82af9586c1916a472f0c519d4924682853a61', candidate: 'ba3c2da0b9acba965658768beec680f1673c079d' },
});
export const LEGACY_PUBLIC_BROWSER_PATHS = Object.freeze(Object.keys(LEGACY_PUBLIC_BROWSER_BLOBS).sort());

// Persisted-OCR storage safety only; no read-proof SQL or settlement producer admission.
export const PERSISTED_OCR_SAFETY_PREDECESSOR_SHA = 'e9bd49461fcb790d8110584551c16474ce387fa0';
export const PERSISTED_OCR_SAFETY_BLOBS = Object.freeze({
  'quarantine-sidecar/foundation-cdr-worker/src/ocr.ts': { predecessor: 'b39d1a08978df8d9a8f4ae8730926c7ad6cc62a6', candidate: '213c2f9803affc5748377bf95c77c108874b9f0d' },
  'quarantine-sidecar/foundation-cdr-worker/src/ocr.test.ts': { predecessor: '6276ebb6f4a555c22ad67e2f825bc2599648280f', candidate: '6352e2d99f91e819063573a7ebc90b1894fbe4d9' },
  'quarantine-sidecar/foundation-cdr-worker/src/sanitize.ts': { predecessor: '151286bc74107bea316e1fc026e20258deeb7ef9', candidate: 'e12fac0d6f0c5e1a7cdcda002ca8124b24852934' },
  'quarantine-sidecar/foundation-cdr-worker/src/sanitize.test.ts': { predecessor: '35e0236299cff5fca045ff9d8fcfdf86bc4d53a8', candidate: 'db46bbe1e86834c834f7cd84e0c45b4ff4bcbe9d' },
});
export const PERSISTED_OCR_SAFETY_PATHS = Object.freeze(Object.keys(PERSISTED_OCR_SAFETY_BLOBS).sort());

export const WORKSPACE_INTAKE_LAYOUT_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e';
export const WORKSPACE_INTAKE_LAYOUT_BLOBS = Object.freeze({
  "app/workspace-no1.css": {
    "predecessor": "edee167dffaf655caac4bdf920de0600489364d4",
    "candidate": "6ed67aece36305aeab741d036306016e627aacb0"
  },
  "e2e/workspace-intake-layout.spec.ts": {
    "predecessor": null,
    "candidate": "a8fe356d750250e1dffca97fab39126a678ba029"
  },
  "e2e/workspace-intake-triage.spec.ts": {
    "predecessor": "108b6e76c78574c64b3ebbf4cb2035ee14df7f34",
    "candidate": "0d24a1c185cb05f931aa61413e8eb6da604c7113"
  },
  "lib/intake-triage-layout.test.ts": {
    "predecessor": null,
    "candidate": "c533f7e61aaf4fb0aed7524fd5960581bdb7e8c4"
  }
});
export const WORKSPACE_INTAKE_LAYOUT_PATHS = Object.freeze(Object.keys(WORKSPACE_INTAKE_LAYOUT_BLOBS).sort());
const WORKSPACE_INTAKE_LAYOUT_TRIGGER_PATHS = Object.freeze(WORKSPACE_INTAKE_LAYOUT_PATHS.filter(path => path !== 'e2e/workspace-intake-triage.spec.ts'));
export const WORKSPACE_INTAKE_LAYOUT_BROWSER_FILE = 'e2e/workspace-intake-layout.spec.ts';
export const WORKSPACE_INTAKE_LAYOUT_UNIT_FILES = Object.freeze([
  'lib/intake-triage-layout.test.ts', 'lib/workspace-mobile-layout.test.ts', 'lib/workspace-intake.test.ts',
  'components/intake-triage-review.interaction.test.ts', 'components/intake-triage-review.test.tsx',
]);

// Exact draft producer admission only; live read-proof flags and release qualification are unchanged.
export const COMPLETED_READ_PRODUCER_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e';
export const COMPLETED_READ_PRODUCER_BLOBS = Object.freeze({
  "app/api/internal/billing/settle/route.ts": {
    "predecessor": "2b9482138ced2ab3f5d74e2114d3c80e906ad2d4",
    "candidate": "c28f52cf308a8f710fa8b36cc152fec7822d59c8"
  },
  "lib/api-error-codes.test.ts": {
    "predecessor": "fb90f50debb93c711b9221fe62795c6fae64717d",
    "candidate": "3ef4e339b5e5af6dec8cc35b88a33286a993de53"
  },
  "lib/api-error-codes.ts": {
    "predecessor": "c90c780fc1ef92edb6c1219072bae52b70c95701",
    "candidate": "d0176d03d13a77fededa51934b5b424f42f464fb"
  },
  "lib/completed-read-proof.test.ts": {
    "predecessor": null,
    "candidate": "d42dea32eecf1a5acf538d7d0e87ee0721f83387"
  },
  "lib/completed-read-proof.ts": {
    "predecessor": null,
    "candidate": "8d5d62808ee6230072f359fe3e363e8d1c4cc6ee"
  },
  "lib/settle-route.test.ts": {
    "predecessor": "12ac16062b03ceb610802b039a4aa31fb157e039",
    "candidate": "12e79edcffb48f66b31a7ad9e9df4d1adc6abb72"
  },
  "quarantine-sidecar/foundation-cdr-worker/package.json": {
    "predecessor": "27623f918991a17ddc309c94a43c48115100829e",
    "candidate": "ec993c4480d9022e2b4311663249648ff09c372e"
  },
  "quarantine-sidecar/foundation-cdr-worker/src/completed-read.test.ts": {
    "predecessor": null,
    "candidate": "c63531d46e12a817c567e00ee81a89b4aa706a9e"
  },
  "quarantine-sidecar/foundation-cdr-worker/src/index.ts": {
    "predecessor": "2f550323fd9b1a1afbaaec0f4601c12e2ff21fd8",
    "candidate": "07895d496c2510bcaca86ccf8f0305ee9ea4d1e6"
  },
  "quarantine-sidecar/foundation-cdr-worker/src/ocr.ts": {
    "predecessor": "213c2f9803affc5748377bf95c77c108874b9f0d",
    "candidate": "6048188b69a476e31e56d3132f478b14620230a3"
  },
  "quarantine-sidecar/foundation-cdr-worker/src/sanitize.ts": {
    "predecessor": "e12fac0d6f0c5e1a7cdcda002ca8124b24852934",
    "candidate": "c9805c4822ffa9e77de92b37dbb00cb63f5c604f"
  },
  "quarantine-sidecar/foundation-cdr-worker/src/settlement.ts": {
    "predecessor": "395b2b4d5ca2985e10562479e0c9a6763409f653",
    "candidate": "406fad13d8e7cacbc9401dea9cd96c1b36cd2a74"
  },
  "shared/completedReadReceipt.ts": {
    "predecessor": null,
    "candidate": "bab520000b177ee4cdfdc8c8f9dbde2a2d701b4e"
  },
  "supabase/drafts/migrations/20261005130000_foundation_completed_read_proof.sql": {
    "predecessor": null,
    "candidate": "563154f077e8a8f7e8a4fc03eea8bb9b3245ce2f"
  },
  "supabase/drafts/tests/foundation_completed_read_proof.sql": {
    "predecessor": null,
    "candidate": "9c143f743b4d960c6f5349ea6513b7375ecde058"
  }
});
export const COMPLETED_READ_PRODUCER_PATHS = Object.freeze(Object.keys(COMPLETED_READ_PRODUCER_BLOBS).sort());
const COMPLETED_READ_PRODUCER_TRIGGER_PATHS = Object.freeze(COMPLETED_READ_PRODUCER_PATHS.filter(path => COMPLETED_READ_PRODUCER_BLOBS[path].predecessor === null));
export const COMPLETED_READ_PRODUCER_UNIT_FILES = Object.freeze([
  'lib/api-error-codes.test.ts', 'lib/settle-route.test.ts', 'lib/completed-read-proof.test.ts',
  'lib/pgtap-fixtures.test.ts', 'lib/db-rehearsal-workflow.test.ts',
]);

export const PUBLIC_UI_REPAIR_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e';
export const PUBLIC_UI_REPAIR_BLOBS = Object.freeze({
  "app/paper-product.css": {
    "predecessor": "71906f6260f209a4ac9883eb2844152762a5c2f2",
    "candidate": "58761db3c41e01580f5f015544ce6d17a3900768"
  },
  "e2e/site-nav.spec.ts": {
    "predecessor": "da9c1b9b0750316f77f95fea1e875c89b90bd51d",
    "candidate": "ab36bbc3203687bd0eca10043207f6557aaec228"
  },
  "e2e/launch-qa-mobile-nav.spec.ts": {
    "predecessor": "fac602ce962b9daacf2c77b68d3823fe0cda7607",
    "candidate": "b3fbdaf6643fe3f5e781d76fd4f5bbf903694a43"
  },
  "e2e/premium-craft.spec.ts": {
    "predecessor": "bd4fa1cf1a21a1930143c9ffaf229a4cff24cceb",
    "candidate": "e1cc943ced58cb6a0a24f9ca2ad79a818f670281"
  }
});
export const PUBLIC_UI_REPAIR_PATHS = Object.freeze(Object.keys(PUBLIC_UI_REPAIR_BLOBS).sort());

export const MOBILE_NAV_CONTRAST_PREDECESSOR_SHA = '2ff7c521233064915123dfbccb7680716d39cc28';
export const MOBILE_NAV_CONTRAST_PATHS = Object.freeze([
  'app/chrome-v2.css',
  'e2e/launch-qa-mobile-nav.spec.ts',
]);
export const MOBILE_NAV_CONTRAST_BLOBS = Object.freeze({
  'app/chrome-v2.css': { anchor: 'a3edbd4aea405c1bca8b361576fb371c3fe48b65', predecessor: '6da83d43e0aff2e11517d9a7ea5c82ce73eab91a', candidate: '3064d38ea14fd38bae953f72962ea2e79676e397' },
  'e2e/launch-qa-mobile-nav.spec.ts': { anchor: 'e55517b0d48a1229217e4c23eb85935d02c75061', predecessor: '6c80d0156ac5eef02f4ea3ea50e6a448eafa86a5', candidate: 'ddc06f582de18fe14c2a52afd304a77721f1d004' },
});
const docsPricingUnitTests = ['lib/design-tokens.test.ts', 'lib/docs-navigation.test.ts'];
const docsPricingBrowserTests = [
  'e2e/contrast-zoom-audit.spec.ts',
  'e2e/docs-reading-layout.spec.ts',
  'e2e/launch-qa-mobile-nav.spec.ts',
  'e2e/marketing-consent.spec.ts',
  'e2e/premium-craft.spec.ts',
  'e2e/public-layout-balance.spec.ts',
  'e2e/site-nav.spec.ts',
];

export const GOOGLE_VIEWER_ACL_PREDECESSOR_SHA = '2ff7c521233064915123dfbccb7680716d39cc28';
export const GOOGLE_VIEWER_ACL_FEATURE_PATHS = Object.freeze([
  "app/api/collections/[id]/ask/route.ts",
  "app/api/collections/[id]/download/route.ts",
  "app/api/collections/[id]/promote/route.ts",
  "app/api/collections/[id]/route.ts",
  "app/api/documents/[id]/candidates/route.ts",
  "app/api/documents/[id]/lifecycle/route.ts",
  "app/api/documents/[id]/progress/route.test.ts",
  "app/api/documents/[id]/progress/route.ts",
  "app/api/documents/[id]/source/route.ts",
  "app/api/documents/route.ts",
  "app/api/v1/collections/[id]/retrieval-index/route.ts",
  "app/api/v1/oauth-connectors/authorize/route.ts",
  "app/api/v1/oauth-connectors/callback/[provider]/route.ts",
  "app/api/v1/oauth-connectors/viewer-links/revoke/route.ts",
  "app/workspace/google-drive-access/page.tsx",
  "lib/connector-oauth-callback-route.test.ts",
  "lib/connector-oauth-route.test.ts",
  "lib/connector-oauth-store.ts",
  "lib/connector-oauth.ts",
  "lib/connector-source-access.test.ts",
  "lib/connector-source-access.ts",
  "lib/customer-source-lifecycle-route.test.ts",
  "lib/document-derived-route-access.test.ts",
  "lib/document-source-route.test.ts",
  "lib/documents-route.test.ts",
  "lib/google-drive-acl-capture.test.ts",
  "lib/google-drive-acl-capture.ts",
  "lib/google-drive-viewer-principal.test.ts",
  "lib/google-drive-viewer-link-request.test.ts",
  "lib/google-drive-viewer-link-request.ts",
  "lib/google-drive-viewer-principal.ts",
  "lib/progress-route.test.ts",
  "lib/source-import.test.ts",
  "lib/source-import.ts",
  "lib/world-promotion-current-source.test.ts",
  "supabase/drafts/google-viewer-principal-boundary.sql",
  "supabase/tests/google_viewer_principal_boundary.sql",
]);
const GOOGLE_VIEWER_ACL_WORKSPACE_OVERLAP_PATHS = new Set([
  'app/api/documents/[id]/progress/route.test.ts',
  'app/api/documents/[id]/progress/route.ts',
]);
export const GOOGLE_VIEWER_ACL_PREIMAGE_BLOBS = Object.freeze({
  "app/api/collections/[id]/ask/route.ts": "7162910f5cf7222b1f632251b362f179094b4dd5",
  "app/api/collections/[id]/download/route.ts": "95bfe77a274510176b35b87582a521dccaf45e68",
  "app/api/collections/[id]/promote/route.ts": "89b7104906069a8fdaec24e3f4101a032b54a121",
  "app/api/collections/[id]/route.ts": "611ba0ef7004357b236c5d7ca69baf770bd05c1c",
  "app/api/documents/[id]/candidates/route.ts": "b90ed727cf121f73ce8191dba683a4a94cd7de61",
  "app/api/documents/[id]/lifecycle/route.ts": "f13f805c8244062540cb0b3630ffc8661808dbfa",
  "app/api/documents/[id]/progress/route.test.ts": "54e35fd493a56857cdf6393167017538e826aa2e",
  "app/api/documents/[id]/progress/route.ts": "c2ab73f10f2590eec7118fe85aa98bd6d023a305",
  "app/api/documents/[id]/source/route.ts": "c5c98949fa0625c0e93c966541f8e08a2203d4ac",
  "app/api/documents/route.ts": "3d3318f72ff5989e8c6625a7638d35e35a8a6bcd",
  "app/api/v1/collections/[id]/retrieval-index/route.ts": "faff378dc4fba34e46c2d17a18fc4908682f4fe8",
  "app/api/v1/oauth-connectors/authorize/route.ts": "7ead0b651b754b49d316487bf3cdf6ece0cba00c",
  "app/api/v1/oauth-connectors/callback/[provider]/route.ts": "f52887c35339a6eea9eed54995f9ecf0de8a5f10",
  "app/api/v1/oauth-connectors/viewer-links/revoke/route.ts": null,
  "app/workspace/google-drive-access/page.tsx": null,
  "lib/connector-oauth-callback-route.test.ts": null,
  "lib/connector-oauth-route.test.ts": "abec86782e9ee19abd8b425a5881db3eabad16f2",
  "lib/connector-oauth-store.ts": "63cd31a4301c7b950b0c0674d4165ee414d72a31",
  "lib/connector-oauth.ts": "8ceb9c52ff6df1a355063cc696f582be88dac127",
  "lib/connector-source-access.test.ts": "8a7f1541b0f0bb03ea3a298fde9956d2eedd37a0",
  "lib/connector-source-access.ts": "48f50d153a5b2ba82fe904bd24aa040ff2074bf7",
  "lib/customer-source-lifecycle-route.test.ts": "05c953dd7fd3421710bc434ca6ed30f56cfe5f4b",
  "lib/document-derived-route-access.test.ts": "a6f7ce65406dd56d70557773a8566617496f0f96",
  "lib/document-source-route.test.ts": "becdaaac2ebdee81422a9724bc8a709d416f0879",
  "lib/documents-route.test.ts": "20e35588b914978bc9537996a0b9b851037cb12e",
  "lib/google-drive-acl-capture.test.ts": null,
  "lib/google-drive-acl-capture.ts": null,
  "lib/google-drive-viewer-principal.test.ts": null,
  "lib/google-drive-viewer-link-request.test.ts": null,
  "lib/google-drive-viewer-link-request.ts": null,
  "lib/google-drive-viewer-principal.ts": null,
  "lib/progress-route.test.ts": null,
  "lib/source-import.test.ts": "3fdc5429ee4564a8941636b701ee78e8efdff015",
  "lib/source-import.ts": "b444bc6e8126129fb839cdc672689a435039e555",
  "lib/world-promotion-current-source.test.ts": "b471b237577a1fa1a62edae5bcb2b34936384707",
  "supabase/drafts/google-viewer-principal-boundary.sql": null,
  "supabase/tests/google_viewer_principal_boundary.sql": null,
});
export const GOOGLE_VIEWER_ACL_FINAL_BLOBS = Object.freeze({
  "app/api/collections/[id]/ask/route.ts": "f4651addc6dfd569e05576f1a3e6700f1c793f51",
  "app/api/collections/[id]/download/route.ts": "69f2ddc6ac168b7dfce64acdcb3f9af6856253e6",
  "app/api/collections/[id]/promote/route.ts": "da71754822552b7299d4eb6b1d9d9009a71d8a41",
  "app/api/collections/[id]/route.ts": "5006034407d47b7cd389542c484e11ebb2bc8e25",
  "app/api/documents/[id]/candidates/route.ts": "601a35aa5467208a0461b95626053f16e8dec713",
  "app/api/documents/[id]/lifecycle/route.ts": "33ae42fcce99173238044e48d9f05b75bdaa9c99",
  "app/api/documents/[id]/progress/route.test.ts": "02d8c66affc97e502089b981265fc2d21e219cee",
  "app/api/documents/[id]/progress/route.ts": "c14b5d8940019ea84e3ca01e7fbfe73cb7c4d7b5",
  "app/api/documents/[id]/source/route.ts": "7156d279fb876547aefa8e74f32b9e1450582177",
  "app/api/documents/route.ts": "d9fa3ba6db0ccef3dd362b951dc2e03aae847433",
  "app/api/v1/collections/[id]/retrieval-index/route.ts": "9b9c1b89636c228d716ede877d302a526936819e",
  "app/api/v1/oauth-connectors/authorize/route.ts": "8dcd8bdbe2806e79c6d0795db4181531bfc4a842",
  "app/api/v1/oauth-connectors/callback/[provider]/route.ts": "b9fe645b0422b2c76c762b5cfc20093b40704d4c",
  "app/api/v1/oauth-connectors/viewer-links/revoke/route.ts": "49529f8e70f47de048e32e67656be96329b1c0e2",
  "app/workspace/google-drive-access/page.tsx": "c4d13bb27471e8648cf51b984c1f2107ec11ef21",
  "lib/connector-oauth-callback-route.test.ts": "669179d61004ea84ad81dde008be14bb6f826171",
  "lib/connector-oauth-route.test.ts": "f53031262d65b252524cf5c4f0d0424b8c1ebcf5",
  "lib/connector-oauth-store.ts": "85dd2efe233fc7f555e914addacc494567b6afc9",
  "lib/connector-oauth.ts": "f8fe20c15764678ef9922ca5d3b8f6fd069b959e",
  "lib/connector-source-access.test.ts": "13e1d781ebbbf7cba116c03a919e311d0a5a749e",
  "lib/connector-source-access.ts": "9b82ed3c9d2927e33967cf0f7106abc0587822e8",
  "lib/customer-source-lifecycle-route.test.ts": "3c8dc8a105ca4fdbb309692db8aa81d85a551ab3",
  "lib/document-derived-route-access.test.ts": "1d482d67c4e8e375ac262e79333a10b77d7a5064",
  "lib/document-source-route.test.ts": "6b9512f82b6f8c2e0295b2f928864fc4709528e8",
  "lib/documents-route.test.ts": "77150f40f3df8d413929c906c564e2e259551fa3",
  "lib/google-drive-acl-capture.test.ts": "3d10ea3a345bd5a7acaa1a5726ad93b152fa1fa5",
  "lib/google-drive-acl-capture.ts": "489500dd94fce18950e2f1845e442a6bbe4b9404",
  "lib/google-drive-viewer-principal.test.ts": "311bdfd3cae11a40eed9c1bec15b8e4851a26b99",
  "lib/google-drive-viewer-link-request.test.ts": "980bbb2a5bb00a5933358bfab5a0c96a4012384b",
  "lib/google-drive-viewer-link-request.ts": "01d25fbdaf50da048e8387ec219c0cbd85878f87",
  "lib/google-drive-viewer-principal.ts": "5a4e86b55cd315293f42b41d251591df74c09ded",
  "lib/progress-route.test.ts": "4a5721cc5b4a6aa528926c47be23b92eefddd40c",
  "lib/source-import.test.ts": "9af2a5b273af28b9d7409ba98cb47821e9a9a85f",
  "lib/source-import.ts": "60a0e089a27d0d90e9acff21c0f13bf0d76ee3df",
  "lib/world-promotion-current-source.test.ts": "cf4053ec354b045acfd3d3508778143ee0e7a4a9",
  "supabase/drafts/google-viewer-principal-boundary.sql": "d1cb532b646742cade16407e64da07dcda0499f2",
  "supabase/tests/google_viewer_principal_boundary.sql": "144d3262ee2f2208fe96281283bcb8f0dc0aab9d",
});
export const GOOGLE_VIEWER_ACL_UNIT_TESTS = Object.freeze([
  "lib/ask-route-limits.test.ts",
  "lib/collection-candidate-breakdown.test.ts",
  "lib/consumer-context/consumer-context-parity.test.ts",
  "lib/corpus-batching.test.ts",
  "lib/derived-data-admission.test.ts",
  "lib/export-route-authorization.test.ts",
  "lib/retrieval-compile-wiring.test.ts",
  "lib/synthetic-customer-journey.test.ts",
  "lib/world-discovery-routes.test.ts",
  "lib/world-source-access.test.ts",
  "app/api/documents/[id]/progress/route.test.ts",
  "lib/connector-oauth-callback-route.test.ts",
  "lib/connector-oauth-route.test.ts",
  "lib/connector-oauth-store.test.ts",
  "lib/connector-oauth.test.ts",
  "lib/connector-source-access.test.ts",
  "lib/connector-source-identity.test.ts",
  "lib/customer-source-lifecycle-route.test.ts",
  "lib/document-derived-route-access.test.ts",
  "lib/document-source-route.test.ts",
  "lib/documents-route.test.ts",
  "lib/google-drive-acl-capture.test.ts",
  "lib/google-drive-viewer-principal.test.ts",
  "lib/google-drive-viewer-link-request.test.ts",
  "lib/progress-route.test.ts",
  "lib/source-import.test.ts",
  "lib/world-promotion-current-source.test.ts",
]);

export const GOOGLE_DRIVE_ACL_REFRESH_PREDECESSOR_SHA = '1e1d46ad428aa04081bef359d7dd8012d0d87834';
export const GOOGLE_DRIVE_ACL_REFRESH_BOUNDARY_PATH = 'supabase/drafts/google-viewer-principal-boundary.sql';
export const GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS = new Set([
  'lib/google-drive-acl-capture.ts',
  GOOGLE_DRIVE_ACL_REFRESH_BOUNDARY_PATH,
]);
export const GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS = Object.freeze({
  'app/api/internal/jobs/acl-refresh/route.ts': { predecessor: null, candidate: '515550b2e3f1a233d7e556556d5f82f3e43d33d3' },
  'app/api/internal/jobs/run/route.ts': { predecessor: '9fa4e666ad79ea2f63f2bc4c06993f3e926dd170', candidate: '5f3f522a774ba2b8cae70e3b9e741e3f80863f48' },
  'lib/acl-refresh-core.d.mts': { predecessor: null, candidate: 'fb5beb635d6a1e96a2dd4de16ad5862990e22ca4' },
  'lib/acl-refresh-core.mjs': { predecessor: null, candidate: '642e86e62797e38b23fe5642068360d7315e6f2a' },
  'lib/acl-refresh-core.test.mjs': { predecessor: null, candidate: 'ead351a2e2fc6bd80e9f21b4f0c8ec52d648bf3e' },
  'lib/google-drive-acl-capture.ts': { predecessor: '489500dd94fce18950e2f1845e442a6bbe4b9404', candidate: 'd0889c42500f2904a8f222ca62db9478391420bd' },
  'lib/google-drive-acl-refresh.test.ts': { predecessor: null, candidate: '090a8710d9641d80169899961c07b07dad002939' },
  'lib/google-drive-acl-refresh.ts': { predecessor: null, candidate: '86103ec8da2facb984b464cf50245567cbd014df' },
  'lib/internal-worker-auth.test.ts': { predecessor: null, candidate: '47a08a84b671f59a8d8078cd109d7f1fc9fe7cec' },
  'lib/internal-worker-auth.ts': { predecessor: null, candidate: 'e0bea7bc42b4e843acd5fbfc1b10744afb5f5516' },
  'lib/safe-url.test.ts': { predecessor: '02de32e66e9aa6a7aa57d1f8a5effcc3f4b2a03e', candidate: '7b744f4529b2d3ee8bbe5f99488478e639dd3edf' },
  'lib/safe-url.ts': { predecessor: '9ad9392b05ccb854a084c61dd125774ff8bf4cdd', candidate: 'ba3e960af889be0ee33d37105040fe98988ab4f9' },
  'supabase/drafts/google-drive-acl-refresh/README.md': { predecessor: null, candidate: 'c5fe1c4c5efa74ff4b001c111f4c6f11d2257412' },
  'supabase/drafts/google-drive-acl-refresh/queue.sql': { predecessor: null, candidate: '61b9f81e6c0254d344f2761ed0a9551a6cebfea7' },
  'supabase/drafts/google-drive-acl-refresh/tests/google_drive_acl_refresh_queue.sql': { predecessor: null, candidate: 'd2c721a0499c18a9b494e4abcd9ed06c2857d615' },
  'supabase/drafts/google-viewer-principal-boundary.sql': { predecessor: 'd1cb532b646742cade16407e64da07dcda0499f2', candidate: '3a38a855d1c37bd23784fe5a98f4edfda4dd0f95' },
});
export const GOOGLE_DRIVE_ACL_REFRESH_FEATURE_PATHS = Object.freeze(Object.keys(GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS).sort());
export const GOOGLE_DRIVE_ACL_REFRESH_TRIGGER_PATHS = Object.freeze(
  GOOGLE_DRIVE_ACL_REFRESH_FEATURE_PATHS.filter(path => !GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path)),
);
export const GOOGLE_DRIVE_ACL_REFRESH_UNIT_TESTS = Object.freeze([
  'lib/durable-compile-orchestration.test.ts',
  'lib/job-worker-route.test.ts',
  'lib/acl-refresh-core.test.mjs',
  'lib/google-drive-acl-capture.test.ts',
  'lib/google-drive-acl-refresh.test.ts',
  'lib/google-drive-viewer-principal.test.ts',
  'lib/internal-worker-auth.test.ts',
  'lib/pgtap-fixtures.test.ts',
  'lib/safe-url.test.ts',
]);

export const ASYNC_COMPILE_JOB_AUTHORITY_PREDECESSOR_SHA = '2ff7c521233064915123dfbccb7680716d39cc28';
export const ASYNC_COMPILE_JOB_AUTHORITY_PATHS = Object.freeze([
  'app/api/compile-jobs/route.test.ts',
  'app/api/compile-jobs/route.ts',
  'lib/collection-compile-run.test.ts',
  'lib/collection-compile-run.ts',
  'lib/compile-job-authority.test.ts',
  'lib/compile-job-authority.ts',
  'lib/compile-job-idempotency.test.ts',
  'lib/compile-job-scheduling.test.ts',
  'lib/compile-job-store.ts',
  'lib/compile-job-worker.test.ts',
  'lib/compile-job-worker.ts',
  'lib/global-collection-compile.test.ts',
  'supabase/drafts/compile-job-viewer-authority.sql',
  'supabase/tests/compile_job_viewer_authority.sql',
]);
export const ASYNC_COMPILE_JOB_AUTHORITY_FINAL_BLOBS = Object.freeze({
  'app/api/compile-jobs/route.test.ts': 'b84a3f05f74fb49d8e3875087b8d41bc63e7dd02',
  'app/api/compile-jobs/route.ts': '6ffd4fb95cbb19f3cd63f01b12edb59ed29a53ba',
  'lib/collection-compile-run.test.ts': '0d454d42e5c6ac26934dcc07a03efde1cd5ca46f',
  'lib/collection-compile-run.ts': '710abfb3a948cf3b6e879c02fe687d92d38686bf',
  'lib/compile-job-authority.test.ts': '36cd1e1fe75cb4cbc75637c4367d88a7a58549a8',
  'lib/compile-job-authority.ts': 'fe3ef33065230b435a6051b81d0ed3f31f4a3149',
  'lib/compile-job-idempotency.test.ts': '454ae57c0526dcdff847fd61472e843988766bab',
  'lib/compile-job-scheduling.test.ts': 'c50cbc627e6f7a7e85a805c0648ca704aaeb096b',
  'lib/compile-job-store.ts': '30afb87e0c69168be4f36569f5e669ab63fd5440',
  'lib/compile-job-worker.test.ts': '16dc3c13c73dae9af9224a42fc6b1d9b34667ce6',
  'lib/compile-job-worker.ts': 'f065033ce7306bda0c0d6fa2d0cc29084f74b544',
  'lib/global-collection-compile.test.ts': '046898a4ebdfed502722661915afbb7634ad21c4',
  'supabase/drafts/compile-job-viewer-authority.sql': 'f9221eda0a1eb1d1df578b6ec3aeed9ba187319c',
  'supabase/tests/compile_job_viewer_authority.sql': 'b2c9e95a51273b14cf809b83d6f96f964eddb2be',
});
export const ASYNC_COMPILE_JOB_AUTHORITY_UNIT_TESTS = Object.freeze([
  'app/api/compile-jobs/route.test.ts',
  'lib/collection-compile-run.test.ts',
  'lib/compile-job-authority.test.ts',
  'lib/compile-job-idempotency.test.ts',
  'lib/compile-job-migration.test.ts',
  'lib/compile-job-scheduling.test.ts',
  'lib/global-collection-compile.test.ts',
  'lib/compile-job-worker.test.ts',
  'lib/connector-source-access.test.ts',
  'lib/connector-source-identity.test.ts',
  'lib/google-drive-viewer-link-request.test.ts',
  'lib/google-drive-viewer-principal.test.ts',
]);

export const INTAKE_TRIAGE_PREDECESSOR_SHA = '8944cbfb0335f3120c71dc823b4106da5de4a6af';
export const INTAKE_TRIAGE_REPAIR_CONFIG_BLOB = '6ae26121a08e403d45a05387901ce59c41cc0f12';
export const INTAKE_TRIAGE_SOURCE_BLOBS = Object.freeze({
  'app/api/uploads/approval/route.ts': {
    predecessor: "cc645ca51f92610f52ab6e957e0485323ff9da56",
    candidate: "a5943ee40741cf114a61a85286056d977e2fd886"
  },
  'app/api/uploads/capability/route.ts': {
    predecessor: "419f132a6916bd67796dfbeebc5e3d5e1ff62f72",
    candidate: "c242d9756d1761da98767b71dacf0710a2ff755a"
  },
  'app/api/uploads/confirm/route.ts': {
    predecessor: "5e5e08ef67a3c98dccff62531833db697bca235f",
    candidate: "97911e0dcd98d1bccb839af8e1fa70120079cf10"
  },
  'app/api/v1/uploads/quote/route.ts': {
    predecessor: "8a47fbcdbb04e4111c33e1da6ee67701fc34ef8c",
    candidate: "b57ea6ebaf1c0ff7f1e0679bd23e033ee9a56941"
  },
  'app/api/v1/uploads/triage/complete/route.ts': {
    predecessor: null,
    candidate: "8ad45c0212028d2d6e6eb1b1c8b27f83ca36446c"
  },
  'app/api/v1/uploads/triage/preflight/route.ts': {
    predecessor: null,
    candidate: "dc52896a81b97c988ac252345fdf7396df5d69a5"
  },
  'app/api/v1/uploads/triage/receipt/route.ts': {
    predecessor: null,
    candidate: "3e1e3ca0209a0979793bb49d91283a9c8f43966b"
  },
  'app/api/v1/uploads/triage/stage/route.ts': {
    predecessor: null,
    candidate: "2045df8d8f3633d9651b6a9aec8c8ecdb8958032"
  },
  'app/workspace/page.tsx': {
    predecessor: "922c4f2b676661bfbcfcaabf1b7cc27cd6461ee0",
    candidate: "e9df90d1ef58006e4268d703917fed84be1bd5e8"
  },
  'components/intake-triage-review.interaction.test.ts': {
    predecessor: null,
    candidate: "4dd927224df839b7c9ef1624e0cbd47ad8bd3b04"
  },
  'components/intake-triage-review.test.tsx': {
    predecessor: null,
    candidate: "be27ee739c48ea0286f4d5b71f0f414fa3b336c6"
  },
  'components/intake-triage-review.tsx': {
    predecessor: null,
    candidate: "a77d49c5cb58563de34523888b5523245b022ec5"
  },
  'e2e/workspace-intake-triage.spec.ts': {
    predecessor: null,
    candidate: "108b6e76c78574c64b3ebbf4cb2035ee14df7f34"
  },
  'lib/compute-reservation.ts': {
    predecessor: "792885c3b366b6df91f0583e9599540cc7f0509a",
    candidate: "8f5fdb40d2fb3f5002cdd60518338c8ef1f63162"
  },
  'lib/compute-reservation.test.ts': {
    predecessor: "79f42356c585d438b5c58a916f48e47dbb09ab44",
    candidate: "f07e2e8620fe5041a3f99098a9d1accf689219f3"
  },
  'lib/intake-approval-route.test.ts': {
    predecessor: "ab16bdf3128e8e8064c39ee96e566947e11cee79",
    candidate: "a344ab60131bd87bb6028429511e912cbcf237a1"
  },
  'lib/intake-approval.test.ts': {
    predecessor: "34732cf5c4b487538f3d46b7b50e277b3fc162ea",
    candidate: "ac9efef5f367b46ede67094025bc333a6ddd4211"
  },
  'lib/intake-approval.ts': {
    predecessor: "dd1d0368828d460baa3a0a0ada15f0f00a85294b",
    candidate: "dfecbfa78f8553faa5f003f8f7c567d543b3c13c"
  },
  'lib/intake-capability-sealed-version.test.ts': {
    predecessor: null,
    candidate: "b7f65405feb0645f1cf5b1f484df4d527ed25368"
  },
  'lib/intake-rollout-compatibility.test.ts': {
    predecessor: null,
    candidate: "c43b494636a3bcd7c3dc2694bf661a0a999f8933"
  },
  'lib/intake-rollout-compile-compatibility.test.ts': {
    predecessor: null,
    candidate: "265da87b43235ca030963094aa176fa9ef58a7b1"
  },
  'lib/intake-rollout-server-db-mismatch.test.ts': {
    predecessor: null,
    candidate: "9dd44a2518ed2296977591e811a25493db843677"
  },
  'lib/intake-seal-fencing.test.ts': {
    predecessor: null,
    candidate: "df633d73c8879499265652f5212c007ac2b6e3ce"
  },
  'lib/intake-seal-fencing.ts': {
    predecessor: null,
    candidate: "d61863b965ed352c7e9b11d0c6b9e593d0470dff"
  },
  'lib/intake-triage-client.test.ts': {
    predecessor: null,
    candidate: "436177dc3c61d6b8e9019a859990daa1eb88da60"
  },
  'lib/intake-triage-client.ts': {
    predecessor: null,
    candidate: "ea1e3f2c436291fa32940622bd5909587ed35945"
  },
  'lib/intake-triage-paid-flow.test.ts': {
    predecessor: null,
    candidate: "0b21721aa3d86fb3aa943833b7a83fd27f235cb6"
  },
  'lib/intake-triage-rollout.ts': {
    predecessor: null,
    candidate: "3d15512574d4ef3e8e47c3b9dbe3cd77c20cef4c"
  },
  'lib/intake-triage-processing-quote.test.ts': {
    predecessor: null,
    candidate: "741222388918067eb1d081f734d7045df8ecf11a"
  },
  'lib/intake-triage-routes.test.ts': {
    predecessor: null,
    candidate: "553ae50234b2ad8857f0481d25b298dc6276c619"
  },
  'lib/intake-triage-server.test.ts': {
    predecessor: null,
    candidate: "715990a34255c5662cd611bd6a32ba3c40a2bb17"
  },
  'lib/intake-triage-server.ts': {
    predecessor: null,
    candidate: "f51bdeecd6e44c98f4eef108736ac8272e5b8df5"
  },
  'lib/intake-triage-stream.test.ts': {
    predecessor: null,
    candidate: "9faa5dc727171697b4efc376942f5dc0f002e2e8"
  },
  'lib/intake-triage-stream.ts': {
    predecessor: null,
    candidate: "8dc95cc99754fafbdaaac0a0f325a3691525a21d"
  },
  'lib/intake-triage.test.ts': {
    predecessor: null,
    candidate: "f5042559265429b6713737289009c544636a1ac8"
  },
  'lib/intake-triage.ts': {
    predecessor: null,
    candidate: "03860a9ef328ef70bd41de089af4216e06ae2164"
  },
  'lib/r2-presign.ts': {
    predecessor: "5a2ec86af6a631f26f416f0b023c7a9270b6250a",
    candidate: "cce02d44c7b13fab1fd352c02659ae1caf347ee8"
  },
  'lib/r2-synthetic-canary.ts': {
    predecessor: "a935209ccdd54a98f5e3889699f796f5f8fc78e4",
    candidate: "2c8a781c2a0e00c6870c88a82bcf4364a01c9871"
  },
  'lib/r2-triage-seal.test.ts': {
    predecessor: null,
    candidate: "35c3944c0ab700f6815d31c7eb1ca8e4e6679897"
  },
  'playwright.config.ts': {
    predecessor: "d963db6f7f32b730fd16031549b3335ddbce65bc",
    candidate: "714b979d42627a61aa32610880bd7dcd248e1a0a"
  },
  'supabase/drafts/migrations/20261004120000_foundation_intake_triage_v3.sql': {
    predecessor: null,
    candidate: "5894d007544fc4584e4aca4896a7cc10fb8083ab"
  },
  'supabase/drafts/tests/foundation_intake_triage_binding.sql': {
    predecessor: null,
    candidate: "dd65bbee72aafa7f0439827bfdc1df83aa842a53"
  }
});
export const INTAKE_TRIAGE_FEATURE_PATHS = Object.freeze(Object.keys(INTAKE_TRIAGE_SOURCE_BLOBS).sort());
export const INTAKE_TRIAGE_TRIGGER_PATHS = Object.freeze([
  'app/api/v1/uploads/triage/complete/route.ts',
  'app/api/v1/uploads/triage/preflight/route.ts',
  'app/api/v1/uploads/triage/receipt/route.ts',
  'app/api/v1/uploads/triage/stage/route.ts',
  'components/intake-triage-review.interaction.test.ts',
  'components/intake-triage-review.test.tsx',
  'components/intake-triage-review.tsx',
  'e2e/workspace-intake-triage.spec.ts',
  'lib/intake-triage-client.ts',
  'lib/intake-triage-paid-flow.test.ts',
  'lib/intake-triage-rollout.ts',
  'lib/intake-triage-processing-quote.test.ts',
  'lib/intake-triage-routes.test.ts',
  'lib/intake-triage-server.ts',
  'lib/intake-triage-stream.test.ts',
  'lib/intake-triage-stream.ts',
  'lib/intake-triage.test.ts',
  'lib/intake-triage.ts',
  'supabase/drafts/migrations/20261004120000_foundation_intake_triage_v3.sql',
  'supabase/drafts/tests/foundation_intake_triage_binding.sql',
]);
export const INTAKE_TRIAGE_UNIT_TESTS = Object.freeze([
  'components/intake-triage-review.interaction.test.ts',
  'components/intake-triage-review.test.tsx',
  'lib/intake-approval-route.test.ts',
  'lib/intake-approval.test.ts',
  'lib/compute-reservation.test.ts',
  'lib/intake-triage-paid-flow.test.ts',
  'lib/intake-capability-sealed-version.test.ts',
  'lib/intake-rollout-compatibility.test.ts',
  'lib/intake-rollout-compile-compatibility.test.ts',
  'lib/intake-rollout-server-db-mismatch.test.ts',
  'lib/intake-seal-fencing.test.ts',
  'lib/intake-triage-client.test.ts',
  'lib/intake-triage-processing-quote.test.ts',
  'lib/intake-triage-routes.test.ts',
  'lib/intake-triage-server.test.ts',
  'lib/intake-triage-stream.test.ts',
  'lib/intake-triage.test.ts',
  'lib/r2-triage-seal.test.ts',
]);
export const INTAKE_TRIAGE_EXISTING_REGRESSION_TESTS = Object.freeze([
  'lib/api-error-codes.test.ts',
  'lib/customer-data-admission-routes.test.ts',
  'lib/intake-approval-route.test.ts',
  'lib/intake-approval.test.ts',
  'lib/upload-confirm-route.test.ts',
  'lib/upload-release-route.test.ts',
  'lib/source-intake.test.ts',
  'lib/compute-reservation.test.ts',
  'lib/r2-presign.test.ts',
  'lib/r2-synthetic-canary.test.ts',
]);
export const INTAKE_TRIAGE_BROWSER_FILE = 'e2e/workspace-intake-triage.spec.ts';
// FE-B2 (9abf019b): with lib/intake-approval-rollout.ts off -- production -- every case in INTAKE_TRIAGE_BROWSER_FILE skips,
// and a selected file with no executed passing test fails the scoped gate (run 38867041310). The affected owner's browser
// proof is then the switch-off posture of the same upload path: failure-states-audit drives main's "Upload & compile" through
// /api/uploads/capability and asserts no source review or cost-approval wording renders. repair-scope.test.mjs fails if
// either switch turns on, so the owner goes back to the review suite with the switch.
export const INTAKE_TRIAGE_SWITCH_OFF_BROWSER_FILE = 'e2e/failure-states-audit.spec.ts';


const uploadTests = [
  'lib/api-error-codes.test.ts', 'lib/customer-data-admission-routes.test.ts',
  'lib/intake-approval-route.test.ts', 'lib/intake-approval.test.ts',
  'lib/upload-confirm-route.test.ts', 'lib/upload-release-route.test.ts',
];
const siteNavigationTests = ['lib/one-path-contract.test.ts', 'lib/site-nav-model.test.ts'];
const responsiveNavigationBrowsers = ['e2e/site-nav.spec.ts', 'e2e/launch-qa-mobile-nav.spec.ts'];
const landingLegacyRegressionTests = [
  'lib/brand-copy.test.ts',
  'lib/landing-v2-traceability.test.ts',
  'lib/visual-refinement.test.ts',
];
const sharedVisualRegressionTest = 'lib/visual-refinement.test.ts';
export const WORKSPACE_SOURCE_UNIT_FILES = Object.freeze([
  'app/api/documents/[id]/progress/route.test.ts',
  'components/compile-stage.test.tsx',
  'lib/compile-stage-view.test.ts',
  'lib/connector-source-access.test.ts',
  'lib/connector-source-identity.test.ts',
  'lib/document-derived-route-access.test.ts',
  'lib/document-source-route.test.ts',
  'lib/ocr-progress.test.ts',
  'lib/production-hardening.test.ts',
  'lib/progress-poll.test.ts',
  'lib/r2-progress-capability.test.ts',
  'lib/r2-source-pdf.test.ts',
  'lib/source-version-guard.test.ts',
  'lib/workspace-compile-floor-and-ceiling.test.ts',
]);
export const WORKSPACE_SOURCE_BROWSER_FILE = 'e2e/workspace-source-observation.spec.ts';
export const WORKSPACE_SOURCE_FEATURE_PATHS = Object.freeze([
  'app/api/documents/[id]/progress/route.test.ts',
  'app/api/documents/[id]/progress/route.ts',
  'app/dev/compile-stage/page.tsx',
  'app/workspace/page.tsx',
  'components/compile-stage.module.css',
  'components/compile-stage.test.tsx',
  'components/compile-stage.tsx',
  'e2e/workspace-source-observation.spec.ts',
  'lib/ocr-progress.test.ts',
  'lib/ocr-progress.ts',
  'lib/compile-stage-view.test.ts',
  'lib/progress-poll.test.ts',
]);
export const WORKSPACE_SOURCE_REPAIR_CONFIG = 'vitest.repair-scope.config.ts';
export const WORKSPACE_SOURCE_FEATURE_BLOBS = Object.freeze({
  'app/api/documents/[id]/progress/route.test.ts': '54e35fd493a56857cdf6393167017538e826aa2e',
  'app/api/documents/[id]/progress/route.ts': 'c2ab73f10f2590eec7118fe85aa98bd6d023a305',
  'app/dev/compile-stage/page.tsx': '65fe16411e0fee1e026f40e82dd9d96fda6ad294',
  'app/workspace/page.tsx': '922c4f2b676661bfbcfcaabf1b7cc27cd6461ee0',
  'components/compile-stage.module.css': 'f5d3855553275a1b58105c3362e4dfdedadbe740',
  'components/compile-stage.test.tsx': 'c8f82fc84db149c855052417a5e6abcf98b37a0e',
  'components/compile-stage.tsx': 'fb8c4a9020afab4ee9496e2133588e8ebf446e55',
  'e2e/workspace-source-observation.spec.ts': 'b3d630da8751062dfbb24c0cd80d82c665ae2311',
  'lib/ocr-progress.test.ts': '766e4ca5fcde9156f5d60e99d5397ac6206ce40a',
  'lib/ocr-progress.ts': 'ddd83aea6ad50b3b4b4a1c4d1f5c3a09d752e0cf',
  'lib/compile-stage-view.test.ts': '505bd18cd58dff06294998715e95e09fc312ea3b',
  'lib/progress-poll.test.ts': '2145bf161cf7db871fa55180d7ec02e06729e16c',
});
const WORKSPACE_SOURCE_ACL_VARIANT_BLOBS = Object.freeze({
  'app/api/documents/[id]/progress/route.test.ts': GOOGLE_VIEWER_ACL_FINAL_BLOBS['app/api/documents/[id]/progress/route.test.ts'],
  'app/api/documents/[id]/progress/route.ts': GOOGLE_VIEWER_ACL_FINAL_BLOBS['app/api/documents/[id]/progress/route.ts'],
});
export const WORKSPACE_SOURCE_FIXTURE_PATCH_SHA256 = '0acc6b5613e65d183ab0688c2d02c76eff7353d8161e50025fe49e35fb010b6c';
export const WORKSPACE_SOURCE_FIXTURE_BASE_BLOBS = Object.freeze({
  'app/dev/compile-stage/page.tsx': '15325287c9cbe9c367093d724828f02729db4119',
  'lib/compile-stage-view.test.ts': '0d35f28062e1f8c76bcd7bf24798ed739ced876d',
  'lib/progress-poll.test.ts': '52092bd8be3470c5cb7f8a675a1b4fc409969bf3',
});
const reviewedWorkspacePageBlobs = Object.freeze({
  base: '3e4c6b5f9227cbbff7238c28bcd8d25770006eb3',
  result: '922c4f2b676661bfbcfcaabf1b7cc27cd6461ee0',
});
const reviewedWorkspaceBrowserBlob = 'b3d630da8751062dfbb24c0cd80d82c665ae2311';
const reviewedScopedConfigBlob = 'f2065bec72452aa1c80b29afb2768339b7397db8';
const reviewedScopedConfigGlobalBlob = '91bb009bae9930952594c8fb8164b714a43e8686';
const reviewedBrowserFiles = new Set([
  'e2e/contrast-zoom-audit.spec.ts',
  'e2e/docs-reading-layout.spec.ts',
  'e2e/premium-craft.spec.ts',
  'e2e/public-layout-balance.spec.ts',
  'e2e/detail-integrity.spec.ts',
  'e2e/failure-states-audit.spec.ts',
  WORKSPACE_SOURCE_BROWSER_FILE,
  'e2e/site-nav.spec.ts',
  'e2e/launch-qa-mobile-nav.spec.ts',
  'e2e/landing-hero-mobile.spec.ts',
  'e2e/landing-hero-film-loading.spec.ts',
  'e2e/marketing-consent.spec.ts',
]);

export function normalizePath(raw) {
  // Brackets are allowed for literal Next route segments such as [id] and [...slug].
  // Other shell syntax, controls, backslashes, and non-ASCII path spellings fail closed.
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_./\[\]-]+$/.test(raw)) {
    throw new Error(`Unsupported changed path encoding: ${JSON.stringify(raw)}`);
  }
  const path = raw.startsWith('nextjs/') ? raw.slice('nextjs/'.length) : raw;
  if (path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Unsafe changed path: ${JSON.stringify(raw)}`);
  }
  return path;
}

export function parseNulPaths(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output);
  if (!text) return [];
  if (!text.endsWith('\0')) throw new Error('Git filename output was not NUL terminated.');
  return text.slice(0, -1).split('\0');
}

export function collectChangedPaths({ repairAnchorSha, headSha, repoRoot, exec = execFileSync }) {
  if (!sha(repairAnchorSha) || !sha(headSha)) throw new Error('Repair scope requires exact anchor and head SHAs.');
  const options = { cwd: repoRoot, stdio: 'pipe', shell: false };
  exec('git', ['merge-base', '--is-ancestor', repairAnchorSha, headSha], options);
  const diff = exec('git', ['diff', '--name-only', '-z', `${repairAnchorSha}..${headSha}`], { ...options, encoding: null });
  return parseNulPaths(diff);
}

function readPathBlob(revision, path, repoRoot, exec) {
  try {
    return exec('git', ['rev-parse', `${revision}:${selectorRepositoryPath(path)}`], { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe', shell: false }).trim();
  } catch {
    return null;
  }
}

export function selectorRepositoryPath(rawPath) {
  const path = normalizePath(rawPath);
  if (PERSISTED_OCR_SAFETY_PATHS.includes(path) || (COMPLETED_READ_PRODUCER_PATHS.includes(path) && (path.startsWith('quarantine-sidecar/') || path === 'shared/completedReadReceipt.ts'))) return path;
  return path.startsWith('supabase/') ? path : `nextjs/${path}`;
}

export function verifyWorkspaceSourceScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, googleViewerAclVerification = null, intakeTriageVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => WORKSPACE_SOURCE_FEATURE_PATHS.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('source feature is not anchored to the audited 6401 baseline');
  if (JSON.stringify(featurePaths) !== JSON.stringify([...WORKSPACE_SOURCE_FEATURE_PATHS].sort())) reasons.push('workspace source feature path set differs from reviewed candidate');
  const pageBase = readPathBlob(repairAnchorSha, 'app/workspace/page.tsx', repoRoot, exec);
  const pageResult = readPathBlob(headSha, 'app/workspace/page.tsx', repoRoot, exec);
  const acceptedPageResults = [reviewedWorkspacePageBlobs.result];
  if (intakeTriageVerification?.eligible) acceptedPageResults.push(INTAKE_TRIAGE_SOURCE_BLOBS['app/workspace/page.tsx'].candidate);
  if (pageBase !== reviewedWorkspacePageBlobs.base || !acceptedPageResults.includes(pageResult)) reasons.push('workspace page blob pair differs from reviewed candidate');
  const browserBlob = readPathBlob(headSha, WORKSPACE_SOURCE_BROWSER_FILE, repoRoot, exec);
  if (browserBlob !== reviewedWorkspaceBrowserBlob) reasons.push('workspace browser test blob differs from reviewed candidate');
  const featureBlobVariants = googleViewerAclVerification?.eligible
    ? [WORKSPACE_SOURCE_FEATURE_BLOBS, { ...WORKSPACE_SOURCE_FEATURE_BLOBS, ...WORKSPACE_SOURCE_ACL_VARIANT_BLOBS }]
    : [WORKSPACE_SOURCE_FEATURE_BLOBS];
  if (intakeTriageVerification?.eligible) {
    featureBlobVariants.push({ ...WORKSPACE_SOURCE_FEATURE_BLOBS, 'app/workspace/page.tsx': INTAKE_TRIAGE_SOURCE_BLOBS['app/workspace/page.tsx'].candidate });
  }
  if (googleViewerAclVerification?.eligible && intakeTriageVerification?.eligible) {
    featureBlobVariants.push({
      ...WORKSPACE_SOURCE_FEATURE_BLOBS,
      ...WORKSPACE_SOURCE_ACL_VARIANT_BLOBS,
      'app/workspace/page.tsx': INTAKE_TRIAGE_SOURCE_BLOBS['app/workspace/page.tsx'].candidate,
    });
  }
  const featureBlobMismatches = featureBlobVariants.map(variant => Object.entries(variant)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !== expected)
    .map(([path]) => path));
  if (featureBlobMismatches.every(mismatches => mismatches.length > 0)) {
    reasons.push(`workspace source feature blobs differ from reviewed candidates: ${[...new Set(featureBlobMismatches.flat())].join(', ')}`);
  }
  const fixtureBaseBlobMismatches = Object.entries(WORKSPACE_SOURCE_FIXTURE_BASE_BLOBS)
    .filter(([path, expected]) => readPathBlob(repairAnchorSha, path, repoRoot, exec) !== expected)
    .map(([path]) => path);
  if (fixtureBaseBlobMismatches.length) reasons.push(`workspace source fixture preimages differ from reviewed patch: ${fixtureBaseBlobMismatches.join(', ')}`);
  const scopedConfigBlob = readPathBlob(headSha, WORKSPACE_SOURCE_REPAIR_CONFIG, repoRoot, exec);
  const acceptedScopedConfigBlobs = [reviewedScopedConfigBlob];
  if (intakeTriageVerification?.eligible) acceptedScopedConfigBlobs.push(INTAKE_TRIAGE_REPAIR_CONFIG_BLOB);
  if (!acceptedScopedConfigBlobs.includes(scopedConfigBlob)) reasons.push('repair-only Vitest config blob differs from reviewed candidate');
  const globalConfigBase = readPathBlob(repairAnchorSha, 'vitest.config.ts', repoRoot, exec);
  const globalConfigHead = readPathBlob(headSha, 'vitest.config.ts', repoRoot, exec);
  if (globalConfigBase !== reviewedScopedConfigGlobalBlob || globalConfigHead !== reviewedScopedConfigGlobalBlob) reasons.push('global Vitest config changed from the reviewed blob');
  return { eligible: reasons.length === 0, reasons, featurePaths, pageBase, pageResult, browserBlob, scopedConfigBlob, globalConfigBase, globalConfigHead };
}

export function verifyPublicEditorialScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicUiRepairVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => PUBLIC_EDITORIAL_FEATURE_PATHS.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('public editorial UI is not anchored to the authenticated 6401 baseline');
  if (headSha === PUBLIC_EDITORIAL_PREDECESSOR_SHA) reasons.push('public editorial UI head is not newer than its exact predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(PUBLIC_EDITORIAL_FEATURE_PATHS)) reasons.push('public editorial UI path set differs from the reviewed 15-file stack');
  try {
    exec('git', ['merge-base', '--is-ancestor', PUBLIC_EDITORIAL_PREDECESSOR_SHA, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false });
  } catch { reasons.push('public editorial UI predecessor is not an ancestor of the candidate head'); }
  const predecessorMismatches = Object.entries(PUBLIC_EDITORIAL_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(PUBLIC_EDITORIAL_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push('public editorial UI preimages differ from the exact base: ' + predecessorMismatches.join(', '));
  const candidateMismatches = Object.entries(PUBLIC_EDITORIAL_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !==
      (publicUiRepairVerification?.eligible && Object.hasOwn(PUBLIC_UI_REPAIR_BLOBS, path)
        ? PUBLIC_UI_REPAIR_BLOBS[path].candidate : expected.candidate))
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push('public editorial UI candidates differ from the root-reviewed stack: ' + candidateMismatches.join(', '));
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyPersistedOcrSafetyScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, completedReadProducerVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => PERSISTED_OCR_SAFETY_PATHS.includes(path)))].sort();
  const reasons = [];
  if (changedPaths.some(path => path.startsWith('nextjs/quarantine-sidecar/'))) reasons.push('persisted OCR worker paths must use root repository ownership');
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('persisted OCR safety is not anchored to the authenticated 6401 baseline');
  if (headSha === PERSISTED_OCR_SAFETY_PREDECESSOR_SHA) reasons.push('persisted OCR safety head is not newer than its exact predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(PERSISTED_OCR_SAFETY_PATHS)) reasons.push('persisted OCR safety path set differs from the reviewed four-file patch');
  try {
    exec('git', ['merge-base', '--is-ancestor', PERSISTED_OCR_SAFETY_PREDECESSOR_SHA, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false });
  } catch { reasons.push('persisted OCR safety predecessor is not an ancestor of the candidate head'); }
  const predecessorMismatches = Object.entries(PERSISTED_OCR_SAFETY_BLOBS)
    .filter(([path, expected]) => readPathBlob(PERSISTED_OCR_SAFETY_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push('persisted OCR safety preimages differ from the reviewed predecessor: ' + predecessorMismatches.join(', '));
  const candidateMismatches = Object.entries(PERSISTED_OCR_SAFETY_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !==
      (completedReadProducerVerification?.eligible && Object.hasOwn(COMPLETED_READ_PRODUCER_BLOBS, path)
        ? COMPLETED_READ_PRODUCER_BLOBS[path].candidate : expected.candidate))
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push('persisted OCR safety candidates differ from the root-reviewed patch: ' + candidateMismatches.join(', '));
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyLegacyPublicBrowserScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => LEGACY_PUBLIC_BROWSER_PATHS.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('legacy public browser corrections are not anchored to the authenticated 6401 baseline');
  if (headSha === LEGACY_PUBLIC_BROWSER_PREDECESSOR_SHA) reasons.push('legacy public browser head is not newer than its exact predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(LEGACY_PUBLIC_BROWSER_PATHS)) reasons.push('legacy public browser path set differs from the reviewed two-test patch');
  try {
    exec('git', ['merge-base', '--is-ancestor', LEGACY_PUBLIC_BROWSER_PREDECESSOR_SHA, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false });
  } catch { reasons.push('legacy public browser predecessor is not an ancestor of the candidate head'); }
  const predecessorMismatches = Object.entries(LEGACY_PUBLIC_BROWSER_BLOBS)
    .filter(([path, expected]) => readPathBlob(LEGACY_PUBLIC_BROWSER_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push('legacy public browser preimages differ from the reviewed predecessor: ' + predecessorMismatches.join(', '));
  const candidateMismatches = Object.entries(LEGACY_PUBLIC_BROWSER_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !== expected.candidate)
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push('legacy public browser candidates differ from the root-reviewed corrections: ' + candidateMismatches.join(', '));
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyDocsPricingScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicEditorialVerification = null, publicUiRepairVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => DOCS_PRICING_FEATURE_PATHS.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('Docs/pricing candidate is not anchored to the authenticated 6401 baseline');
  if (JSON.stringify(featurePaths) !== JSON.stringify([...DOCS_PRICING_FEATURE_PATHS].sort())) reasons.push('Docs/pricing path set differs from the exact reviewed six-file patch');
  if (headSha === DOCS_PRICING_PREDECESSOR_SHA) reasons.push('Docs/pricing candidate head is not newer than its reviewed predecessor');
  const anchorMismatches = Object.entries(docsPricingBlobs)
    .filter(([path, expected]) => readPathBlob(repairAnchorSha, path, repoRoot, exec) !== expected.anchor)
    .map(([path]) => path);
  if (anchorMismatches.length) reasons.push(`Docs/pricing anchor blobs differ from reviewed preimages: ${anchorMismatches.join(', ')}`);
  const predecessorMismatches = Object.entries(docsPricingBlobs)
    .filter(([path, expected]) => readPathBlob(DOCS_PRICING_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push(`Docs/pricing predecessor blobs differ from reviewed preimages: ${predecessorMismatches.join(', ')}`);
  const candidateMismatches = Object.entries(docsPricingBlobs)
    .filter(([path, expected]) => {
      const actual = readPathBlob(headSha, path, repoRoot, exec);
      const exactEditorialVariant = publicEditorialVerification?.eligible &&
        actual === (publicUiRepairVerification?.eligible && Object.hasOwn(PUBLIC_UI_REPAIR_BLOBS, path)
          ? PUBLIC_UI_REPAIR_BLOBS[path].candidate : PUBLIC_EDITORIAL_SOURCE_BLOBS[path]?.candidate);
      return actual !== expected.candidate && !exactEditorialVariant;
    })
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push(`Docs/pricing candidate blobs differ from reviewed patch: ${candidateMismatches.join(', ')}`);
  return { eligible: reasons.length === 0, reasons, featurePaths, anchorMismatches, predecessorMismatches, candidateMismatches };
}

export function verifyMobileNavContrastEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicEditorialVerification = null, publicUiRepairVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => MOBILE_NAV_CONTRAST_PATHS.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('mobile navigation contrast fix is not anchored to the authenticated 6401 baseline');
  if (JSON.stringify(featurePaths) !== JSON.stringify([...MOBILE_NAV_CONTRAST_PATHS].sort())) reasons.push('mobile navigation contrast path set differs from the reviewed CSS/test pair');
  if (headSha === MOBILE_NAV_CONTRAST_PREDECESSOR_SHA) reasons.push('mobile navigation contrast candidate head is not newer than its reviewed predecessor');
  const anchorMismatches = Object.entries(MOBILE_NAV_CONTRAST_BLOBS)
    .filter(([path, expected]) => readPathBlob(repairAnchorSha, path, repoRoot, exec) !== expected.anchor)
    .map(([path]) => path);
  if (anchorMismatches.length) reasons.push(`mobile navigation anchor blobs differ from reviewed preimages: ${anchorMismatches.join(', ')}`);
  const predecessorMismatches = Object.entries(MOBILE_NAV_CONTRAST_BLOBS)
    .filter(([path, expected]) => readPathBlob(MOBILE_NAV_CONTRAST_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push(`mobile navigation predecessor blobs differ from reviewed preimages: ${predecessorMismatches.join(', ')}`);
  const candidateMismatches = Object.entries(MOBILE_NAV_CONTRAST_BLOBS)
    .filter(([path, expected]) => {
      const actual = readPathBlob(headSha, path, repoRoot, exec);
      const exactEditorialVariant = publicEditorialVerification?.eligible &&
        actual === (publicUiRepairVerification?.eligible && Object.hasOwn(PUBLIC_UI_REPAIR_BLOBS, path)
          ? PUBLIC_UI_REPAIR_BLOBS[path].candidate : PUBLIC_EDITORIAL_SOURCE_BLOBS[path]?.candidate);
      return actual !== expected.candidate && !exactEditorialVariant;
    })
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push(`mobile navigation candidate blobs differ from reviewed patch: ${candidateMismatches.join(', ')}`);
  return { eligible: reasons.length === 0, reasons, featurePaths, anchorMismatches, predecessorMismatches, candidateMismatches };
}

export function verifyGoogleViewerAclScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, googleDriveAclRefreshVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => GOOGLE_VIEWER_ACL_FEATURE_PATHS.includes(path)))].sort();
  const expectedPaths = [...GOOGLE_VIEWER_ACL_FEATURE_PATHS].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('Google Viewer ACL candidate is not anchored to the authenticated 6401 baseline');
  if (headSha === GOOGLE_VIEWER_ACL_PREDECESSOR_SHA) reasons.push('Google Viewer ACL candidate head is not newer than its reviewed predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(expectedPaths)) reasons.push('Google Viewer ACL path set differs from the exact reviewed Google Viewer ACL patch');
  try {
    exec('git', ['merge-base', '--is-ancestor', GOOGLE_VIEWER_ACL_PREDECESSOR_SHA, headSha], {
      cwd: repoRoot, stdio: 'pipe', shell: false,
    });
  } catch {
    reasons.push('Google Viewer ACL predecessor is not an ancestor of the candidate head');
  }
  const predecessorMismatches = Object.entries(GOOGLE_VIEWER_ACL_PREIMAGE_BLOBS)
    .filter(([path, expected]) => readPathBlob(GOOGLE_VIEWER_ACL_PREDECESSOR_SHA, path, repoRoot, exec) !== expected)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push(`Google Viewer ACL predecessor blobs differ from reviewed preimages: ${predecessorMismatches.join(', ')}`);
  const candidateMismatches = Object.entries(GOOGLE_VIEWER_ACL_FINAL_BLOBS)
    .filter(([path, expected]) => {
      const actual = readPathBlob(headSha, path, repoRoot, exec);
      const exactRefreshVariant = googleDriveAclRefreshVerification?.eligible &&
        GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path) &&
        actual === GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS[path]?.candidate;
      return actual !== expected && !exactRefreshVariant;
    })
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push(`Google Viewer ACL candidate blobs differ from reviewed patch: ${candidateMismatches.join(', ')}`);
  const registeredAclMigration = changedPaths.map(normalizePath)
    .filter(path => /^supabase\/migrations\/[^/]*google[^/]*viewer[^/]*\.sql$/i.test(path));
  if (registeredAclMigration.length) reasons.push('Google Viewer ACL SQL must remain an unregistered draft during this phase');
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyGoogleDriveAclRefreshScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => GOOGLE_DRIVE_ACL_REFRESH_FEATURE_PATHS.includes(path)))].sort();
  const expectedPaths = [...GOOGLE_DRIVE_ACL_REFRESH_FEATURE_PATHS].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('Google Drive ACL refresh is not anchored to the authenticated 6401 baseline');
  if (headSha === GOOGLE_DRIVE_ACL_REFRESH_PREDECESSOR_SHA) reasons.push('Google Drive ACL refresh head is not newer than its exact predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(expectedPaths)) reasons.push('Google Drive ACL refresh path set differs from the exact reviewed patch chain');
  try {
    exec('git', ['merge-base', '--is-ancestor', GOOGLE_DRIVE_ACL_REFRESH_PREDECESSOR_SHA, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false });
  } catch { reasons.push('Google Drive ACL refresh predecessor is not an ancestor of the candidate head'); }
  const predecessorMismatches = Object.entries(GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(GOOGLE_DRIVE_ACL_REFRESH_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push('Google Drive ACL refresh preimages differ from the reviewed predecessor: ' + predecessorMismatches.join(', '));
  const candidateMismatches = Object.entries(GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !== expected.candidate)
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push('Google Drive ACL refresh candidates differ from the reviewed patch chain: ' + candidateMismatches.join(', '));
  const registeredArtifacts = changedPaths.map(normalizePath).filter(path => /^supabase\/migrations\/[^/]*google_drive_acl_refresh_queue\.sql$/i.test(path) || path === 'supabase/tests/google_drive_acl_refresh_queue.sql');
  if (registeredArtifacts.length) reasons.push('Google Drive ACL refresh SQL must remain an unregistered draft');
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyAsyncCompileJobAuthorityScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => ASYNC_COMPILE_JOB_AUTHORITY_PATHS.includes(path)))].sort();
  const expectedPaths = [...ASYNC_COMPILE_JOB_AUTHORITY_PATHS].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('async compile-job authority is not anchored to the authenticated 6401 baseline');
  if (headSha === ASYNC_COMPILE_JOB_AUTHORITY_PREDECESSOR_SHA) reasons.push('async compile-job authority candidate head is not newer than its reviewed predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(expectedPaths)) reasons.push('async compile-job authority path set differs from the exact reviewed patch chain');
  try {
    exec('git', ['merge-base', '--is-ancestor', ASYNC_COMPILE_JOB_AUTHORITY_PREDECESSOR_SHA, headSha], {
      cwd: repoRoot, stdio: 'pipe', shell: false,
    });
  } catch {
    reasons.push('async compile-job authority predecessor is not an ancestor of the candidate head');
  }
  const candidateMismatches = Object.entries(ASYNC_COMPILE_JOB_AUTHORITY_FINAL_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !== expected)
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push(`async compile-job authority candidate blobs differ from the reviewed patch chain: ${candidateMismatches.join(', ')}`);
  const registeredMigrations = changedPaths.map(normalizePath)
    .filter(path => /^supabase\/migrations\/[^/]*compile[_-]job[^/]*viewer[^/]*authority[^/]*\.sql$/i.test(path));
  if (registeredMigrations.length) reasons.push('async compile-job authority SQL must remain an unregistered draft for disposable rehearsal');
  return { eligible: reasons.length === 0, reasons, featurePaths, candidateMismatches, registeredMigrations };
}

function verifyExactSourceStack({ repairAnchorSha, headSha, changedPaths, repoRoot, exec = execFileSync }, predecessor, blobs) {
  const expectedPaths = Object.keys(blobs).sort();
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => expectedPaths.includes(path)))].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('source stack is not anchored to the authenticated 6401 baseline');
  if (headSha === predecessor) reasons.push('source stack head equals its predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(expectedPaths)) reasons.push('source stack is incomplete');
  if (changedPaths.some(raw => raw.startsWith('nextjs/') && expectedPaths.includes(normalizePath(raw)) && selectorRepositoryPath(raw) === normalizePath(raw))) reasons.push('source stack has incorrect root path ownership');
  try { exec('git', ['merge-base', '--is-ancestor', predecessor, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false }); }
  catch { reasons.push('exact source predecessor is not an ancestor'); }
  const predecessorMismatches = expectedPaths.filter(path => readPathBlob(predecessor, path, repoRoot, exec) !== blobs[path].predecessor);
  const candidateMismatches = expectedPaths.filter(path => readPathBlob(headSha, path, repoRoot, exec) !== blobs[path].candidate);
  if (predecessorMismatches.length) reasons.push('source preimages differ from the exact predecessor');
  if (candidateMismatches.length) reasons.push('source candidates differ from the exact reviewed stack');
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches };
}

export function verifyPublicUiRepairScopeEvidence(args) {
  const result = verifyExactSourceStack(args, PUBLIC_UI_REPAIR_PREDECESSOR_SHA, PUBLIC_UI_REPAIR_BLOBS);
  const changedFromPredecessor = PUBLIC_UI_REPAIR_PATHS.filter(path => readPathBlob(args.headSha, path, args.repoRoot, args.exec ?? execFileSync) !== PUBLIC_UI_REPAIR_BLOBS[path].predecessor);
  return { ...result, changedFromPredecessor };
}

export function verifyCompletedReadProducerScopeEvidence(args) {
  const result = verifyExactSourceStack(args, COMPLETED_READ_PRODUCER_PREDECESSOR_SHA, COMPLETED_READ_PRODUCER_BLOBS);
  if (args.changedPaths.map(normalizePath).some(path => /^supabase\/migrations\/[^/]*completed[_-]read[_-]proof[^/]*\.sql$/i.test(path))) result.reasons.push('completed-read SQL is a draft, not a production migration');
  return { ...result, eligible: result.reasons.length === 0 };
}

export function verifyWorkspaceIntakeLayoutScopeEvidence(args) {
  return verifyExactSourceStack(args, WORKSPACE_INTAKE_LAYOUT_PREDECESSOR_SHA, WORKSPACE_INTAKE_LAYOUT_BLOBS);
}

export function verifyIntakeTriageScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, workspaceIntakeLayoutVerification = null, exec = execFileSync }) {
  const featurePaths = [...new Set(changedPaths.map(normalizePath).filter(path => INTAKE_TRIAGE_FEATURE_PATHS.includes(path)))].sort();
  const expectedPaths = [...INTAKE_TRIAGE_FEATURE_PATHS].sort();
  const reasons = [];
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) reasons.push('intake triage is not anchored to the authenticated 6401 full-pass baseline');
  if (headSha === INTAKE_TRIAGE_PREDECESSOR_SHA) reasons.push('intake triage head is not newer than its exact reviewed predecessor');
  if (JSON.stringify(featurePaths) !== JSON.stringify(expectedPaths)) reasons.push('intake triage path set differs from the exact reviewed 39-file candidate');
  try {
    exec('git', ['merge-base', '--is-ancestor', INTAKE_TRIAGE_PREDECESSOR_SHA, headSha], { cwd: repoRoot, stdio: 'pipe', shell: false });
  } catch { reasons.push('intake triage predecessor is not an ancestor of the candidate head'); }
  const predecessorMismatches = Object.entries(INTAKE_TRIAGE_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(INTAKE_TRIAGE_PREDECESSOR_SHA, path, repoRoot, exec) !== expected.predecessor)
    .map(([path]) => path);
  if (predecessorMismatches.length) reasons.push('intake triage predecessor blobs differ from reviewed preimages: ' + predecessorMismatches.join(', '));
  const candidateMismatches = Object.entries(INTAKE_TRIAGE_SOURCE_BLOBS)
    .filter(([path, expected]) => readPathBlob(headSha, path, repoRoot, exec) !==
      (workspaceIntakeLayoutVerification?.eligible && path === INTAKE_TRIAGE_BROWSER_FILE
        ? WORKSPACE_INTAKE_LAYOUT_BLOBS[path].candidate : expected.candidate))
    .map(([path]) => path);
  if (candidateMismatches.length) reasons.push('intake triage candidate blobs differ from reviewed patch: ' + candidateMismatches.join(', '));
  const registeredMigrations = changedPaths.map(normalizePath)
    .filter(path => /^supabase\/migrations\/[^/]*intake[_-]triage[^/]*\.sql$/i.test(path));
  if (registeredMigrations.length) reasons.push('intake triage SQL must remain an unregistered draft for disposable rehearsal');
  return { eligible: reasons.length === 0, reasons, featurePaths, predecessorMismatches, candidateMismatches, registeredMigrations };
}

export function buildRepairPlan({ pullRequestBaseSha, repairAnchorSha, headSha, pullRequest, changedPaths, workspaceSourceVerification = null, docsPricingVerification = null, mobileNavVerification = null, googleViewerAclVerification = null, googleDriveAclRefreshVerification = null, asyncCompileJobAuthorityVerification = null, intakeTriageVerification = null, publicEditorialVerification = null, legacyPublicBrowserVerification = null, persistedOcrSafetyVerification = null, workspaceIntakeLayoutVerification = null, completedReadProducerVerification = null, publicUiRepairVerification = null }) {
  if (!sha(pullRequestBaseSha) || !sha(repairAnchorSha) || !sha(headSha)) {
    throw new Error('Repair scope requires exact PR base, audited anchor, and head SHAs.');
  }
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) throw new Error('Repair scope anchor is not the authenticated 6401 full-pass anchor.');
  const paths = [...new Set(changedPaths.map(normalizePath))].sort();
  const groups = new Set();
  const unitFiles = new Set();
  const browserFiles = new Set();
  const unknownPaths = [];
  const qualificationReasons = new Set(['selector/workflow qualification has not yet been rerun on this head']);
  let broader = false;
  let workflowConfigChanged = false;
  let selectorChanged = false;
  let runDetailIntegrity = false;
  let databaseEvidenceInvalidated = false;

  const publicUiRepairChanged = Boolean(publicUiRepairVerification?.changedFromPredecessor?.length);
  if (publicUiRepairChanged) {
    groups.add('public-ui-browser-repair');
    for (const file of ['e2e/site-nav.spec.ts', 'e2e/launch-qa-mobile-nav.spec.ts', 'e2e/premium-craft.spec.ts']) browserFiles.add(file);
    if (!publicUiRepairVerification?.eligible) {
      broader = true;
      qualificationReasons.add('public UI repair did not match its complete exact four-file stack');
    }
  }

  const completedReadProducerChanged = paths.some(path => COMPLETED_READ_PRODUCER_TRIGGER_PATHS.includes(path));
  if (completedReadProducerChanged) {
    groups.add('completed-read-producer-draft');
    groups.add('database-contract');
    databaseEvidenceInvalidated = true;
    for (const file of COMPLETED_READ_PRODUCER_UNIT_FILES) unitFiles.add(file);
    if (!completedReadProducerVerification?.eligible) {
      broader = true;
      qualificationReasons.add('completed-read producer draft did not match its complete exact fifteen-file source stack');
    }
  }

  const workspaceIntakeLayoutChanged = paths.some(path => WORKSPACE_INTAKE_LAYOUT_TRIGGER_PATHS.includes(path));
  if (workspaceIntakeLayoutChanged) {
    groups.add('workspace-intake-layout');
    for (const file of WORKSPACE_INTAKE_LAYOUT_UNIT_FILES) unitFiles.add(file);
    browserFiles.add(WORKSPACE_INTAKE_LAYOUT_BROWSER_FILE);
    browserFiles.add(INTAKE_TRIAGE_BROWSER_FILE);
    if (!workspaceIntakeLayoutVerification?.eligible) {
      broader = true;
      qualificationReasons.add('workspace intake layout did not match its complete exact four-file source stack');
    }
  }

  const persistedOcrSafetyChanged = paths.some(path => PERSISTED_OCR_SAFETY_PATHS.includes(path));
  if (persistedOcrSafetyChanged) {
    groups.add('persisted-ocr-safety');
    if (!persistedOcrSafetyVerification?.eligible) {
      broader = true;
      qualificationReasons.add('persisted OCR safety did not match its exact reviewed predecessor/blob/path policy');
    }
  }

  const legacyPublicBrowserChanged = paths.some(path => LEGACY_PUBLIC_BROWSER_PATHS.includes(path));
  if (legacyPublicBrowserChanged) {
    groups.add('legacy-public-browser-contracts');
    for (const file of LEGACY_PUBLIC_BROWSER_PATHS) browserFiles.add(file);
    if (!legacyPublicBrowserVerification?.eligible) {
      broader = true;
      qualificationReasons.add('legacy public browser corrections did not match their exact reviewed predecessor/blob/path policy');
    }
  }

  const publicEditorialChanged = paths.some(path => PUBLIC_EDITORIAL_TRIGGER_PATHS.includes(path));
  if (publicEditorialChanged) {
    groups.add('public-editorial-ui');
    for (const file of publicEditorialUnitTests) unitFiles.add(file);
    for (const file of publicEditorialBrowserTests) browserFiles.add(file);
    if (!publicEditorialVerification?.eligible) {
      broader = true;
      qualificationReasons.add('public editorial UI did not match its exact reviewed predecessor/blob/path policy');
    }
  }

  const mobileNavContrastChanged = paths.some(path => MOBILE_NAV_CONTRAST_PATHS.includes(path));
  if (mobileNavContrastChanged) {
    groups.add('mobile-nav-contrast');
    if (!mobileNavVerification?.eligible) {
      broader = true;
      qualificationReasons.add('mobile navigation contrast candidate did not match its exact reviewed CSS/test blob policy');
    }
  }

  const googleViewerAclChanged = paths.some(path =>
    GOOGLE_VIEWER_ACL_FEATURE_PATHS.includes(path) &&
    !GOOGLE_VIEWER_ACL_WORKSPACE_OVERLAP_PATHS.has(path) &&
    !(googleDriveAclRefreshVerification?.eligible && GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path)));
  if (googleViewerAclChanged) {
    groups.add('google-viewer-acl');
    for (const file of GOOGLE_VIEWER_ACL_UNIT_TESTS) unitFiles.add(file);
    if (!googleViewerAclVerification?.eligible) {
      broader = true;
      qualificationReasons.add('Google Viewer ACL candidate did not match its exact reviewed predecessor/blob/path policy');
    }
  }
  const googleDriveAclRefreshChanged = paths.some(path => GOOGLE_DRIVE_ACL_REFRESH_TRIGGER_PATHS.includes(path));
  if (googleDriveAclRefreshChanged) {
    groups.add('google-drive-acl-refresh');
    groups.add('database-contract');
    for (const file of GOOGLE_DRIVE_ACL_REFRESH_UNIT_TESTS) unitFiles.add(file);
    unitFiles.add('lib/pgtap-fixtures.test.ts');
    databaseEvidenceInvalidated = true;
    if (!googleDriveAclRefreshVerification?.eligible) {
      broader = true;
      qualificationReasons.add('Google Drive ACL refresh candidate did not match its exact predecessor/blob/path policy');
    }
  }
  const intakeTriageChanged = paths.some(path => INTAKE_TRIAGE_TRIGGER_PATHS.includes(path));
  if (intakeTriageChanged) {
    groups.add('intake-triage');
    groups.add('database-contract');
    for (const file of INTAKE_TRIAGE_UNIT_TESTS) unitFiles.add(file);
    for (const file of INTAKE_TRIAGE_EXISTING_REGRESSION_TESTS) unitFiles.add(file);
    unitFiles.add('lib/pgtap-fixtures.test.ts');
    browserFiles.add(INTAKE_TRIAGE_BROWSER_FILE);
    databaseEvidenceInvalidated = true;
    if (!intakeTriageVerification?.eligible) {
      broader = true;
      qualificationReasons.add('intake triage candidate did not match its exact reviewed predecessor/blob/path policy');
    }
  }

  const asyncCompileJobAuthorityChanged = paths.some(path => ASYNC_COMPILE_JOB_AUTHORITY_PATHS.includes(path));
  if (asyncCompileJobAuthorityChanged) {
    groups.add('async-compile-job-authority');
    for (const file of ASYNC_COMPILE_JOB_AUTHORITY_UNIT_TESTS) unitFiles.add(file);
    if (!asyncCompileJobAuthorityVerification?.eligible) {
      broader = true;
      qualificationReasons.add('async compile-job authority candidate did not match its exact reviewed predecessor/blob/path policy');
    }
  }
  const docsPricingChanged = paths.some(path => DOCS_PRICING_TRIGGER_PATHS.includes(path));
  if (docsPricingChanged) {
    groups.add('docs-pricing-layout');
    for (const file of docsPricingUnitTests) unitFiles.add(file);
    for (const file of docsPricingBrowserTests) browserFiles.add(file);
    if (!docsPricingVerification?.eligible) {
      broader = true;
      qualificationReasons.add('Docs/pricing candidate did not match its exact reviewed six-file/blob policy');
    }
  }
  const workspaceSourceChanged = paths.some(path => WORKSPACE_SOURCE_FEATURE_PATHS.includes(path));
  const workspaceScopedConfigChanged = paths.includes(WORKSPACE_SOURCE_REPAIR_CONFIG);
  if (workspaceSourceChanged || workspaceScopedConfigChanged) {
    groups.add('workspace-source-observation');
    for (const file of WORKSPACE_SOURCE_UNIT_FILES) unitFiles.add(file);
    browserFiles.add(WORKSPACE_SOURCE_BROWSER_FILE);
    if (!workspaceSourceVerification?.eligible) {
      broader = true;
      qualificationReasons.add('workspace source candidate did not match its exact reviewed blob/path policy');
    }
  }
  for (const path of paths) {
    let matched = false;
    if (completedReadProducerVerification?.eligible && COMPLETED_READ_PRODUCER_PATHS.includes(path)) continue;
    if (workspaceIntakeLayoutVerification?.eligible && WORKSPACE_INTAKE_LAYOUT_PATHS.includes(path)) continue;
    if (persistedOcrSafetyVerification?.eligible && PERSISTED_OCR_SAFETY_PATHS.includes(path)) matched = true;
    if (publicEditorialChanged && PUBLIC_EDITORIAL_TRIGGER_PATHS.includes(path)) matched = true;
    if (intakeTriageChanged && INTAKE_TRIAGE_FEATURE_PATHS.includes(path)) continue;
    if (/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/i.test(path)) {
      groups.add('workflow-static');
      workflowConfigChanged = true;
      matched = true;
    }
    if (/^scripts\/(?:repair-scope|repair-scope-gate|repair-test-report|run-repair-check|verify-repair-workflows|ci-repair-evidence)(\.test)?\.mjs$|^scripts\/fixtures\/(?:current-foundation-residual-workflow-paths\.json|ci-repair-evidence-policy\.json|ci-repair-evidence-source\.json)$/i.test(path) || path === 'vitest.repair-scope.async.config.ts') {
      groups.add('selector-config');
      qualificationReasons.add('selector changed');
      selectorChanged = true;
      matched = true;
    }
    if (path === WORKSPACE_SOURCE_REPAIR_CONFIG) {
      groups.add('workspace-source-observation');
      matched = true;
    }
    if (WORKSPACE_SOURCE_FEATURE_PATHS.includes(path)) {
      groups.add('workspace-source-observation');
      matched = true;
    }

    if (DOCS_PRICING_TRIGGER_PATHS.includes(path)) {
      groups.add('docs-pricing-layout');
      matched = true;
    }
    if (GOOGLE_DRIVE_ACL_REFRESH_TRIGGER_PATHS.includes(path) ||
      (googleDriveAclRefreshVerification?.eligible && GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path))) {
      groups.add('google-drive-acl-refresh');
      matched = true;
    }
    if (GOOGLE_VIEWER_ACL_FEATURE_PATHS.includes(path) &&
      !(googleDriveAclRefreshVerification?.eligible && GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path))) {
      groups.add('google-viewer-acl');
      matched = true;
    }
    if (ASYNC_COMPILE_JOB_AUTHORITY_PATHS.includes(path)) {
      groups.add('async-compile-job-authority');
      matched = true;
    }
    if (path === 'supabase/drafts/google-viewer-principal-boundary.sql' ||
      path === 'supabase/tests/google_viewer_principal_boundary.sql' ||
      path === 'supabase/drafts/compile-job-viewer-authority.sql' ||
      path === 'supabase/tests/compile_job_viewer_authority.sql') {
      groups.add('database-contract');
      if (path.startsWith('supabase/drafts/compile-job-') || path === 'supabase/tests/compile_job_viewer_authority.sql') {
        groups.add('async-compile-job-authority');
      }
      unitFiles.add('lib/pgtap-fixtures.test.ts');
      databaseEvidenceInvalidated = true;
      matched = true;
    }
    if (path === 'app/api/openapi/route.ts') {
      groups.add('openapi');
      for (const file of baselineVitest.filter(file => /openapi|docs|retrieval/.test(file))) unitFiles.add(file);
      matched = true;
    }
    if (path === 'lib/docs-content.ts') {
      groups.add('docs');
      for (const file of baselineVitest.filter(file => /docs|retrieval/.test(file))) unitFiles.add(file);
      matched = true;
    }
    // These two exact contract readers feed the API reference and documentation examples.
    // Keep this mapping explicit: other lib production files remain unknown and fail closed.
    if (path === 'lib/api-reference.ts' || path === 'lib/docs-endpoints.ts') {
      groups.add('docs');
      groups.add('openapi');
      for (const file of docsContractTests) unitFiles.add(file);
      matched = true;
    }
    if (/^app\/api\/v1\/uploads\/(approval(?:\/cancel)?|confirm|release)\/route\.ts$/i.test(path)) {
      groups.add('alias-auth'); groups.add('upload-intake');
      for (const file of [...baselineAuth, ...uploadTests]) unitFiles.add(file);
      matched = true;
    }
    // Known intake residuals have direct route, contract, and error-code suites.
    if (/^app\/api\/uploads\/(approval|confirm)\/route\.ts$/i.test(path)) {
      groups.add('upload-intake');
      for (const file of uploadTests) unitFiles.add(file);
      matched = true;
    }
    if (path === 'app/api/uploads/capability/route.ts') {
      groups.add('upload-intake');
      for (const file of [...uploadTests, 'lib/source-intake.test.ts']) unitFiles.add(file);
      matched = true;
    }
    if (path === 'app/workspace/page.tsx') {
      groups.add('workspace-ui');
      browserFiles.add('e2e/failure-states-audit.spec.ts');
      matched = true;
    }
    if (['app/chrome-v2.css', 'app/paper-product.css', 'lib/site-navigation.ts'].includes(path)) {
      groups.add('site-chrome');
      for (const file of siteNavigationTests) unitFiles.add(file);
      unitFiles.add(sharedVisualRegressionTest);
      if (path === 'app/paper-product.css') unitFiles.add('lib/landing-v2-page.test.ts');
      for (const file of responsiveNavigationBrowsers) browserFiles.add(file);
      matched = true;
    }
    if (['components/marketing-consent.module.css', 'components/marketing-consent.tsx'].includes(path)) {
      groups.add('marketing-consent');
      unitFiles.add('lib/marketing-analytics.test.ts');
      browserFiles.add('e2e/marketing-consent.spec.ts');
      matched = true;
    }
    if (path === 'components/compile-stage-player.tsx') {
      groups.add('film-motion-control');
      unitFiles.add('lib/film-motion-control.test.ts');
      browserFiles.add('e2e/landing-hero-mobile.spec.ts');
      matched = true;
    }
    if (path === 'docs/LANDING_V2_2026-09-19.md') {
      groups.add('landing-film-continuity');
      unitFiles.add('lib/landing-v2-traceability.test.ts');
      matched = true;
    }
    if (['app/landing-v2.css', 'components/landing-v2/landing-page.tsx',
      'components/landing-v2/hero-film.tsx', 'components/landing-v2/hero-film-disclosure.tsx'].includes(path)) {
      for (const file of landingLegacyRegressionTests) unitFiles.add(file);
    }
    if (path === 'app/landing-v2.css') {
      groups.add('landing-film-continuity');
      unitFiles.add('lib/landing-v2-recompile.test.ts');
      unitFiles.add('lib/landing-v2-tokens.test.ts');
      browserFiles.add('e2e/landing-hero-mobile.spec.ts');
      matched = true;
    }
    if (path === 'components/landing-v2/landing-page.tsx') {
      groups.add('landing-film-continuity');
      unitFiles.add('lib/landing-v2-recompile.test.ts');
      unitFiles.add('lib/landing-v2-page.test.ts');
      browserFiles.add('e2e/landing-hero-mobile.spec.ts');
      matched = true;
    }
    if (path === 'components/landing-v2/hero-film.tsx') {
      groups.add('landing-film-continuity');
      unitFiles.add('lib/landing-v2-recompile.test.ts');
      unitFiles.add('lib/film-motion-control.test.ts');
      browserFiles.add('e2e/landing-hero-mobile.spec.ts');
      matched = true;
    }
    if (path === 'components/landing-v2/hero-film-disclosure.tsx') {
      groups.add('landing-film-continuity');
      unitFiles.add('lib/landing-v2-recompile.test.ts');
      unitFiles.add('lib/film-motion-control.test.ts');
      matched = true;
    }
    if (/^e2e\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.spec\.ts$/i.test(path)) {
      groups.add('browser-regression');
      browserFiles.add(path);
      if (!reviewedBrowserFiles.has(path) && !(legacyPublicBrowserVerification?.eligible && LEGACY_PUBLIC_BROWSER_PATHS.includes(path))) {
        groups.add('unknown');
        unknownPaths.push(path);
        broader = true;
      }
      if (path === 'e2e/detail-integrity.spec.ts') {
        groups.add('detail-integrity');
        runDetailIntegrity = true;
      }
      matched = true;
    }
    if (/^lib\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.test\.ts$/i.test(path)) {
      groups.add('unit-regression');
      unitFiles.add(path);
      matched = true;
    }
    if (/^lib\/api-error-codes\.ts$/i.test(path)) {
      groups.add('api-error-contract'); unitFiles.add('lib/api-error-codes.test.ts'); matched = true;
    }
    if (/^lib\/(intake-approval|upload-confirm-route|upload-release-route)\.ts$/i.test(path)) {
      groups.add('upload-intake'); for (const file of uploadTests) unitFiles.add(file); matched = true;
    }
    if (/^supabase\/(migrations|tests)\/[A-Za-z0-9_.-]+\.sql$/i.test(path)) {
      groups.add('database-contract');
      unitFiles.add('lib/pgtap-fixtures.test.ts');
      databaseEvidenceInvalidated = true;
      matched = true;
    }

    // Shared identity, billing, parser/schema, lockfile/toolchain, and unknown paths
    // require the hermetic broader unit run. Workflow edits only add release debt
    // and use the dedicated static checker; they do not fan out all 6k tests.
    if (/(^|\/)(auth|billing|middleware|session|entitlement)(\/|\.)|(^|\/)(auth|billing)[^/]*\.(ts|tsx)$/i.test(path)) {
      groups.add('shared-auth-billing'); broader = true; matched = true;
      for (const file of SHARED_AUTH_BILLING_UNIT_TESTS) unitFiles.add(file);
    }
    if (/(^|\/)(schema|schemas|parser|parsers|compiler)(\/|\.)|openapi\.(json|ya?ml)$/i.test(path)) {
      groups.add('schema-parser'); broader = true; matched = true;
      if (/(^|\/)(schema|schemas)(\/|\.)|\.sql$/i.test(path)) databaseEvidenceInvalidated = true;
    }
    if (/(^|\/)(pnpm-lock\.yaml|package\.json|pnpm-workspace\.yaml|tsconfig[^/]*\.json|vitest\.config\.[^/]+)$/i.test(path)) {
      groups.add('toolchain'); broader = true; matched = true;
    }
    if (!matched) { groups.add('unknown'); unknownPaths.push(path); broader = true; }
  }

  if (workflowConfigChanged) qualificationReasons.add('workflow config changed; full CI/Launch still required on the pull request');
  const plan = {
    schemaVersion: 1,
    repository: '0ssol1620-byte/tavonel-saas-foundation',
    pullRequest: Number(pullRequest),
    pullRequestBaseSha,
    repairAnchorSha,
    headSha,
    selector: 'foundation-repair-anchor-6401-v2',
    source: 'authenticated full-pass anchor tree diff; PR-base release debt tracked separately',
    changedPaths: paths,
    groups: [...groups].sort(),
    workspaceSourceSelection: workspaceSourceChanged || workspaceScopedConfigChanged
      ? { unitFiles: [...WORKSPACE_SOURCE_UNIT_FILES], browserFiles: [WORKSPACE_SOURCE_BROWSER_FILE], evidence: workspaceSourceVerification }
      : null,
    docsPricingSelection: docsPricingChanged
      ? { unitFiles: docsPricingUnitTests, browserFiles: docsPricingBrowserTests, evidence: docsPricingVerification }
      : null,
    googleViewerAclSelection: googleViewerAclChanged
      ? { unitFiles: [...GOOGLE_VIEWER_ACL_UNIT_TESTS], evidence: googleViewerAclVerification, sqlStatus: 'unregistered-draft-pending-disposable-pgtap' }
      : null,
    sharedAuthBillingSelection: groups.has('shared-auth-billing')
      ? { unitFiles: [...SHARED_AUTH_BILLING_UNIT_TESTS], execution: 'existing hermetic full Vitest includes both lib suites' }
      : null,
    googleDriveAclRefreshSelection: googleDriveAclRefreshChanged
      ? { unitFiles: [...new Set([...GOOGLE_DRIVE_ACL_REFRESH_UNIT_TESTS, 'lib/pgtap-fixtures.test.ts'])].sort(), evidence: googleDriveAclRefreshVerification, sqlStatus: 'unregistered-draft-pending-disposable-pgtap' }
      : null,
    asyncCompileJobAuthoritySelection: asyncCompileJobAuthorityChanged
      ? { unitFiles: [...ASYNC_COMPILE_JOB_AUTHORITY_UNIT_TESTS], evidence: asyncCompileJobAuthorityVerification, sqlStatus: 'unregistered-draft-pending-disposable-pgtap' }
      : null,
    intakeTriageSelection: intakeTriageChanged
      ? { unitFiles: [...new Set([...INTAKE_TRIAGE_UNIT_TESTS, ...INTAKE_TRIAGE_EXISTING_REGRESSION_TESTS, 'lib/pgtap-fixtures.test.ts'])].sort(), browserFiles: [INTAKE_TRIAGE_BROWSER_FILE], evidence: intakeTriageVerification, sqlStatus: 'unregistered-draft-pending-disposable-pgtap' }
      : null,
    publicEditorialSelection: publicEditorialChanged
      ? { unitFiles: publicEditorialUnitTests, browserFiles: publicEditorialBrowserTests, evidence: publicEditorialVerification }
      : null,
    legacyPublicBrowserSelection: legacyPublicBrowserChanged
      ? { browserFiles: [...LEGACY_PUBLIC_BROWSER_PATHS], evidence: legacyPublicBrowserVerification }
      : null,
    persistedOcrSafetySelection: persistedOcrSafetyChanged
      ? { evidence: persistedOcrSafetyVerification, verification: completedReadProducerVerification?.eligible
        ? 'normal worker npm test retains all eight safety suites and adds the ninth producer suite, plus tsc --noEmit; source admission is not runtime qualification'
        : 'normal eight-file worker npm test plus tsc --noEmit; source admission is not runtime qualification' }
      : null,
    publicUiRepairSelection: publicUiRepairChanged ? { evidence: publicUiRepairVerification, browserFiles: ['e2e/site-nav.spec.ts', 'e2e/launch-qa-mobile-nav.spec.ts', 'e2e/premium-craft.spec.ts'], screenshots: 'existing six paired public PNGs remain required' } : null,
    workspaceIntakeLayoutSelection: workspaceIntakeLayoutChanged
      ? { evidence: workspaceIntakeLayoutVerification, unitFiles: [...WORKSPACE_INTAKE_LAYOUT_UNIT_FILES], browserFiles: [WORKSPACE_INTAKE_LAYOUT_BROWSER_FILE, INTAKE_TRIAGE_BROWSER_FILE], capture: 'four exact synthetic mounted preflight artifacts; isolated setContent geometry is not a mounted capture' }
      : null,
    requireWorkspaceIntakeCapture: workspaceIntakeLayoutChanged && Boolean(workspaceIntakeLayoutVerification?.eligible),
    completedReadProducerSelection: completedReadProducerChanged
      ? { evidence: completedReadProducerVerification, unitFiles: [...COMPLETED_READ_PRODUCER_UNIT_FILES], worker: 'normal npm test includes the ninth completed-read producer suite, plus tsc --noEmit', sqlStatus: 'unregistered-draft-pending-disposable-pgtap', qualification: 'source admission only; no database execution, atomicity or race result claimed' }
      : null,
    runCdrWorkerChecks: persistedOcrSafetyChanged || completedReadProducerChanged,
    unknownPaths,
    unitFiles: broader ? [] : [...unitFiles].sort(),
    browserFiles: [...browserFiles].sort(),
    runDetailIntegrity,
    runWorkflowStaticGate: workflowConfigChanged || selectorChanged,
    runFullHermeticVitest: broader,
    runScriptContracts: broader,
    runDatabaseRehearsal: false,
    deferredGroups: groups.has('database-contract') ? ['database-contract'] : [],
    databaseRehearsalStatus: databaseEvidenceInvalidated
      ? 'invalidated-pending-rehearsal'
      : 'baseline-pgtap-passed-latest-migration-not-replayed-37172599535',
    requirePublicUiScreenshots: publicEditorialChanged || pairedPublicUiCandidatePaths.every(path => paths.includes(path)),
    broaderQualificationRequired: broader || workflowConfigChanged,
    fullQualification: 'pending',
    qualificationReasons: [...qualificationReasons],
    pendingFullDebt,
    pendingQualificationDebt: databaseEvidenceInvalidated ? ['database-contract'] : [],
    databaseBaselineEvidence,
    testedBaseline: {
      commit: TESTED_FULL_PASS_SHA,
      repairRunId: 37172599524,
      artifactId: 11291413396,
      artifactDigest: 'sha256:7a7714a0d711840f25155d2d70af321699bb48f1cb7a29b8ef132d8446bacbfd',
      scope: 'unit-regression and script-contract evidence only; release qualification remains pending',
    },
  };
  return plan;
}

// ---- Incremental affected-group map: verified baseline to head ----
// The cumulative 6401-anchor selection above stays the PR/full release debt record; this map neither runs nor clears it.
// Every changed endpoint since the verified baseline (both sides of a rename) must map to an owner group. An unsupported
// status, mode, path spelling, unmapped endpoint or absent owner check fails the whole map closed.
export const AFFECTED_PROFILE = 'affected-integration';
export const AFFECTED_BASELINE = Object.freeze({
  commit: '5dd95ed815719656fe09f1af10213a9ecf1119a8',
  tree: 'c0773387cfffdd334076c66a1f2013a6662c6578',
});
// Historical inputs at the baseline only: never full release and never current-head evidence.
export const AFFECTED_HISTORICAL_EVIDENCE = Object.freeze({
  headSha: '5dd95ed815719656fe09f1af10213a9ecf1119a8', treeSha: 'c0773387cfffdd334076c66a1f2013a6662c6578',
  repairRunId: 37696210200, repairJobId: 113048455173,
  databaseClassifierRunId: 37696210339, databaseClassifierJobId: 113048455870,
  nativeRaceRunId: 37696210268, nativeRaceAttempt: 1, nativeRaceAggregateJobId: 113049715999,
  nativeCases: Object.freeze({
    grant_revoke: Object.freeze({jobId:113048455419,receiptSha256:'a3df24b20c130ad98e641aeb42a8d991e3b636d87a2a4bda7231e945d96fef89',stageReceiptSha256:'9e51f2d574d45bc33a68b7dad3cc766b59864a2eb9249e2940480484a0a7775b'}),
    qualification_revoke: Object.freeze({jobId:113048455432,receiptSha256:'d6af5339255c5fb4bb09d7332c1bd7f259688e659dad464b047a4c71981b6188',stageReceiptSha256:'b3f2df147fc2d5b5f48300e3e23de698a0634250c4f4e661dd5970d53d112cb3'}),
    epoch: Object.freeze({jobId:113048455206,receiptSha256:'f85a7309999dc58e02bfa7cc3c2ca7de8882062782a9c2e503f2c38c22c9d5b9',stageReceiptSha256:'12be72c1aab9dab0964c4f49db7dd318433b572bbe959cf202a0c052b63768b4'}),
    delete: Object.freeze({jobId:113048455530,receiptSha256:'59568dea718db5b48e80615a575aede551e436183ab63f6e0f0273e3309a0bba',stageReceiptSha256:'b3f2df147fc2d5b5f48300e3e23de698a0634250c4f4e661dd5970d53d112cb3'}),
    same_replay: Object.freeze({jobId:113048455630,receiptSha256:'dc818b80b8bc0e6c294659cb1621d795351ec4ed0f9afc0262dc8662517b750d',stageReceiptSha256:'0ced497d8e2687261d8245b32989e9436cace3b996a5103aaf7bc6fddc9fd709'}),
    changed_replay: Object.freeze({jobId:113048455555,receiptSha256:'8c4e57c3ba2531ca28d27c6d31ba9e50a7d1353c04bd03d5910cd7814666b10f',stageReceiptSha256:'2e7dbf1f7f1b4082e87e166b509766e453b81c66f53fb1749908e5cfa277ed0c'}),
    member_fk: Object.freeze({jobId:113048455415,receiptSha256:'9d6768e5892f64cfb06f2e6bf595c73a8f951b18208b8cca6c45eedff5a82038',stageReceiptSha256:'12be72c1aab9dab0964c4f49db7dd318433b572bbe959cf202a0c052b63768b4'}),
  }),
  nativeDependencyHashes: Object.freeze({
    harness:'1067e8974bbc6f00c28e4bdbcc55e75f70b29f7ef0e1d1e29a9430b28a629a77',
    harnessTest:'f521d7f120fd732782f845c20bf1a9123740c337dd6587fe686752c8332d6f6a',
    harnessDoc:'67710769d4c7a91f04952430dd41c5c7ecc8aa248d3793473f9dcafdf13889e9',
    fixture:'561d43d6f1f2a6c26a66e7e050db7b196d209939f337d2c773951d23f031cc62',
    schema:'de039c9204ccb8fcefc659cdc090468ed3f8ae20d97fc18af96228e76897a4db',
  }),
  nativeLinuxDbCases: 7, status: 'historical evidence bound to the 5dd baseline only; not full release and not current-head evidence',
});
export const NATIVE_FRESH_RUN_REQUIRED = 'fresh-seven-case-native-run-required';
export const NATIVE_HISTORICAL_INPUT_REUSE = 'historical-input-reuse';
const affectedGroup = (group, match, { unitFiles = [], browserFiles = [], databaseTests = [], nativeReuse = false, ...flags } = {}) => Object.freeze({
  group, match, unitFiles: Object.freeze([...unitFiles]), browserFiles: Object.freeze([...browserFiles]), databaseTests: Object.freeze([...databaseTests]), nativeReuse, ...flags,
});
// Existing SQL contracts the Dropbox owners execute against. Whenever an affected head needs the fresh DB lane, an affected Dropbox owner
// also selects these fixtures, each with the reason it is required.
export const DROPBOX_DATABASE_DEPENDENCIES = Object.freeze({
  'supabase/tests/connector_checkpoints.sql': 'dropbox-connector: enqueue_connector_sync canonical job resume and checkpoint cursor',
  'supabase/tests/connector_sync_page_snapshots.sql': 'dropbox-connector: connector_sync_page snapshots read by connector-sync-page and sync-worker',
  'supabase/tests/foundation_jobs.sql': 'dropbox-connector: foundation_jobs claim/complete lifecycle behind the source_import stream guard',
  'supabase/tests/connector_document_bindings.sql': 'dropbox-connector: connector document binding recorded by source-import',
  'supabase/tests/connector_source_suspensions.sql': 'dropbox-connector: source suspension written by sync-worker',
});
// Ordinary Home landing owner: exactly these thirty-one nextjs-relative paths, no glob. Product UI, so never nativeReuse.
// 2026-12-12 home font lane adds the Latin core subset every route preloads (see app/tavonel.css).
// FINAL-SPEC 2026-10-26 (Home redesign) adds the two static KO Home subset files /ko preloads (C5) and the
// stage-1 phone pane still as AVIF and WebP (C6).
// Home Release 2 (main dbe22b1e, PR #149) added the player frame strings, the film reading layer, the evidence connector and
// source region, and the receive record in landing-v2-proof with its runtime snapshot; landing-v2-runtime.test.ts is their suite.
export const HOME_AFFECTED_PATHS = Object.freeze([
  'components/compile-stage-player.frame-strings.json', 'components/compile-stage-player.mobile-view.test.tsx', 'components/compile-stage-player.tsx',
  'components/landing-v2/evidence-connector.tsx', 'components/landing-v2/film-reading-layer.module.css',
  'components/landing-v2/hero-actions.tsx', 'components/landing-v2/hero-film-disclosure.tsx', 'components/landing-v2/hero-film.tsx',
  'components/landing-v2/hero-source-card.test.tsx', 'components/landing-v2/hero-source-card.tsx', 'components/landing-v2/landing-analytics.tsx',
  'components/landing-v2/home-reader-guide.tsx',
  'components/landing-v2/landing-hero.module.css', 'components/landing-v2/landing-page.tsx', 'components/landing-v2/source-region.tsx', 'e2e/landing-v2.spec.ts', 'lib/film-motion-control.test.ts',
  'lib/home-evidence-view.test.ts', 'lib/home-evidence-view.ts', 'lib/home-player-main304-parity.test.ts', 'lib/landing-v2-page.test.ts',
  'lib/landing-v2-proof.ts', 'lib/landing-v2-runtime.test.ts', 'lib/landing-v2-runtime.ts', 'lib/landing-v2-snapshot.json', 'lib/one-path-contract.test.ts',
  'public/fonts/wanted-sans-ko-home-400.woff2', 'public/fonts/wanted-sans-ko-home-510.woff2', 'public/fonts/wanted-sans-latin-core.woff2',
  'public/film/poster-1-t8.16-pane1-684x855.avif', 'public/film/poster-1-t8.16-pane1-684x855.webp',
]);
// lib/copy-trust-guard.test.ts reads landing-page.tsx (its COPY_MODULES) since the G1-COPY fix round, so Home selects it (COPY re-review R2-N2).
export const HOME_AFFECTED_UNIT_FILES = Object.freeze([
  'components/compile-stage-player.mobile-view.test.tsx', 'components/landing-v2/hero-source-card.test.tsx', 'lib/home-evidence-view.test.ts',
  'lib/landing-v2-page.test.ts', 'lib/one-path-contract.test.ts', 'lib/film-motion-control.test.ts', 'lib/marketing-analytics.test.ts',
  'lib/home-player-main304-parity.test.ts', 'lib/landing-v2-runtime.test.ts', 'lib/copy-trust-guard.test.ts',
]);
export const HOME_AFFECTED_BROWSER_FILE = 'e2e/landing-v2.spec.ts';
// Portable source contracts for the exact reviewed reader-heading CSS correction. Additive to Home's existing owner.
export const HOME_READER_HEADING_CSS_AFFECTED_PATHS = Object.freeze([
  'components/landing-v2/landing-hero.module.css', 'app/tavonel.css',
  'lib/home-reader-heading-css-contract.test.ts', 'lib/home-reader-heading-css-registration.test.ts',
  'scripts/fixtures/home-reader-heading-css-baseline.json', 'scripts/repair-scope.mjs',
]);
export const HOME_READER_HEADING_CSS_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/home-reader-heading-css-contract.test.ts', 'lib/home-reader-heading-css-registration.test.ts',
]);
export const REPAIR_NODE_EVIDENCE_CONTRACT_FILE = 'lib/repair-node-evidence.test.mjs';
export const REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE = 'lib/repair-node-gate-receipt.test.ts';
// Recipe continuation owner (X08): exactly these seven nextjs-relative paths, no glob. Product sign-in UI, so never nativeReuse.
export const RECIPE_CONTINUATION_AFFECTED_PATHS = Object.freeze([
  'app/auth/callback/page.tsx', 'app/cookbooks/[slug]/page.tsx', 'app/login/page.tsx', 'components/recipe-preflight.tsx',
  'e2e/recipe-continuation.spec.ts', 'lib/recipe-intent.test.ts', 'lib/recipe-intent.ts',
]);
export const RECIPE_CONTINUATION_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/recipe-intent.test.ts', 'lib/checkout-intent.test.ts', 'lib/funnel-events.test.ts', 'lib/client-route-weight.test.ts',
  'lib/product-claims-sync.test.ts', 'lib/cookbook-content.test.ts', 'lib/seo-surface.test.ts',
]);
// The continuation spec runs in 1440, 390, 360 and reduced-motion; the existing sign-in capability spec only in 1440.
export const RECIPE_CONTINUATION_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/recipe-continuation.spec.ts', 'e2e/login-capability.spec.ts']);
// Source agent scope (UX09): exactly the agent, its Python suite, the Vitest wrapper that runs that suite, the served operations
// doc and the distribution channel, plus the cloud intake plan's Python suite, which the same wrapper discovers and runs.
// Product code and release integrity, so never nativeReuse; the channel test re-hashes the agent.
export const SOURCE_AGENT_AFFECTED_PATHS = Object.freeze([
  'public/developer/tavonel-source-agent.py', 'scripts/source-agent/test_source_agent.py', 'lib/source-agent-runtime.test.ts',
  'public/developer/source-agent-operations.md', 'public/developer/channel.json',
  'scripts/source-agent/test_cloud_intake_plan.py',
]);
export const SOURCE_AGENT_AFFECTED_UNIT_FILES = Object.freeze(['lib/source-agent-runtime.test.ts', 'lib/developer-distribution.test.ts']);
// Connector sync progress: exactly the per-connection sync route, its status component and the two direct suites. Product
// connector code, so never nativeReuse; the route's literal [id] segment is matched through the exact alternation below.
export const CONNECTOR_PROGRESS_AFFECTED_PATHS = Object.freeze([
  'app/api/v1/oauth-connectors/connections/[id]/sync/route.ts', 'components/connection-sync-status.tsx',
  'lib/connection-sync-lag.test.ts', 'lib/connection-sync-polling.test.ts',
]);
export const CONNECTOR_PROGRESS_AFFECTED_UNIT_FILES = Object.freeze(['lib/connection-sync-polling.test.ts', 'lib/connection-sync-lag.test.ts']);
// Review queue: exactly the workspace page, the queue model, its component and its direct suite. Product workspace UI, so never
// nativeReuse. The page stays owned by workspace-lifecycle and grounded-ask too; their selections join this one in the union.
export const REVIEW_QUEUE_AFFECTED_PATHS = Object.freeze([
  'app/workspace/page.tsx', 'components/review-queue.tsx', 'lib/review-queue.test.ts', 'lib/review-queue.ts',
]);
export const REVIEW_QUEUE_AFFECTED_UNIT_FILES = Object.freeze(['lib/review-queue.test.ts']);
// Sample analytics admission (UX08): exactly the Google Analytics relay, its suite, the consent banner and the admission suite.
// Product analytics code, so never nativeReuse. Home keeps selecting the relay suite for its own paths; both join in the union.
export const SAMPLE_ANALYTICS_AFFECTED_PATHS = Object.freeze([
  'lib/marketing-analytics.ts', 'lib/marketing-analytics.test.ts', 'components/marketing-consent.tsx', 'lib/sample-analytics-admission.test.ts',
]);
export const SAMPLE_ANALYTICS_AFFECTED_UNIT_FILES = Object.freeze(['lib/marketing-analytics.test.ts', 'lib/sample-analytics-admission.test.ts']);
// Marketing tag CSP (2026-12-10): the two policy modules that must stay equal to the enforced header and the suite that pins
// them. `next.config.mjs` itself keeps its gate-release-continuity owner, which already selects security-headers; this owner adds
// the three paths that owner does not match, and the header policy's own suite. Headers, so never nativeReuse.
export const MARKETING_TAG_CSP_AFFECTED_PATHS = Object.freeze([
  'lib/csp-policy.ts', 'lib/csp-report-only.ts', 'lib/security-headers.test.ts',
]);
export const MARKETING_TAG_CSP_AFFECTED_UNIT_FILES = Object.freeze(['lib/csp-report-only.test.ts', 'lib/security-headers.test.ts']);
// Consumer verification: exactly the developer panel, the verification panel, its model and the model's direct suite. Product
// developer UI, so never nativeReuse. Ownership only: no blob is pinned, so later edits to these four paths keep this one owner.
export const CONSUMER_VERIFICATION_AFFECTED_PATHS = Object.freeze([
  'components/developer-panel.tsx', 'components/consumer-verification-panel.tsx', 'lib/consumer-verification.ts', 'lib/consumer-verification.test.ts',
]);
export const CONSUMER_VERIFICATION_AFFECTED_UNIT_FILES = Object.freeze(['lib/consumer-verification.test.ts']);
// World version diff: exactly the existing model/suite, panel/CSS, diff view/suite and comparison-binding suite.
// Product world model/UI code, so never nativeReuse. Ownership only: no source blob is pinned.
export const WORLD_VERSION_DIFF_AFFECTED_PATHS = Object.freeze([
  'lib/world-version-diff.ts', 'lib/world-version-diff.test.ts',
  'components/world-version-diff.tsx', 'components/world-version-diff.module.css',
  'lib/world-version-diff-view.ts', 'lib/world-version-diff-view.test.ts', 'lib/world-version-comparison-binding.test.ts',
]);
export const WORLD_VERSION_DIFF_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/world-version-diff.test.ts', 'lib/world-version-diff-view.test.ts', 'lib/world-version-comparison-binding.test.ts',
]);
// Compile observations: exactly the authenticated route, compile implementation, durable worker and their new Node contract.
// Product compile code, so never nativeReuse; the existing compile and worker suites remain direct owning checks.
export const COMPILE_SOURCE_OBSERVATIONS_AFFECTED_PATHS = Object.freeze([
  'app/api/collections/compile/route.ts', 'lib/collection-compile-run.ts', 'lib/collection-compile-run.test.ts',
  'lib/compile-job-worker.ts', 'lib/compile-job-worker.test.ts', 'lib/compile-job-retry.ts', 'lib/compile-job-retry.test.ts', 'lib/collection-compile-source-observations.test.mjs',
]);
export const COMPILE_SOURCE_OBSERVATIONS_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/collection-compile-run.test.ts', 'lib/compile-job-worker.test.ts', 'lib/compile-job-retry.test.ts', 'lib/collection-compile-source-observations.test.mjs',
]);
// OCR v3 changes the collection/Core contract and signed download decision. Keep
// this owner finite and distinct from the already registered compile-run owner.
export const OCR_V3_CONTRACT_AFFECTED_PATHS = Object.freeze([
  'lib/collection-compiler.ts',
  'lib/collection-download.ts', 'lib/collection-download.test.ts',
  'lib/compiler-contract.test.ts',
  'lib/core-runtime-v2.ts', 'lib/core-runtime-v2.test.ts',
]);
export const OCR_V3_CONTRACT_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/collection-compile-run.test.ts',
  'lib/collection-compiler.test.ts',
  'lib/collection-compiler-fail-closed.test.ts',
  'lib/collection-download.test.ts',
  'lib/compiler-contract.test.ts',
  'lib/core-runtime-v2.test.ts',
]);
// Explorer navigation: exactly the existing explorer, its CSS, the navigation model and the direct navigation suite.
// Product workspace UI, so never nativeReuse; no adjacent world route or model is admitted by this finite owner.
export const WORLD_EXPLORER_NAVIGATION_AFFECTED_PATHS = Object.freeze([
  'components/world-explorer.tsx', 'components/world-explorer.module.css',
  'lib/world-explorer-navigation.ts', 'lib/world-explorer-navigation.test.ts',
]);
export const WORLD_EXPLORER_NAVIGATION_AFFECTED_UNIT_FILES = Object.freeze(['lib/world-explorer-navigation.test.ts']);
// Customer source lifecycle (UX16): exactly the lifecycle model and its direct suite. Product customer-source code, so never
// nativeReuse. Ownership only: no blob is pinned, so later edits to these two paths keep this one owner. The lifecycle route
// suite and every deletion, retention, backup, worker, SQL and UI neighbour stay outside this owner.
export const CUSTOMER_SOURCE_LIFECYCLE_AFFECTED_PATHS = Object.freeze(['lib/customer-source-lifecycle.ts', 'lib/customer-source-lifecycle.test.ts']);
export const CUSTOMER_SOURCE_LIFECYCLE_AFFECTED_UNIT_FILES = Object.freeze(['lib/customer-source-lifecycle.test.ts']);
// Connect host setup (WO-CN-02): exactly the host setup builders and their direct suite. Pure customer-facing setup data, no browser,
// database, worker or build lane. Ownership only: no blob is pinned, so later edits to these two paths keep this one owner.
export const CONNECT_HOST_SETUP_AFFECTED_PATHS = Object.freeze(['lib/connect/host-setup.ts', 'lib/connect/host-setup.test.ts']);
export const CONNECT_HOST_SETUP_AFFECTED_UNIT_FILES = Object.freeze(['lib/connect/host-setup.test.ts']);
// Preflight report: exactly the per-file preflight report model and its direct suite. Product intake code, so never nativeReuse.
// Ownership only: no blob is pinned, so later edits to these two paths keep this one owner. The triage client and copy, the
// operations view, the workspace page, the upload API routes and the shared manifest/ceiling backend stay outside this owner.
export const PREFLIGHT_REPORT_AFFECTED_PATHS = Object.freeze(['lib/preflight-report.ts', 'lib/preflight-report.test.ts']);
export const PREFLIGHT_REPORT_AFFECTED_UNIT_FILES = Object.freeze(['lib/preflight-report.test.ts']);
// Workspace membership (UX19): exactly the membership model and its direct suite. Product access-control code, so never
// nativeReuse. Ownership only: no blob is pinned, so later edits to these two paths keep this one owner. The request-user and
// Supabase admin helpers, the auth pages, every list/invite/revoke route, API, SQL, UI and ACL neighbour stay outside this owner.
export const WORKSPACE_MEMBERSHIP_AFFECTED_PATHS = Object.freeze(['lib/workspace-membership.ts', 'lib/workspace-membership.test.ts']);
export const WORKSPACE_MEMBERSHIP_AFFECTED_UNIT_FILES = Object.freeze(['lib/workspace-membership.test.ts']);
// Workspace IA contract baseline (WSR PR1): exactly the pure four-section IA module, the pure first-screen
// three-step module and their two direct suites. Ownership only: no blob is pinned. The workspace page, shell,
// CSS and every other workspace file keep workspace-lifecycle as their owner.
export const WORKSPACE_IA_AFFECTED_PATHS = Object.freeze([
  'lib/workspace-ia.ts', 'lib/workspace-ia.test.ts',
  'lib/workspace-first-screen.ts', 'lib/workspace-first-screen.test.ts',
]);
export const WORKSPACE_IA_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/workspace-ia.test.ts', 'lib/workspace-first-screen.test.ts',
]);
// Workspace world proof UI (WSR PR2): Evidence Inspector, Conflict Card, CSS module, WorldSelection helper and its direct suite.
export const WORKSPACE_WORLD_PROOF_UI_AFFECTED_PATHS = Object.freeze([
  'components/workspace/evidence-inspector.tsx',
  'components/workspace/world-conflict-card.tsx',
  'components/workspace/world-proof.module.css',
  'lib/world-selection.ts',
  'lib/workspace-world-proof-ui.test.ts',
]);
export const WORKSPACE_WORLD_PROOF_UI_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/workspace-world-proof-ui.test.ts',
  'lib/world-showcase-state.test.ts',
  'lib/world-demo-tour.test.ts',
]);
// World showcase & O-8 demo tour (WSR PR3): pure showcase state and 42s demo tour modules with their two direct suites.
export const WORLD_SHOWCASE_DEMO_AFFECTED_PATHS = Object.freeze([
  'lib/world-demo-tour.ts', 'lib/world-demo-tour.test.ts',
  'lib/world-showcase-state.ts', 'lib/world-showcase-state.test.ts',
]);
export const WORLD_SHOWCASE_DEMO_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/world-demo-tour.test.ts', 'lib/world-showcase-state.test.ts',
]);
// Ontology class rename preview (UX20): exactly the ontology viewer, its stylesheet, the rename preview component, the preview model
// and the model's direct suite. Product world UI, so never nativeReuse. Ownership only: no blob is pinned, so later edits to these
// five paths keep this one owner. The viewer and its stylesheet stay owned by workspace-lifecycle too; its four suites and its
// world-lifecycle browser suite join this selection in the union. Every other ontology, world read-model, route, API, mutation and
// backend neighbour stays outside this owner.
export const ONTOLOGY_CLASS_RENAME_PREVIEW_AFFECTED_PATHS = Object.freeze([
  'components/world-ontology-viewer.tsx', 'components/world-ontology-viewer.module.css', 'components/world-ontology-rename-preview.tsx',
  'lib/ontology-class-rename-preview.ts', 'lib/ontology-class-rename-preview.test.ts',
]);
export const ONTOLOGY_CLASS_RENAME_PREVIEW_AFFECTED_UNIT_FILES = Object.freeze(['lib/ontology-class-rename-preview.test.ts']);
// Pilot evaluation worksheet: exactly the evaluation page, its two blank static worksheets and the worksheet suite. Product public UI
// and served files, so never nativeReuse. Ownership only: no blob is pinned, so later edits to these four paths keep this one owner.
// The existing EvaluationPage suite is selected beside the worksheet suite but its own path stays unregistered. The contact form, the
// evaluation routes, the public site chrome, every other locale, extension or directory and every API, provider and backend neighbour
// stay outside this owner.
export const PILOT_EVALUATION_WORKSHEET_AFFECTED_PATHS = Object.freeze([
  'components/evaluation-page.tsx', 'public/evaluation/pilot-worksheet.en.md', 'public/evaluation/pilot-worksheet.ko.md',
  'lib/pilot-evaluation-worksheet.test.ts',
]);
export const PILOT_EVALUATION_WORKSHEET_AFFECTED_UNIT_FILES = Object.freeze(['components/evaluation-page.test.tsx', 'lib/pilot-evaluation-worksheet.test.ts']);
// Intake approval rollout (PR #141 fix, 2026-10-16): the code-owned switch, its rollout-off suite, the shared error catalogue
// and seven existing suites that pin the rollout-off upload path or the whole-set approval path. Product intake code, so never
// nativeReuse. The switch and its suite also match intake-triage (lib/intake-*), whose selection joins this one in the union;
// the suite is not an intake-triage selection because the historical intake fixtures predate it.
export const INTAKE_APPROVAL_ROLLOUT_AFFECTED_PATHS = Object.freeze([
  'lib/api-error-codes.ts', 'lib/corpus-batching.test.ts', 'lib/intake-approval-rollout.ts', 'lib/intake-approval-rollout-off.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/production-hardening.test.ts', 'lib/upload-confirm-route.test.ts',
  'lib/upload-release-route.test.ts', 'lib/usage-pricing.test.ts', 'lib/workspace-compile-floor-and-ceiling.test.ts',
]);
export const INTAKE_APPROVAL_ROLLOUT_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/api-error-codes.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/corpus-batching.test.ts', 'lib/intake-approval-rollout-off.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/production-hardening.test.ts', 'lib/upload-confirm-route.test.ts',
  'lib/upload-release-route.test.ts', 'lib/usage-pricing.test.ts', 'lib/workspace-compile-floor-and-ceiling.test.ts',
]);
// Solutions proof (PR #141 fix): the solution page's limitation sentence and its same-origin proof link. Two direct suites and
// the solutions browser suite, which runs only in project 1440 of the shared map.
// 2026-11-09: lib/solution-proof-picks.ts holds the proof picks and resolver both Solutions files render (moved out of them for
// /explore LCP); lib/solution-workflows.test.ts is their direct suite, so it is owned here and selected for all four paths.
export const SOLUTIONS_PROOF_AFFECTED_PATHS = Object.freeze(['app/solutions/[slug]/page.tsx', 'app/solutions/solution-workflow-proof.tsx', 'lib/solution-proof-picks.ts', 'lib/solution-workflows.test.ts']);
export const SOLUTIONS_PROOF_AFFECTED_UNIT_FILES = Object.freeze(['lib/copy-trust-guard.test.ts', 'lib/output-escaping.test.ts', 'lib/solution-workflows.test.ts']);
export const SOLUTIONS_PROOF_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/solutions-workflows.spec.ts']);
// Conversion pass 2026-11-09 (codex/conversion-public-20261109): the proof-page start block, the two share cards, the trial
// allowance pin, the calculator's ceiling line and the copy-purge exemption the indexed /reproducibility left. Its own owner:
// none of these paths had one, and every suite they move is named here.
export const CONVERSION_PUBLIC_AFFECTED_PATHS = Object.freeze(['app/pricing/opengraph-image.tsx', 'app/reproducibility/opengraph-image.tsx',
  'components/own-files-cta.tsx', 'lib/own-files-cta.test.ts', 'lib/plan-limit-fit.ts', 'lib/public-copy-purge.test.ts', 'lib/trial-allowance.test.ts']);
export const CONVERSION_PUBLIC_AFFECTED_UNIT_FILES = Object.freeze(['lib/og-card-frame.test.ts', 'lib/own-files-cta.test.ts', 'lib/plan-limit-fit.test.ts',
  'lib/public-copy-purge.test.ts', 'lib/seo-surface.test.ts', 'lib/trial-allowance.test.ts']);
// Evidence viewer overlay (PR #141 fix): the stylesheet that places the bbox overlay over the drawn page. Its direct suite
// and the world-lifecycle browser suite, whose Ask source-region test measures the overlay against the canvas.
export const EVIDENCE_VIEWER_OVERLAY_AFFECTED_PATHS = Object.freeze(['components/pdf-evidence-viewer.module.css']);
export const EVIDENCE_VIEWER_OVERLAY_AFFECTED_UNIT_FILES = Object.freeze(['lib/pdf-evidence-viewer.test.ts']);
export const EVIDENCE_VIEWER_OVERLAY_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/world-lifecycle.spec.ts']);
// Launch QA Product QA repins (PR #141 fix round 2): the compile stage's result-less rule and its direct suite, and the four
// Product QA specs re-pointed to behaviour the PR changed on purpose. Selects the compile-stage suite and the two mapped browser
// suites (the source-observation stage at 1440, the Home film loading contract at 390). change-inbox, pipeline-board and
// workspace-preflight-audit have no reviewed Repair project row; Launch QA's Product QA job runs all four on every push. Phase 4
// LAUNCH (D-19) adds workspace-admission-state, re-pointed to the v1 workspace without the terms review; it has no reviewed
// Repair project row either, and Product QA runs it at every width on every push.
export const LAUNCH_QA_PRODUCT_REPINS_AFFECTED_PATHS = Object.freeze([
  'components/compile-stage.test.tsx', 'components/compile-stage.tsx', 'e2e/change-inbox.spec.ts',
  'e2e/landing-hero-film-loading.spec.ts', 'e2e/pipeline-board.spec.ts', 'e2e/workspace-admission-state.spec.ts', 'e2e/workspace-preflight-audit.spec.ts',
]);
export const LAUNCH_QA_PRODUCT_REPINS_AFFECTED_UNIT_FILES = Object.freeze(['components/compile-stage.test.tsx']);
export const LAUNCH_QA_PRODUCT_REPINS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/landing-hero-film-loading.spec.ts', 'e2e/workspace-source-observation.spec.ts']);
// paper-product.css route ownership (PR #141 fix round 2): Pricing and Explore now import the stylesheet the root layout no longer
// loads. The suites that read both sources or render their pages, and the two browser suites for those routes.
export const PAPER_PRODUCT_ROUTE_CSS_AFFECTED_PATHS = Object.freeze(['components/explore/explore-stage.tsx', 'components/pricing-page-client.tsx']);
export const PAPER_PRODUCT_ROUTE_CSS_AFFECTED_UNIT_FILES = Object.freeze(['lib/brand-copy.test.ts', 'lib/explore-story.test.ts', 'lib/pricing-plan-overview.test.ts']);
export const PAPER_PRODUCT_ROUTE_CSS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/explore.spec.ts', 'e2e/pricing-plan-overview.spec.ts']);
// PR #141 fix round 3 (review 2): the connection-batch route's switch-off documentId binding, the OAuth store's production-schema
// insert and consume, the viewer-link revoke gate, Home's chrome exclusion, the OpenAPI and README notes on the disabled approval
// lineage, and the four switch-off suites restored from main. Selects each path's direct suites and the site chrome browser suite
// (its Home colour test runs in the reviewed 1440 and 390 rows). Product code, so never nativeReuse.
export const FIX_ROUND_3_AFFECTED_PATHS = Object.freeze([
  'app/api/openapi/route.ts', 'app/api/v1/connections/[id]/sync/route.ts',
  'app/api/v1/oauth-connectors/viewer-links/revoke/route.ts', 'app/chrome-v2.css',
  'lib/connector-oauth-adapters.switch-off.test.ts', 'lib/connector-oauth-route.test.ts', 'lib/connector-oauth-store.test.ts',
  'lib/connector-oauth-store.ts', 'lib/google-drive-viewer-link-off.test.ts', 'lib/pricing-plan-overview.test.ts',
  'lib/sync-worker.switch-off.test.ts', 'lib/upload-confirm-route.switch-off.test.ts',
  'lib/upload-release-route.switch-off.test.ts', 'public/developer/README.md',
]);
export const FIX_ROUND_3_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/brand-marks.test.ts', 'lib/connector-oauth-adapters.switch-off.test.ts', 'lib/connector-oauth-callback-route.test.ts',
  'lib/connector-oauth-route.test.ts', 'lib/connector-oauth-store.test.ts', 'lib/developer-distribution.test.ts',
  'lib/google-drive-viewer-link-off.test.ts', 'lib/google-drive-viewer-link-request.test.ts',
  'lib/intake-approval-rollout-off.test.ts', 'lib/openapi-completeness.test.ts', 'lib/openapi-contract.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/openapi-routes.test.ts', 'lib/pricing-plan-overview.test.ts',
  'lib/secret-scan.test.ts', 'lib/sync-worker.switch-off.test.ts', 'lib/upload-confirm-route.switch-off.test.ts',
  'lib/upload-release-route.switch-off.test.ts', 'lib/visual-refinement.test.ts',
]);
export const FIX_ROUND_3_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/site-chrome-v2.spec.ts']);
// PR #141 fix round 4 (review 3, CI-TI-1): the OpenAPI route publishes main's upload contract while the approval lineage is off.
// main bcba7173's four OpenAPI suites return as .switch-off copies, and three head suites test the switch-on document under an
// explicit switch mock. Each of the seven selects all seven. Test code only, so never nativeReuse.
export const FIX_ROUND_4_AFFECTED_PATHS = Object.freeze([
  'lib/openapi-compile-jobs.switch-off.test.ts', 'lib/openapi-compile-jobs.test.ts', 'lib/openapi-completeness.switch-off.test.ts',
  'lib/openapi-completeness.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-routes.switch-off.test.ts',
  'lib/openapi-routes.test.ts',
]);
export const FIX_ROUND_4_AFFECTED_UNIT_FILES = Object.freeze([...FIX_ROUND_4_AFFECTED_PATHS]);
// PR #151 service truth: the documents listing pages the quarantine listing, fails closed on a broken one and reports a partial
// load (route, R2 listing, pipeline `stored` row, workspace inventory state), and the OpenAPI handler contract suite. The nine
// endpoints no owner listed select their direct suites, plus api-error-codes, which scans app/api/documents for every code it
// returns. No browser suite of its own: the workspace page and its specs keep their existing owners. Product code, so never nativeReuse.
export const PR151_SERVICE_TRUTH_AFFECTED_PATHS = Object.freeze([
  'app/api/documents/route.ts', 'lib/documents-route.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/pipeline.test.ts',
  'lib/pipeline.ts', 'lib/r2-synthetic-canary.test.ts', 'lib/r2-synthetic-canary.ts', 'lib/workspace-onboarding.test.ts',
  'lib/workspace-onboarding.ts',
]);
export const PR151_SERVICE_TRUTH_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/api-error-codes.test.ts', 'lib/documents-route.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/pipeline.test.ts',
  'lib/r2-synthetic-canary.test.ts', 'lib/workspace-onboarding.test.ts',
]);
// OCR_PAGES_INCOMPLETE: the CDR page-range code (PR #152) joins the OCR review receipt codes and the credit release reasons.
// The four endpoints no owner listed select their two direct suites, plus documents-route, which runs the receipt validator
// through the documents listing. The P0 contract spec is owned here by path only (no browser file): the ceiling flip moves
// its number, and Product QA is where it runs. Product code, so never nativeReuse.
export const OCR_PAGES_INCOMPLETE_AFFECTED_PATHS = Object.freeze([
  'lib/operations-p0.test.ts', 'lib/operations-p0.ts', 'lib/processing-receipts.test.ts', 'lib/processing-receipts.ts',
  // The P0 operating-contract spec asserts the live splitPartMaxBytes, so a ceiling flip moves it with
  // lib/operations-p0.ts (WO-CEILING-2, stage 1b). Path-only: the Product QA lane runs it, not this one.
  'e2e/operations-p0.spec.ts',
]);
export const OCR_PAGES_INCOMPLETE_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/documents-route.test.ts', 'lib/operations-p0.test.ts', 'lib/processing-receipts.test.ts',
]);
// OCR JSON read bound (cjob-1e8b7a0e, 2026-11-04): the seven endpoints no owner listed -- the R2 JSON reader and the bounded
// body reader it uses, their suites, the job store's event writer, and the candidates route with its access suite. Direct
// suites: every suite that drives one of those modules for real (the R2 reader's consumers, the body reader's other caller,
// the compile run, worker and Core dispatch that carry its size refusal, the cross-tree pin of the bound, and the three
// suites that drive the store's job-event insert). Product code, so never nativeReuse.
export const OCR_JSON_BOUND_AFFECTED_PATHS = Object.freeze([
  'app/api/documents/[id]/candidates/route.ts', 'lib/bounded-source-body.test.ts', 'lib/bounded-source-body.ts',
  'lib/compile-job-store.ts', 'lib/document-derived-route-access.test.ts', 'lib/r2-objects.test.ts', 'lib/r2-objects.ts',
]);
export const OCR_JSON_BOUND_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/bounded-source-body.test.ts', 'lib/collection-compile-run.test.ts', 'lib/compile-job-migration.test.ts',
  'lib/compile-job-scheduling.test.ts', 'lib/compile-job-worker.test.ts', 'lib/core-runtime-v2.test.ts',
  'lib/corpus-batching.test.ts', 'lib/document-derived-route-access.test.ts', 'lib/documents-route.test.ts',
  'lib/global-collection-compile.test.ts', 'lib/intake-ceiling-cross-tree.test.ts', 'lib/r2-objects.test.ts',
  'lib/source-import.test.ts', 'lib/tenant-isolation-negative.test.ts', 'lib/world-rollback-source-access.test.ts',
]);
// Compile-job stall (cjob-157f2f23, 2026-11-05): the read-only events stream, the sticky-terminal client, and the CAS lease and
// post-terminal refusal suites. The store, worker and compile-run are owned above; these are the endpoints no owner listed.
// D0 (2026-11-08) adds the scheduler-window suite, which no affected group listed as an endpoint.
// Compile reliability (2026-11-09) adds the blocked-decision expiry suite, the same way.
export const COMPILE_JOB_STALL_AFFECTED_PATHS = Object.freeze([
  'app/api/compile-jobs/[jobId]/events/route.ts', 'app/api/internal/jobs/run/route.ts', 'lib/compile-job-client.test.ts', 'lib/compile-job-client.ts',
  'lib/compile-job-events-route.test.ts', 'lib/compile-job-lease.test.ts', 'lib/durable-compile-orchestration.test.ts',
  'components/compile-job-panel.tsx', 'lib/compile-job-panel.test.ts', 'lib/compile-job-scheduling.test.ts',
  'lib/compile-job-expiry.test.ts',
]);
export const COMPILE_JOB_STALL_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/compile-job-client.test.ts', 'lib/compile-job-events-route.test.ts', 'lib/compile-job-lease.test.ts',
  'lib/compile-job-worker.test.ts', 'lib/durable-compile-orchestration.test.ts', 'lib/execution-budget.test.ts',
  'lib/compile-job-panel.test.ts', 'lib/workspace-failure-copy.test.ts', 'lib/compile-job-scheduling.test.ts',
  'lib/compile-job-expiry.test.ts',
]);
// Switch-on (D-12 / R1) and billing HMAC integrity (PR #201, 2026-11-09): the twenty endpoints no owner listed -- the health 404 pointer (Bundle C3), the four
// billing routes that now read the one secret reader, the reader and its suite, the trial digest reader, and the copy and
// posture suites the switch moved. They select every suite that pins the switched copy or a billing secret call site.
// Product code, so never nativeReuse. No browser suite of its own: the switch's browser specs are owned above.
export const SWITCH_ON_BILLING_INTEGRITY_AFFECTED_PATHS = Object.freeze([
  'app/api/billing/checkout/route.ts', 'app/api/operations/p0/credits/release/route.ts', 'app/api/paddle/webhook/route.ts',
  'app/api/health/route.ts', 'app/api/status/route.ts', 'components/trust-next.tsx', 'lib/billing-secrets.test.ts', 'lib/billing-secrets.ts',
  'lib/checkout-customer-data-gate.test.ts', 'lib/customer-data-live-path.test.ts', 'lib/landing-v2-use.test.ts',
  'lib/operations.test.ts', 'lib/paddle-webhook-route.test.ts', 'lib/page-seo.test.ts', 'lib/pricing-estimator.test.ts',
  'lib/product-claims-sync.test.ts', 'lib/public-status.test.ts', 'lib/status-route-contract.test.ts',
  'lib/trial-source-risk.test.ts', 'lib/trial-source-risk.ts',
]);
export const SWITCH_ON_BILLING_INTEGRITY_AFFECTED_UNIT_FILES = Object.freeze([
  'components/evaluation-page.test.tsx', 'lib/billing-binding.test.ts', 'lib/billing-gate-enforce-route.test.ts',
  'lib/billing-secrets.test.ts', 'lib/brand-copy.test.ts', 'lib/checkout-customer-data-gate.test.ts',
  'lib/commercial-state.test.ts', 'lib/customer-data-live-path.test.ts', 'lib/g1-copy-truth.test.ts',
  'lib/guide-content.test.ts', 'lib/keyless-try-it.test.ts', 'lib/landing-v2-page.test.ts', 'lib/landing-v2-start.test.ts',
  'lib/landing-v2-use.test.ts', 'lib/operations.test.ts', 'lib/paddle-billing-event.test.ts',
  'lib/paddle-webhook-route.test.ts', 'lib/page-seo.test.ts', 'lib/pilot-evaluation-worksheet.test.ts',
  'lib/pricing-estimator.test.ts', 'lib/pricing-plan-overview.test.ts', 'lib/product-claims-sync.test.ts',
  'lib/production-posture.test.ts', 'lib/public-status.test.ts', 'lib/self-service-trial-device-rotation.test.ts',
  'lib/settle-route.test.ts', 'lib/status-route-contract.test.ts', 'lib/trial-source-risk.test.ts',
  'lib/trust-page-answers.test.ts',
]);
// Page meter (pricing v2 phase 1, 2026-11-09): settlement by observed pages. The two endpoints no owner listed -- the
// shared rate helper and its new suite -- select every suite that quotes, holds or settles with those rates. The route, the
// ledger client, the worker and the SQL are owned above (w1-trial-ops, intake-triage, ocr-worker, database-contract).
// Product code, so never nativeReuse. No browser suite of its own.
// WO-D27-1 (V34) adds the ledger replay over the same rates: lib/billing-ledger-replay.ts, its pure suite and its database
// suite. The pure suite and the webhook replay's adapter suite run here. Known gap, not a claim: both database suites need
// TAVONEL_LOCAL_DSN, which no workflow sets at this head, so the ledger replay's database suite skips entirely and the webhook
// replay's suite runs only its adapter half (its replay half skips). Nothing hosted runs those halves; none is named as run.
export const PAGE_METER_AFFECTED_PATHS = Object.freeze(['lib/billing-ledger-replay.db.test.ts', 'lib/billing-ledger-replay.test.ts', 'lib/billing-ledger-replay.ts', 'lib/page-meter.test.ts', 'lib/usage-pricing.ts']);
export const PAGE_METER_AFFECTED_UNIT_FILES = Object.freeze([
  'app/api/compile-jobs/route.test.ts', 'lib/api-error-codes.test.ts', 'lib/billing-ledger-replay.test.ts', 'lib/billing-reconciliation.test.ts', 'lib/billing-webhook-replay.db.test.ts',
  'lib/compute-reservation.test.ts', 'lib/customer-data-admission-routes.test.ts', 'lib/intake-approval-rollout-off.test.ts',
  'lib/intake-approval-route.test.ts', 'lib/intake-capability-sealed-version.test.ts', 'lib/intake-rollout-compatibility.test.ts',
  'lib/intake-rollout-compile-compatibility.test.ts', 'lib/intake-rollout-server-db-mismatch.test.ts',
  'lib/intake-triage-client.test.ts', 'lib/intake-triage-processing-quote.test.ts', 'lib/intake-triage-routes.test.ts',
  'lib/intake-triage-server.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/openapi-response-shape.switch-off.test.ts',
  'lib/openapi-response-shape.test.ts', 'lib/openapi-routes.test.ts', 'lib/page-meter.test.ts', 'lib/plan-limit-fit.test.ts',
  'lib/pricing-estimator.test.ts', 'lib/settle-route.test.ts', 'lib/source-import.test.ts', 'lib/upload-confirm-route.test.ts',
  'lib/upload-release-route.switch-off.test.ts', 'lib/upload-release-route.test.ts', 'lib/usage-pricing.test.ts',
]);
// EN-0c benchmarks path mask: /benchmarks masks an absolute scoring-machine path in the Model Arena notes at render time
// (the artifact and its pinned sha256 are unchanged). The four endpoints no owner listed select their two direct suites plus
// the five that read the changed files: benchmark-registry, brand-copy, copy-trust-guard and trust-page-answers read the page
// source, and model-arena-artifact-builder imports the pinned digest from the page data. No browser suite of its own.
// Product code, so never nativeReuse.
// 2026-11-10 public-copy cleanup (PR #224): the /research/notes share card joins this owner. The public-copy purge suite is
// owned by conversion-public (GA) and is selected here as a direct suite, with og-card-frame and seo-surface.
// Later on 2026-11-10 the Model Arena board, its artifact, builder, chart component and suites were deleted (the repository
// is public). The deleted paths stay owned here so the deletion is a mapped change, and their two suites leave every list.
// E1 ask-quality eval harness (codex/w1-e1-20261104, PR #188): the fourteen endpoints no owner listed -- the eval index README,
// the harness's prereg (v2 and the preserved v1), question sets, generator, scorer, runner, live adapter, README and git
// attribute files. Its one direct suite is the harness's own metrics.test.ts (in the default Vitest include). Nothing under
// eval/ is imported by app/, components/ or lib/, but it is kept off nativeReuse like the other lanes' owners: no wildcard,
// no default owner, and eval/ask-eval and eval/k08-live-engine stay unmapped.
export const ASK_QUALITY_EVAL_AFFECTED_PATHS = Object.freeze([
  'eval/README.md', 'eval/ask-quality/.gitattributes', 'eval/ask-quality/.gitignore', 'eval/ask-quality/PREREG.json',
  'eval/ask-quality/PREREG.v1.json', 'eval/ask-quality/README.md', 'eval/ask-quality/gen_xbrl_questions.mjs',
  'eval/ask-quality/live-adapter.ts', 'eval/ask-quality/metrics.test.ts', 'eval/ask-quality/questions/human-TEMPLATE.json',
  'eval/ask-quality/questions/unanswerable.json', 'eval/ask-quality/questions/xbrl-numeric.json', 'eval/ask-quality/run_eval.mjs',
  'eval/ask-quality/score.ts',
]);
export const ASK_QUALITY_EVAL_AFFECTED_UNIT_FILES = Object.freeze(['eval/ask-quality/metrics.test.ts']);
// Gold QA eval harness (BACKLOG #22): FinanceBench/LongMemEval_S adapters, deterministic scorer,
// offline/live runner and README. Four exact paths, one direct suite, no browser suite; generated
// reports under eval/gold-qa/results stay unmapped. Nothing here is imported by the product.
export const GOLD_QA_EVAL_AFFECTED_PATHS = Object.freeze([
  'eval/gold-qa/README.md', 'eval/gold-qa/gold-qa.ts', 'eval/gold-qa/metrics.test.ts',
  'eval/gold-qa/run_gold_qa.mjs',
]);
export const GOLD_QA_EVAL_AFFECTED_UNIT_FILES = Object.freeze(['eval/gold-qa/metrics.test.ts']);
// EDGAR public 10-K/10-Q starter suite (PR #494): the draft manifest and its JCS hash pin, the
// standalone offline grader/checker, README, LICENSE and gitignore. Six exact repo-root paths, no wildcard;
// cache/ and any results stay unmapped. Nothing here is imported by the product, so never nativeReuse;
// the change selects the Gold QA harness suite, whose EDGAR adapter parses this manifest shape.
export const EDGAR_PUBLIC_EVAL_AFFECTED_PATHS = Object.freeze([
  'eval/edgar_public/.gitignore', 'eval/edgar_public/LICENSE', 'eval/edgar_public/README.md',
  'eval/edgar_public/check.mjs', 'eval/edgar_public/manifest.jcs.sha256', 'eval/edgar_public/manifest.json',
]);
export const EDGAR_PUBLIC_EVAL_AFFECTED_UNIT_FILES = Object.freeze(['eval/gold-qa/metrics.test.ts']);
// Derived customer-data read gate hardening (PR #501): the admission gate, its own suite and the suites that
// change with it. Seven exact paths, no wildcard. The gate decides every derived read, so a change selects
// each suite that imports or stubs it. No browser, database or CDR worker lane. Never nativeReuse.
export const DERIVED_DATA_GATE_AFFECTED_PATHS = Object.freeze([
  'app/api/documents/[id]/progress/route.test.ts',
  'lib/collection-candidate-breakdown.test.ts',
  'lib/derived-data-admission.test.ts',
  'lib/derived-data-admission.ts',
  'lib/progress-route.test.ts',
  'lib/retrieval-index-status.test.ts',
  'lib/world-source-access.test.ts',
]);
export const DERIVED_DATA_GATE_AFFECTED_UNIT_FILES = Object.freeze([
  'app/api/documents/[id]/progress/route.test.ts',
  'lib/acting-workspace.test.ts',
  'lib/agent-mcp-tools-guidance.test.ts',
  'lib/agent-mcp-tools.test.ts',
  'lib/agent-proposals-security.test.ts',
  'lib/agent-proposals-u37.test.ts',
  'lib/answer-receipt-signing.test.ts',
  'lib/answerability.test.ts',
  'lib/ask-route-limits.test.ts',
  'lib/ask-sota-reader.test.ts',
  'lib/collection-candidate-breakdown.test.ts',
  'lib/consumer-context/consumer-context-parity.test.ts',
  'lib/derived-data-admission.test.ts',
  'lib/document-derived-route-access.test.ts',
  'lib/kqu-meter.test.ts',
  'lib/member-projection-routes.test.ts',
  'lib/member-projection.test.ts',
  'lib/openapi-response-shape.switch-off.test.ts',
  'lib/openapi-response-shape.test.ts',
  'lib/progress-route.test.ts',
  'lib/proposal-label-correction.test.ts',
  'lib/remote-mcp-injection.test.ts',
  'lib/retrieval-compile-wiring.test.ts',
  'lib/retrieval-index-status.test.ts',
  'lib/retrieval-pipeline-temporal.test.ts',
  'lib/retrieval-pipeline.test.ts',
  'lib/retrieval-sota-ablation-dry.test.ts',
  'lib/retrieval-sota-flag-off.test.ts',
  'lib/retrieval-sota-wiring.test.ts',
  'lib/review-route.test.ts',
  'lib/sota-measurement-route.test.ts',
  'lib/synthetic-customer-journey.test.ts',
  'lib/world-source-access.test.ts',
  'lib/world-temporal-routes.test.ts',
]);
export const BENCHMARKS_PATH_MASK_AFFECTED_PATHS = Object.freeze([
  'app/arena/opengraph-image.tsx', 'app/benchmarks/page.tsx', 'app/research/notes/opengraph-image.tsx', 'content/benchmarks/model-arena-20260903.json',
  'lib/benchmarks-page.test.ts', 'lib/model-arena-artifact-builder.test.ts', 'lib/model-arena-page-data.test.ts', 'lib/model-arena-page-data.ts',
  'scripts/benchmarks/build-model-arena-artifact.mjs',
]);
export const BENCHMARKS_PATH_MASK_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/benchmark-registry.test.ts', 'lib/benchmarks-page.test.ts', 'lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts',
  'lib/og-card-frame.test.ts', 'lib/public-copy-purge.test.ts', 'lib/seo-surface.test.ts', 'lib/trust-page-answers.test.ts',
]);
// PR #141's merge of main bcba7173 (Home Release 3, PR #150): the changed endpoints no owner listed -- the Home and
// Korean entry pages, the receipted measurement band (component, styles, data, its claims pack and suite, its receipt and research
// note), the re-cut film posters with their lock file and README, the stage and copy modules, the evidence record, the public
// package proof styles, two suites main changed, two specs, .gitattributes (which keeps the claims pack's bytes), and the DB
// rehearsal workflow contract and real-Auth journey this round fixed. The retired Home band, pack and receipts stay owned for deletions.
// Repository-relative because .gitattributes is outside nextjs/. Selects each
// path's direct suites and six browser suites. Product code, so never nativeReuse.
export const PR141_MAIN_MERGE_BCBA_AFFECTED_PATHS = Object.freeze([
  '.gitattributes',
  'nextjs/app/ko/page.tsx',
  'nextjs/app/page.tsx',
  'nextjs/app/research/notes/page.tsx',
  'nextjs/components/landing-v2/home-measures.module.css',
  'nextjs/components/landing-v2/home-measures.tsx',
  'nextjs/components/public-package-proof.module.css',
  'nextjs/content/evidence/public-claims-pack.json',
  'nextjs/e2e/home-measures.spec.ts',
  'nextjs/e2e/overflow-audit.spec.ts',
  'nextjs/lib/compile-stages.ts',
  'nextjs/lib/db-rehearsal-workflow.test.ts',
  'nextjs/lib/design-tokens.test.ts',
  'nextjs/lib/evidence-record.ts',
  'nextjs/lib/home-measures.test.ts',
  'nextjs/lib/home-measures.ts',
  'nextjs/lib/landing-v2-copy.ts',
  'nextjs/lib/locked-film-assets.json',
  'nextjs/lib/trust-page-answers.test.ts',
  'nextjs/public/film/README.md',
  'nextjs/public/film/poster-1-t3.00-2x.webp',
  'nextjs/public/film/poster-1-t3.00.webp',
  'nextjs/public/film/poster-2-t17.96-2x.webp',
  'nextjs/public/film/poster-2-t17.96.webp',
  'nextjs/public/film/poster-3-t17.96-2x.webp',
  'nextjs/public/film/poster-3-t17.96.webp',
  'nextjs/public/film/poster-4-t17.96-2x.webp',
  'nextjs/public/film/poster-4-t17.96.webp',
  'nextjs/public/research/receipts/R-01-recovery-counterfactual-olmocr-2026-08-08.json',
  'nextjs/public/research/receipts/R-02-knowledge-compilation-properties-2026-08-08.json',
  'nextjs/public/research/receipts/R-03-olmocr-bench-evaluation-2026-08-04.json',
  'nextjs/scripts/journey/real-auth-ci-journey.mjs',
]);
export const PR141_MAIN_MERGE_BCBA_AFFECTED_UNIT_FILES = Object.freeze([
  'components/compile-stage-player.mobile-view.test.tsx',
  'lib/benchmarks-page.test.ts',
  'lib/brand-copy.test.ts',
  'lib/category-guide.test.ts',
  'lib/copy-trust-guard.test.ts',
  'lib/db-rehearsal-workflow.test.ts',
  'lib/design-tokens.test.ts',
  'lib/docs-navigation.test.ts',
  'lib/gdp-pdf-page-data.test.ts',
  'lib/journey-acceptance.test.ts',
  'lib/ko-terms.test.ts',
  'lib/landing-experiments.test.ts',
  'lib/landing-v2-copy.test.ts',
  'lib/landing-v2-evidence.test.ts',
  'lib/landing-v2-hero-copy.test.ts',
  'lib/landing-v2-hero-statement.test.ts',
  'lib/landing-v2-outcome-ia.test.ts',
  'lib/landing-v2-page.test.ts',
  'lib/landing-v2-proof-scene.test.ts',
  'lib/landing-v2-recompile.test.ts',
  'lib/landing-v2-runtime.test.ts',
  'lib/landing-v2-sources.test.ts',
  'lib/landing-v2-start.test.ts',
  'lib/landing-v2-traceability.test.ts',
  'lib/landing-v2-trust.test.ts',
  'lib/landing-v2-use.test.ts',
  'lib/landing-v2-why.test.ts',
  'lib/one-path-contract.test.ts',
  'lib/page-seo.test.ts',
  'lib/product-claims-sync.test.ts',
  'lib/prohibited-phrases.test.ts',
  'lib/public-copy-purge.test.ts',
  'lib/seo-surface.test.ts',
  'lib/site-nav-model.test.ts',
  'lib/trust-page-answers.test.ts',
]);
export const PR141_MAIN_MERGE_BCBA_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/hero-home-responsive.spec.ts', 'e2e/home-measures.spec.ts', 'e2e/landing-v2.spec.ts', 'e2e/overflow-audit.spec.ts', 'e2e/production-hardening.spec.ts', 'e2e/public-package-proof.spec.ts']);
// UX program 2026-10-17 billing and checkout tracks (P2-10 CTA truth, P2-12..P2-16, B-07/B-08): the HMAC-previous verification in
// the billing event, binding, gate route and trial, the checkout hook and its entitlement wait, the intent carried across sign-in and
// its notice, the CTA truth table, the fake Paddle fixture and the two browser journeys. Phase 4 LAUNCH (P2-29 / D-13 / D-19) adds the
// D-19 launch canary in processing-workspace-grant.ts, its suite's canary-aware fixture, and the suites that pin it and D-13's launch-approval precedence; P2-37 adds
// the launch switch itself (activation-policy.ts) with the eight suites that pin its value in public copy and status; the review-B1
// fix adds the bootstrap route that carries the release stage to a held checkout, and its admission suite. Exactly these
// twenty-nine paths select their twenty-seven direct suites (checkout-policy and billing-gate-enforce-route for the gate, the four gate-v2
// admission suites for the canary, processing-consent-panel for the v1 terms panel, production-posture for the switches) and the login-capability (1440) and self-serve-journey (audit)
// browser suites. Product billing code, so never nativeReuse.
export const UX_BILLING_CHECKOUT_AFFECTED_PATHS = Object.freeze([
  'app/api/access/bootstrap/route.ts',
  'app/api/compile-jobs/route.test.ts',
  'app/api/compile-jobs/route.ts',
  'app/api/internal/billing/gate-enforce/route.ts',
  'components/checkout-intent-notice.tsx',
  'e2e/fixtures/paddle-fixture.ts',
  'e2e/login-capability.spec.ts',
  'e2e/self-serve-journey.spec.ts',
  'lib/access-bootstrap-admission.test.ts',
  'lib/activation-policy.ts',
  'lib/billing-binding.test.ts',
  'lib/billing-binding.ts',
  'lib/checkout-intent.test.ts',
  'lib/checkout-intent.ts',
  'lib/commercial-state.test.ts',
  'lib/cta-truth.test.ts',
  'lib/customer-data-admission.test.ts',
  'lib/entitlement-wait.test.ts',
  'lib/entitlement-wait.ts',
  'lib/paddle-billing-event.test.ts',
  'lib/paddle-billing-event.ts',
  'lib/processing-consent-panel.test.ts',
  'lib/processing-workspace-grant.test.ts',
  'lib/processing-workspace-grant.ts',
  'lib/self-service-trial-compile-capacity.test.ts',
  'lib/self-service-trial-device-rotation.test.ts',
  'lib/self-service-trial.ts',
  'lib/use-checkout.test.ts',
  'lib/use-checkout.ts',
]);
export const UX_BILLING_CHECKOUT_AFFECTED_UNIT_FILES = Object.freeze([
  'app/api/compile-jobs/route.test.ts',
  'lib/access-bootstrap-admission.test.ts',
  'lib/billing-binding.test.ts',
  'lib/billing-gate-enforce-route.test.ts',
  'lib/brand-copy.test.ts',
  'lib/checkout-customer-data-gate.test.ts',
  'lib/checkout-intent.test.ts',
  'lib/checkout-policy.test.ts',
  'lib/commercial-state.test.ts',
  'lib/cta-truth.test.ts',
  'lib/customer-data-admission.test.ts',
  'lib/customer-data-live-path.test.ts',
  'lib/entitlement-wait.test.ts',
  'lib/landing-v2-use.test.ts',
  'lib/operations.test.ts',
  'lib/paddle-billing-event.test.ts',
  'lib/page-seo.test.ts',
  'lib/pilot-evaluation-worksheet.test.ts',
  'lib/processing-consent-panel.test.ts',
  'lib/processing-workspace-grant.test.ts',
  'lib/production-posture.test.ts',
  'lib/public-status.test.ts',
  'lib/scoped-admission-boundaries.test.ts',
  'lib/self-service-trial-compile-capacity.test.ts',
  'lib/self-service-trial-device-rotation.test.ts',
  'lib/status-route-contract.test.ts',
  'lib/use-checkout.test.ts',
]);
export const UX_BILLING_CHECKOUT_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/login-capability.spec.ts', 'e2e/self-serve-journey.spec.ts']);
// Table track and intake ceiling (P2-18..P2-21): the two shared cross-tree contracts, the table-read contract suite and its three
// synthetic fixtures. Repository-relative, because shared/ is outside nextjs/. Exactly these six paths select the table-read and
// intake-ceiling cross-tree suites and every suite that imports the ceiling (pipeline, plan-limit-fit, preflight-report,
// r2-presign, copy-trust-guard for its sentence, production-posture for the ceiling as posture). No browser suite. Never nativeReuse.
export const TABLE_READ_INTAKE_CEILING_AFFECTED_PATHS = Object.freeze([
  'nextjs/lib/fixtures/table-read/synthetic-no-table.json',
  'nextjs/lib/fixtures/table-read/synthetic-read-table-and-formula.json',
  'nextjs/lib/fixtures/table-read/synthetic-unreadable-truncated.json',
  'nextjs/lib/table-read-contract.test.ts',
  'shared/intakeCeiling.ts',
  'shared/tableReadContract.ts',
]);
export const TABLE_READ_INTAKE_CEILING_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/copy-trust-guard.test.ts',
  'lib/intake-ceiling-cross-tree.test.ts',
  'lib/pipeline.test.ts',
  'lib/plan-limit-fit.test.ts',
  'lib/preflight-report.test.ts',
  'lib/production-posture.test.ts',
  'lib/r2-presign.test.ts',
  'lib/table-read-contract.test.ts',
]);
// Specimen strip (P2-08, B-04/B-06; P2-31/P2-32): the strip, its fail-closed receipt contract and suite, the three synthetic
// fixtures with their crops, the browser spec, and the two committed receipts with their ten served files (WEBP crop, two AVIF
// encodings, one-page extract and run receipt each, under public/proof-collection/specimens/), and the collection's PROVENANCE.md, which the
// receipt-contract suite holds to those receipts. hard-proof 2026-10-27 (C4) adds each committed cell's whole page (a 480 px WEBP and
// 720 / 960 px AVIF, -page-*) and lane B the two NASA SP-5079 cells (p039, p074), eight files each. Exactly these forty-five paths select the receipt-contract suite, the
// Home composition suite (which renders the committed cells in the preview posture) and the specimen-strip browser suite (390 only:
// every test in the spec skips outside project 390, because each one sets its own browser and viewport or needs one request; a 1440
// row selects a file with no executed test, which the report reader refuses). Product UI, so never nativeReuse.
export const SPECIMEN_STRIP_AFFECTED_PATHS = Object.freeze([
  'components/landing-v2/specimen-strip.module.css',
  'components/landing-v2/specimen-strip.tsx',
  'e2e/fixtures/specimens/fixture-korean.json',
  'e2e/fixtures/specimens/fixture-korean.svg',
  'e2e/fixtures/specimens/fixture-scan.json',
  'e2e/fixtures/specimens/fixture-scan.svg',
  'e2e/fixtures/specimens/fixture-table.json',
  'e2e/fixtures/specimens/fixture-table.svg',
  'e2e/specimen-strip.spec.ts',
  'lib/specimen-sources.json',
  'lib/specimen-sources.test.ts',
  'lib/specimen-sources.ts',
  'public/proof-collection/PROVENANCE.md',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-720.avif',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-960.avif',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-960.webp',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-page-480.webp',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-page-720.avif',
  'public/proof-collection/specimens/kma-2026-09-climate-p001-page-960.avif',
  'public/proof-collection/specimens/kma-2026-09-climate-p001.pdf',
  'public/proof-collection/specimens/kma-2026-09-climate-p001.run.json',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-720.avif',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-960.avif',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-960.webp',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-page-480.webp',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-page-720.avif',
  'public/proof-collection/specimens/naca-rm-l50c03-p001-page-960.avif',
  'public/proof-collection/specimens/naca-rm-l50c03-p001.pdf',
  'public/proof-collection/specimens/naca-rm-l50c03-p001.run.json',
  'public/proof-collection/specimens/nasa-sp-5079-p039-720.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p039-960.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p039-960.webp',
  'public/proof-collection/specimens/nasa-sp-5079-p039-page-480.webp',
  'public/proof-collection/specimens/nasa-sp-5079-p039-page-720.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p039-page-960.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p039.pdf',
  'public/proof-collection/specimens/nasa-sp-5079-p039.run.json',
  'public/proof-collection/specimens/nasa-sp-5079-p074-720.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p074-960.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p074-960.webp',
  'public/proof-collection/specimens/nasa-sp-5079-p074-page-480.webp',
  'public/proof-collection/specimens/nasa-sp-5079-p074-page-720.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p074-page-960.avif',
  'public/proof-collection/specimens/nasa-sp-5079-p074.pdf',
  'public/proof-collection/specimens/nasa-sp-5079-p074.run.json',
]);
export const SPECIMEN_STRIP_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/landing-v2-page.test.ts',
  'lib/specimen-sources.test.ts',
]);
export const SPECIMEN_STRIP_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/specimen-strip.spec.ts']);
// GDP.pdf runs (hard-proof 2026-10-27, C1): the list of published run reports newest first, its suite, and the reserved path of
// the next report (content/benchmarks/*.json is eol=lf, like v2). Exactly these three paths select the list's suite, the
// marketing-story suite (the Home GDP block reads the same list) and the two browser suites that read /benchmarks/gdp-pdf. The page
// and its stylesheet keep public-marketing-surface; v2's report itself never changes and stays unmapped, so an edit to it fails closed.
export const GDP_PDF_RUNS_AFFECTED_PATHS = Object.freeze([
  'content/benchmarks/gdp-pdf-v3.json',
  'lib/gdp-pdf-page-data.test.ts',
  'lib/gdp-pdf-page-data.ts',
]);
export const GDP_PDF_RUNS_AFFECTED_UNIT_FILES = Object.freeze(['lib/gdp-pdf-page-data.test.ts', 'lib/marketing-story.test.ts']);
export const GDP_PDF_RUNS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/benchmarks.spec.ts', 'e2e/marketing-story.spec.ts']);
// Compiler 1 (hard-proof 2026-10-27, C3): the release records. They are read by the changelog list, the GDP.pdf receipt row and the
// copy guard, so they select those three suites and the two browser suites that open /benchmarks/gdp-pdf and /changelog. The
// changelog lane (2026-10-27) adds the committed Core V2 /health body that Compiler 1.1's Core pin is read from, which the copy
// guard pins by sha256.
export const COMPILER_RELEASE_AFFECTED_PATHS = Object.freeze(['lib/compiler-release.ts', 'public/proof-collection/compiler-releases/core-v2-health-2026-10-27T09-28-53Z.json']);
export const COMPILER_RELEASE_AFFECTED_UNIT_FILES = Object.freeze(['lib/brand-copy.test.ts', 'lib/changelog.test.ts', 'lib/gdp-pdf-page-data.test.ts']);
export const COMPILER_RELEASE_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/benchmarks.spec.ts', 'e2e/templates.spec.ts']);
// site-polish-20261109: the /benchmarks charts, the Explore change act and the two trust-link components.
export const SITE_POLISH_AFFECTED_PATHS = Object.freeze(['components/benchmarks/arena-charts.module.css', 'components/benchmarks/arena-charts.tsx',
  'components/explore/change-act.tsx', 'components/file-or-route-link.tsx', 'components/trust-disclosures.tsx', 'components/trust-provisions.tsx', 'lib/file-or-route-link.test.ts']);
export const SITE_POLISH_AFFECTED_UNIT_FILES = Object.freeze(['lib/benchmarks-page.test.ts', 'lib/explore-story.test.ts', 'lib/file-or-route-link.test.ts', 'lib/public-trust-contract.test.ts', 'lib/trust-provisions.test.ts']);
export const SITE_POLISH_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/benchmarks.spec.ts', 'e2e/explore.spec.ts', 'e2e/templates.spec.ts']);
// legal-semicolons-status-20261109: the /status operating-record spec, which pins the billing sentence.
export const LEGAL_SEMICOLONS_STATUS_AFFECTED_PATHS = Object.freeze(['e2e/operations.spec.ts']);
export const LEGAL_SEMICOLONS_STATUS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/operations.spec.ts']);
// overlap-audit-20261110: the text/edge/fixed-bar collision audit over every sitemap route (founder report 2026-11-10) and its
// in-page measurement. Browser-only: the measurement has no unit twin, and the spec runs once in the audit project, walking
// its seven widths from the inside like overflow-audit.
export const OVERLAP_AUDIT_AFFECTED_PATHS = Object.freeze(['e2e/overlap-audit.spec.ts', 'e2e/support/overlap.ts']);
export const OVERLAP_AUDIT_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/overlap-audit.spec.ts']);
// Packet delivery (codex/packet-delivery-textlayer-20261102): the delivery format an AI reads the compiled context in. The
// download route and the two guidance modules that write the delivery/ files and point AGENTS.md at them, the package verifier
// and its scripts/ copy that admit the delivery root, the delivery suite and the two parity suites whose MCP surface now reads
// structuredContent, and the download route suite that holds its 422 refusal (Round 1). Exactly these nine paths select the suites that read the package, the MCP surfaces and the verifiers.
// lib/collection-download.ts and public/developer/tavonel-mcp.mjs keep their existing owners. No browser suite: the one screen
// change is a list row rendered from AI_PACKAGE_CONTENTS, which ai-package-guidance.test.ts holds. Never nativeReuse.
// Library dedup B1 (codex/w1-b1-20261104): the exact-duplicate intake annotation and its suite. The compile-run hook keeps
// its compile-source-observations owner; this owner selects both suites because the annotation is asserted from both sides.
// The migration and pgTAP fixture keep the database-contract owner. No browser suite: nothing renders it yet (B4). Never nativeReuse.
// founder-test-reset-migration.test.ts joins because 20261104091000 extends the founder reset bodies it pins.
export const LIBRARY_DEDUP_AFFECTED_PATHS = Object.freeze(['lib/founder-test-reset-migration.test.ts', 'lib/source-dedup.test.ts', 'lib/source-dedup.ts']);
export const LIBRARY_DEDUP_AFFECTED_UNIT_FILES = Object.freeze(['lib/collection-compile-run.test.ts', 'lib/founder-test-reset-migration.test.ts', 'lib/source-dedup.test.ts']);
export const PACKET_DELIVERY_AFFECTED_PATHS = Object.freeze([
  'app/api/collections/[id]/download/route.ts', 'lib/ai-package-guidance.ts', 'lib/b30-api-mcp-cli-parity.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/export-route-authorization.test.ts', 'lib/package-contents.ts', 'lib/packet-delivery.test.ts', 'public/developer/tavonel-verify-package.mjs', 'scripts/compiled-world/validate.mjs',
]);
export const PACKET_DELIVERY_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/ai-package-guidance.test.ts', 'lib/b30-api-mcp-cli-parity.test.ts', 'lib/brand-copy.test.ts', 'lib/collection-download.test.ts', 'lib/compiler-contract.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/developer-distribution.test.ts', 'lib/export-route-authorization.test.ts', 'lib/journey-acceptance.test.ts', 'lib/mcp-server.test.ts', 'lib/packet-delivery.test.ts', 'lib/remote-mcp.test.ts',
]);
// Launch QA and release scripts (P2-02 script ratchet, P2-17 release-decision check): the Lighthouse budget script and its ratchet
// suite, the read-only release-gate check, its Node suite and the Vitest wrapper that runs that suite here. Exactly these five
// paths select the ratchet, client-route-weight and wrapper suites; no browser, database or build lane. Never nativeReuse.
export const LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_PATHS = Object.freeze([
  'lib/launch-qa-script-ratchet.test.ts',
  'lib/release-gate-check-script.test.ts',
  'scripts/launch-qa/lighthouse-budgets.mjs',
  'scripts/release-gate-check.mjs',
  'scripts/release-gate-check.test.mjs',
]);
export const LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/client-route-weight.test.ts',
  'lib/launch-qa-script-ratchet.test.ts',
  'lib/release-gate-check-script.test.ts',
]);
// D-05 gate release continuity (docs/adr/0006): the shared release evaluator and verifier, the gate reader and its suite, the
// build config that inlines the deployment's gate-surface digest, the surface computation with its rules, the hermetic prebuild
// wrapper and the suite that pins the prebuild order (R4: the digest step runs first), and the Ignored Build Step that runs
// before both (2026-12-16, build-cost: a commit outside nextjs/ skips, a preview needs [preview]). The root .gitignore joins them (D-05
// diagnosis): the deploy step records a digest only from a clean `git status`, and Vercel's root vercel.json is ignored there.
// Exactly these eleven repo-relative paths select the ten suites that read them directly: the four gate-v2 suites (reader, issuer, admission,
// authorization) and the compile path that carries a release, the Node wrapper that runs the gate-check and surface suite, and
// the three suites that import next.config.mjs. No browser lane. The migration and its pgTAP file keep their database owner.
// Gate code, so never nativeReuse.
export const GATE_RELEASE_CONTINUITY_AFFECTED_PATHS = Object.freeze([
  '.gitignore',
  'nextjs/lib/hermetic-prebuild.test.ts',
  'nextjs/lib/scoped-customer-data-gate-store.test.ts',
  'nextjs/lib/scoped-customer-data-gate-store.ts',
  'nextjs/next.config.mjs',
  'nextjs/scripts/gate-surface-rules.json',
  'nextjs/scripts/gate-surface.mjs',
  'nextjs/scripts/run-hermetic-vitest.mjs',
  'nextjs/scripts/vercel-ignore-build.mjs',
  'nextjs/scripts/vercel-ignore-build.test.mjs',
  'shared/scopedCustomerDataGate.ts',
]);
export const GATE_RELEASE_CONTINUITY_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/collection-compile-run.test.ts',
  'lib/customer-data-admission.test.ts',
  'lib/customer-data-authorization.test.ts',
  'lib/hermetic-prebuild.test.ts',
  'lib/processing-workspace-grant.test.ts',
  'lib/release-gate-check-script.test.ts',
  'lib/route-classification.test.ts',
  'lib/scoped-customer-data-gate-store.test.ts',
  'lib/security-headers.test.ts',
  'lib/seo-surface.test.ts',
]);
// G1-COPY (codex/p4-copy-20261019; DECISION-REGISTER-2026-10-17 S6-17, S6-16, D-01, D-07, D-33, N-5): the six changed endpoints
// no owner listed -- the plan catalog whose included-pages bullet lost "verified", the developer-file purposes (the CLI line),
// the operations record whose billing row now reads the purchasable state, the published MCP bridge whose download_package text
// names the verifier the channel ships, its suite, and the one-test-per-sentence suite. Exactly these six paths select the
// seventeen suites that read them directly (the plan, pricing, posture, claims-sync and hedge suites for the catalog; the
// distribution, compiler-contract, docs and guide suites for the file list; the operations, probe and legal suites for the
// record; the MCP, prompt-injection and tenant suites for the bridge) and the pricing-plan-overview (1440, 390) and
// docs-reading-layout (1440, 390, reduced-motion) browser suites, each through its existing reviewed project row. Every
// other path this lane changed keeps its existing owner. Product copy and a published asset, so never nativeReuse.
// lib/operations.ts is also a consent-poster path (PR #163): a change to it selects both owners, the union of their suites.
// WO-RELEASE-CONTRACT-1 (2026-11-27): the forbidden-public-claims suite, the same kind of public-copy truth guard, joins this owner
// and selects itself: seven paths, eighteen direct suites. No pin moves.
// Bundle A (2026-12-13): the pricing plan component (a11y label-in-name), the MCP server card and its suite join this owner:
// ten paths, nineteen direct suites. The card suite reads the card and the tool registry, so both select it.
export const G1_COPY_TRUTH_AFFECTED_PATHS = Object.freeze([
  'components/pricing-plan-overview.tsx',
  'lib/billing-catalog.ts',
  'lib/forbidden-public-claims.test.ts',
  'lib/g1-copy-truth.test.ts',
  'lib/mcp-manifest-alignment.test.ts',
  'lib/mcp-server-card.test.ts',
  'lib/mcp-server.test.ts',
  'lib/mcp-tools.ts',
  'lib/operations.ts',
  'public/.well-known/mcp/server-card.json',
  'public/developer/tavonel-mcp.mjs',
]);
export const G1_COPY_TRUTH_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/billing-catalog.test.ts',
  'lib/compiler-contract.test.ts',
  'lib/copy-trust-guard.test.ts',
  'lib/developer-distribution.test.ts',
  'lib/docs-content.test.ts',
  'lib/forbidden-public-claims.test.ts',
  'lib/g1-copy-truth.test.ts',
  'lib/guide-content.test.ts',
  'lib/legal-terms-consistency.test.ts',
  'lib/mcp-manifest-alignment.test.ts',
  'lib/mcp-server-card.test.ts',
  'lib/mcp-server.test.ts',
  'lib/operations.test.ts',
  'lib/plan-entitlement.test.ts',
  'lib/pricing-plan-overview.test.ts',
  'lib/product-claims-sync.test.ts',
  'lib/production-posture.test.ts',
  'lib/prompt-injection.test.ts',
  'lib/synthetic-probe.test.ts',
  'lib/tenant-isolation-negative.test.ts',
]);
export const G1_COPY_TRUTH_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/docs-reading-layout.spec.ts', 'e2e/pricing-plan-overview.spec.ts']);
// Global exposure (GX-01..GX-04, founder 2026-11-09, codex/global-exposure-20261109): robots for AI crawlers, the /ko retirement's
// two page heads and three browser specs no owner listed, the IndexNow key file, its manual ping script and its suite, and the
// title-length and head suites. lib/product-claims-sync.test.ts is not here: switch-on-billing-integrity owns it and already
// selects it. The sitemap lastmod manifest and its generator joined 2026-12-13 (shallow-clone fallback;
// seo-surface is the suite that asserts every entry is dated). Exactly these fifteen paths select the
// ten suites that read them directly (the SEO, head,
// canonical, title-length, claims-sync, outcome-IA, IndexNow, pricing and evaluation suites) and evidence-first, which proves the
// /ko 308s, through its existing reviewed project row. Product copy and a published file, so never nativeReuse.
export const GLOBAL_EXPOSURE_AFFECTED_PATHS = Object.freeze([
  'app/evaluation/page.tsx', 'app/pricing/page.tsx', 'app/robots.ts', 'e2e/evaluation-acceptance.spec.ts', 'e2e/masterplan-workbench.spec.ts', 'e2e/ux06-contact-recovery.spec.ts', 'lib/indexnow.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/page-metadata.test.ts', 'lib/page-seo.ts', 'lib/seo-title-lengths.test.ts', 'lib/sitemap-dates.ts', 'public/7a0ff86c91c02b35a358cdf2761b2512.txt', 'scripts/generate-sitemap-dates.mjs', 'scripts/indexnow-ping.mjs',
]);
export const GLOBAL_EXPOSURE_AFFECTED_UNIT_FILES = Object.freeze([
  'components/evaluation-page.test.tsx', 'lib/indexnow.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/page-metadata.test.ts', 'lib/page-seo.test.ts', 'lib/pricing-plan-overview.test.ts', 'lib/product-claims-sync.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/seo-surface.test.ts', 'lib/seo-title-lengths.test.ts',
]);
export const GLOBAL_EXPOSURE_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/evidence-first.spec.ts']);
// G8 CHANGE-NOTIFY (phase 4, DECISION-REGISTER S6-15): the switched-off notifier, its cron route, the route's classification row,
// the cron entry in vercel.json and the receiver-contract browser spec. Exactly these six paths select the notifier's own suite, the
// classification and route-surface suites for the new route, and every suite that reads vercel.json (production-posture among
// them), plus the change-notify-docs browser suite in project 390. The docs text itself stays with the docs owner, and the outbox
// migration and grant-matrix row with database-contract. Product code, so never nativeReuse.
// lib/commercial-state.test.ts joined after #161 added its D-13 test, which reads vercel.json's env (PR #164 merge review N1).
// lib/security/route-classification.json is also a remote-mcp path (PR #167): a change to it selects both owners, the union of their suites.
export const CHANGE_NOTIFY_AFFECTED_PATHS = Object.freeze([
  'app/api/internal/change-notify/run/route.ts',
  'e2e/change-notify-docs.spec.ts',
  'lib/change-notify.test.ts',
  'lib/change-notify.ts',
  'lib/security/route-classification.json',
  'vercel.json',
]);
export const CHANGE_NOTIFY_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/change-notify.test.ts',
  'lib/commercial-state.test.ts',
  'lib/cta-truth.test.ts',
  'lib/durable-compile-orchestration.test.ts',
  'lib/operational-sli-alert-route.test.ts',
  'lib/production-posture.test.ts',
  'lib/production-route-surface.test.ts',
  'lib/route-classification.test.ts',
  'lib/source-deletion-route.test.ts',
  'lib/synthetic-probe.test.ts',
]);
export const CHANGE_NOTIFY_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/change-notify-docs.spec.ts']);
// G11 remote MCP (codex/p4-remote-mcp-20261019, DECISION-REGISTER S6-09/S6-10): the switch-gated endpoint, its OAuth routes and
// well-known metadata, the consent page, the shared module and its suite, the route classification entries and the browser spec.
// Exactly these thirteen paths select the sixteen suites that read them -- the module suite, the stdio bridge suite whose table the
// endpoint imports, the tenant-isolation probe of the routes it dispatches to, the posture lock, and the suites that walk app/ or
// read the classification (route classification, CSRF matrix, route surface, canonical and page metadata, SEO, copy trust, output
// escaping, prohibited phrases, funnel events, workspace tenancy, brand copy) -- and the remote MCP browser suite in launch-chromium.
// Product code, so never nativeReuse.
// lib/security/route-classification.json is also a change-notify path (PR #164): a change to it selects both owners, the union of their suites.
export const REMOTE_MCP_AFFECTED_PATHS = Object.freeze([
  'app/.well-known/oauth-authorization-server/route.ts',
  'app/.well-known/oauth-protected-resource/[[...resource]]/route.ts',
  'app/api/mcp/oauth/authorize/route.ts',
  'app/api/mcp/oauth/register/route.ts',
  'app/api/mcp/oauth/revoke/route.ts',
  'app/api/mcp/oauth/token/route.ts',
  'app/api/mcp/route.ts',
  'app/oauth/authorize/layout.tsx',
  'app/oauth/authorize/page.tsx',
  'e2e/launch-qa-remote-mcp.spec.ts',
  'lib/remote-mcp.test.ts',
  'lib/remote-mcp.ts',
  'lib/security/route-classification.json',
]);
export const REMOTE_MCP_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/brand-copy.test.ts',
  'lib/copy-trust-guard.test.ts',
  'lib/csrf-shape-matrix.test.ts',
  'lib/funnel-events.test.ts',
  'lib/mcp-server.test.ts',
  'lib/output-escaping.test.ts',
  'lib/page-metadata.test.ts',
  'lib/production-posture.test.ts',
  'lib/production-route-surface.test.ts',
  'lib/prohibited-phrases.test.ts',
  'lib/remote-mcp.test.ts',
  'lib/route-canonical-metadata.test.ts',
  'lib/route-classification.test.ts',
  'lib/seo-surface.test.ts',
  'lib/tenant-isolation-negative.test.ts',
  'lib/workspace-tenancy.test.ts',
]);
export const REMOTE_MCP_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/launch-qa-remote-mcp.spec.ts']);
// Phase 4 consent-poster lane (P2-34/D-21 analytics notice, POSTER-RECUT/D-11): the two policy pages and the legal date with the
// suite that pins the approved wording, and the twelve re-cut AVIF/WebP posters. Exactly these sixteen paths select the wording,
// locked-asset, operations, posture and trust suites, the poster contract (390) and the policy-page template suite (1440).
// The cuts themselves stay locked under their own owner; a new poster name is a new review. Product UI, so never nativeReuse.
// Home film re-record on design C (W2, codex/film-rerecord-20261105): the six new cuts and eighteen posters, byte-locked in
// lib/locked-film-assets.json, the recorder, scans and encoders that made them (scripts/film/), and the film-start probe
// that names the stage-1 cut. Recording R3 (codex/landing-film-r3-20261109) adds its cuts, phone twins and posters, and the
// guide-video recorder (scripts/guide/) under the same owner. Exact paths, no glob.
export const HOME_FILM_RERECORD_AFFECTED_PATHS = Object.freeze([
  'public/film/hero-r2-c1-hq-1440.mp4',
  'public/film/hero-r2-c1-hq.mp4',
  'public/film/hero-r2-c1.mp4',
  'public/film/hero-r2-c2.mp4',
  'public/film/hero-r2-c3.mp4',
  'public/film/hero-r2-c4.mp4',
  'public/film/hero-r3-c1-hq-1440.mp4',
  'public/film/hero-r3-c1-hq.mp4',
  'public/film/hero-r3-c1.mp4',
  'public/film/hero-r3-c2-hq.mp4',
  'public/film/hero-r3-c2.mp4',
  'public/film/hero-r3-c3-hq.mp4',
  'public/film/hero-r3-c3.mp4',
  'public/film/hero-r3-c4-hq.mp4',
  'public/film/hero-r3-c4.mp4',
  'public/film/poster-r2-c1-t13.60-2x.avif',
  'public/film/poster-r2-c1-t13.60-2x.webp',
  'public/film/poster-r2-c1-t13.60-pane1-684x855.avif',
  'public/film/poster-r2-c1-t13.60-pane1-684x855.webp',
  'public/film/poster-r2-c1-t13.60.avif',
  'public/film/poster-r2-c1-t13.60.webp',
  'public/film/poster-r2-c2-t4.40-2x.avif',
  'public/film/poster-r2-c2-t4.40-2x.webp',
  'public/film/poster-r2-c2-t4.40.avif',
  'public/film/poster-r2-c2-t4.40.webp',
  'public/film/poster-r2-c3-t17.96-2x.avif',
  'public/film/poster-r2-c3-t17.96-2x.webp',
  'public/film/poster-r2-c3-t17.96.avif',
  'public/film/poster-r2-c3-t17.96.webp',
  'public/film/poster-r2-c4-t6.80-2x.avif',
  'public/film/poster-r2-c4-t6.80-2x.webp',
  'public/film/poster-r2-c4-t6.80.avif',
  'public/film/poster-r2-c4-t6.80.webp',
  'public/film/poster-r3-c1-t10.40-2x.avif',
  'public/film/poster-r3-c1-t10.40-2x.webp',
  'public/film/poster-r3-c1-t10.40-pane1-848x1060.avif',
  'public/film/poster-r3-c1-t10.40-pane1-848x1060.webp',
  'public/film/poster-r3-c1-t10.40.avif',
  'public/film/poster-r3-c1-t10.40.webp',
  'public/film/poster-r3-c2-t17.96-2x.avif',
  'public/film/poster-r3-c2-t17.96-2x.webp',
  'public/film/poster-r3-c2-t17.96.avif',
  'public/film/poster-r3-c2-t17.96.webp',
  'public/film/poster-r3-c3-t17.96-2x.avif',
  'public/film/poster-r3-c3-t17.96-2x.webp',
  'public/film/poster-r3-c3-t17.96.avif',
  'public/film/poster-r3-c3-t17.96.webp',
  'public/film/poster-r3-c4-t8.80-2x.avif',
  'public/film/poster-r3-c4-t8.80-2x.webp',
  'public/film/poster-r3-c4-t8.80.avif',
  'public/film/poster-r3-c4-t8.80.webp',
  'scripts/film/encode-fallback.sh',
  'scripts/film/fixture.mjs',
  'scripts/film/frame-strings.mjs',
  'scripts/film/posters.mjs',
  'scripts/film/record.mjs',
  'scripts/film/scan.mjs',
  'scripts/film/stages.mjs',
  'scripts/guide/GUIDE-SCRIPTS.json',
  'scripts/guide/capture-terminal.mjs',
  'scripts/guide/encode-guides.mjs',
  'scripts/guide/record-guide.mjs',
  'scripts/guide/terminal-replay.mjs',
  'scripts/guide/terminal/api.json',
  'scripts/guide/terminal/mcp.json',
  'scripts/measure-film-start.mjs',
]);
export const HOME_FILM_RERECORD_AFFECTED_UNIT_FILES = Object.freeze(['components/compile-stage-player.mobile-view.test.tsx', 'lib/landing-v2-page.test.ts', 'lib/one-path-contract.test.ts']);
// e2e/hero-four-stage-restoration.spec.ts left the list when the retire commit 2be02934 deleted it (WO-CI-7 round 4).
export const HOME_FILM_RERECORD_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/hero-home-responsive.spec.ts', 'e2e/landing-hero-film-loading.spec.ts']);
export const CONSENT_POSTER_AFFECTED_PATHS = Object.freeze([
  'app/privacy/page.tsx',
  'app/subprocessors/page.tsx',
  'lib/legal-terms-consistency.test.ts',
  'lib/operations.ts',
  'public/film/poster-1-t8.16-2x.avif',
  'public/film/poster-1-t8.16-2x.webp',
  'public/film/poster-1-t8.16.avif',
  'public/film/poster-1-t8.16.webp',
  'public/film/poster-2-t9.28-2x.avif',
  'public/film/poster-2-t9.28-2x.webp',
  'public/film/poster-2-t9.28.avif',
  'public/film/poster-2-t9.28.webp',
  'public/film/poster-3-t17.96-2x.avif',
  'public/film/poster-3-t17.96.avif',
  'public/film/poster-4-t17.96-2x.avif',
  'public/film/poster-4-t17.96.avif',
]);
export const CONSENT_POSTER_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/legal-terms-consistency.test.ts',
  'lib/one-path-contract.test.ts',
  'lib/operations.test.ts',
  'lib/production-posture.test.ts',
  'lib/trust-page-answers.test.ts',
]);
export const CONSENT_POSTER_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/landing-hero-film-loading.spec.ts', 'e2e/templates.spec.ts']);
// W1-L7 visuals lane (codex/w1-visuals-20261104, PR #191): the dev-only preview route, the four diagram components with their
// frame and stylesheet, the ten captures with their MANIFEST, the capture script and the suite that hashes them. Exactly these
// 21 paths select the visuals suite and the route-metadata suite (the preview is a route). A new capture name is a new review.
// Product UI assets, so never nativeReuse.
// Placed (design C round 3, PR #194): ProvenanceChainDiagram and its frame and stylesheet render on /product; the MANIFEST and
// the change-center, evidence-inspector and use-with-ai pairs render on Home s4 and /product; the compile-timeline pair's pixel
// sizes are literals in app/workspace/page.tsx, held to the MANIFEST by lib/workspace-onboarding.test.ts. So a re-capture or a
// diagram change through the repair path also runs the Home record suite, that onboarding suite and the Home, phone-Home and
// /product browser specs.
export const VISUALS_AFFECTED_PATHS = Object.freeze([
  'app/dev/visuals/page.tsx',
  'app/dev/visuals/visuals-preview.tsx',
  'components/visuals/compile-pipeline-diagram.tsx',
  'components/visuals/diagram-frame.tsx',
  'components/visuals/fail-closed-gate-diagram.tsx',
  'components/visuals/provenance-chain-diagram.tsx',
  'components/visuals/temporal-lineage-diagram.tsx',
  'components/visuals/visuals.module.css',
  'lib/visuals-diagrams.test.ts',
  'public/visuals/MANIFEST.json',
  'public/visuals/change-center-1440.webp',
  'public/visuals/change-center-390.webp',
  'public/visuals/compile-timeline-1440.webp',
  'public/visuals/compile-timeline-390.webp',
  'public/visuals/evidence-inspector-1440.webp',
  'public/visuals/evidence-inspector-390.webp',
  'public/visuals/sources-board-1440.webp',
  'public/visuals/sources-board-390.webp',
  'public/visuals/use-with-ai-1440.webp',
  'public/visuals/use-with-ai-390.webp',
  'scripts/visuals/capture-visuals.mjs',
]);
export const VISUALS_AFFECTED_UNIT_FILES = Object.freeze(['lib/landing-v2-page.test.ts', 'lib/page-metadata.test.ts', 'lib/visuals-diagrams.test.ts', 'lib/workspace-onboarding.test.ts']);
export const VISUALS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/landing-v2.spec.ts', 'e2e/marketing-story.spec.ts', 'e2e/mobile-landing.spec.ts']);
// B35 operational SLI alert delivery (codex/ops-alert-delivery-20261102): the route that now posts a breach to the operations
// webhook, its store module and their two suites. They select those suites, the delivery suite behind deliverOperationsAlert and
// the suites that read every app/api route source. Product code, so never nativeReuse; no browser, database, worker or build lane.
// W1 remote MCP + signed answer receipts (codex/w1-a-20261104, PR #190, review R1): the Ask route that signs, the key routes
// that refuse the MCP: name, the bulk-revoke operator route, the key authorizer and store (token audience), the dispatch
// context, the receipt signer and its published verifier, the Connect AI panel and its host, and the shadow harness under
// scripts/remote-mcp (test plumbing, never shipped). They select those suites and the suites that read every app/api route
// source. Product code, so never nativeReuse; no browser, database, worker or build lane.
export const W1_REMOTE_MCP_A1_A5_AFFECTED_PATHS = Object.freeze(['app/api/collections/[id]/ask/route.ts', 'app/api/developer/keys/route.ts', 'app/api/internal/remote-mcp/revoke-all/route.ts', 'app/api/v1/developer/keys/[id]/rotate/route.ts', 'app/one-path.css', 'components/workspace-use-with-ai.tsx', 'components/workspace/connect-ai-panel.module.css', 'components/workspace/connect-ai-panel.tsx', 'lib/answer-receipt-signing.test.ts', 'lib/answer-receipt-signing.ts', 'lib/connect-ai-panel.test.ts', 'lib/developer-auth.ts', 'lib/developer-distribution.test.ts', 'lib/developer-store.test.ts', 'lib/developer-store.ts', 'lib/export-signing.ts', 'lib/funnel-events.test.ts', 'lib/remote-mcp-dispatch.ts', 'lib/remote-mcp-r1.test.ts', 'public/developer/tavonel-verify-answer.mjs', 'scripts/remote-mcp/conformance.mjs', 'scripts/remote-mcp/connect-ai-qa.mjs', 'scripts/remote-mcp/loopback-fetch.mjs', 'scripts/remote-mcp/security.mjs', 'scripts/remote-mcp/shadow-common.mjs']);
export const W1_REMOTE_MCP_A1_A5_AFFECTED_UNIT_FILES = Object.freeze(['lib/agent-grants.test.ts', 'lib/answer-receipt-signing.test.ts', 'lib/answerability.test.ts', 'lib/api-error-codes.test.ts', 'lib/ask-route-limits.test.ts', 'lib/compile-receipt-signing.test.ts', 'lib/compiler-contract.test.ts', 'lib/connect-ai-panel.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/developer-auth.test.ts', 'lib/developer-distribution.test.ts', 'lib/developer-store.test.ts', 'lib/export-signing.test.ts', 'lib/funnel-events.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/remote-mcp-r1.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-classification.test.ts', 'lib/trial-ai-access.test.ts']);
export const OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_PATHS = Object.freeze(['app/api/internal/sli-alerts/route.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-alert-store.test.ts', 'lib/operational-sli-alert-store.ts']);
// W1 trial AI access + operations alert producers (codex/w1-a2-20261104): the four 402 routes' key-route trio, the settle route
// (OCR alerts), the session/key authorizer, the trial decision, the alert producers and the E2E timing receipt, with their suites.
// They select those suites and the suites that read every app/api route source. Product code, so never nativeReuse; the
// migration and its pgTAP file stay with database-contract. No browser, worker or build lane. The two key routes and the
// authorizer #190 also changed stay with w1-remote-mcp-a1-a5 (one owner per path), which selects trial-ai-access.test.ts for them.
// founder-test-reset-migration.test.ts is selected because 20261105010000 extends the reset bodies it pins; the path itself
// stays with library-dedup-b1 (one owner per path).
export const W1_TRIAL_OPS_AFFECTED_PATHS = Object.freeze(['app/api/developer/keys/[id]/route.ts', 'app/api/internal/billing/settle/route.ts', 'lib/developer-auth.test.ts', 'lib/operations-alert-triggers.test.ts', 'lib/operations-alert-triggers.ts', 'lib/operations-e2e-timing.test.ts', 'lib/operations-e2e-timing.ts', 'lib/settle-route.test.ts', 'lib/trial-ai-access.test.ts', 'lib/trial-ai-access.ts']);
export const W1_TRIAL_OPS_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/compile-job-worker.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/developer-auth.test.ts', 'lib/founder-test-reset-migration.test.ts', 'lib/funnel-events.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operations-alert-triggers.test.ts', 'lib/operations-e2e-timing.test.ts', 'lib/operations-p0.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-classification.test.ts', 'lib/settle-route.test.ts', 'lib/trial-ai-access.test.ts']);
export const OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-alert-store.test.ts', 'lib/operations-p0.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts']);
// Enablement batch (codex/enablement-20261017, EN-0 to EN-5 and the guide recordings): the fifty-five changed endpoints no owner
// listed -- the changelog and its feed, the cookbooks index and card, the resources hub,
// the keyless try-it's digest check, its island (moved to components/ in EN-FIX-1) and its mounts on /api and /developers, the product guide at /guide and /ko/guide with its
// media player, and the twenty-four recordings, posters and captions with their sha256 manifest under public/guide. Each selects
// the twenty suites that read those files directly (rendered pages, source walks, the sitemap, the manifest rehash, the nav model's
// page-exists walk, listed here since EN-FIX-1). No browser
// suite of its own: e2e/keyless-try-it.spec.ts runs with the full Playwright suite, and the docs and marketing paths this batch also
// changed keep their existing owners. Product code, so never nativeReuse.
export const ENABLEMENT_AFFECTED_PATHS = Object.freeze([
  'app/api/page.tsx', 'app/changelog/feed.xml/route.ts', 'app/cookbooks/[slug]/opengraph-image.tsx', 'app/cookbooks/opengraph-image.tsx',
  'app/cookbooks/page.tsx', 'app/developers/page.tsx', 'app/guide/opengraph-image.tsx', 'app/guide/page.tsx',
  'app/ko/guide/opengraph-image.tsx', 'app/ko/guide/page.tsx', 'app/product-polish.css', 'app/resources/page.tsx',
  'components/api-try-it.tsx', 'components/changelog-list.tsx', 'components/guide/guide-media.module.css', 'components/guide/guide-media.tsx', 'components/guide/guide-page.tsx',
  'components/guide/guide-toc-spy.tsx',
  'components/guide/guide.module.css', 'e2e/keyless-try-it.spec.ts', 'lib/changelog.test.ts',
  'lib/changelog.ts', 'lib/cookbook-content.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/guide-content.test.ts',
  'lib/guide-content.ts', 'lib/keyless-read.test.ts', 'lib/keyless-read.ts', 'lib/keyless-try-it.test.ts',
  'lib/resources-hub.test.ts',
  'public/guide/guide-1-explore-desktop.en.vtt', 'public/guide/guide-1-explore-desktop.jpg',
  'public/guide/guide-1-explore-desktop.ko.vtt', 'public/guide/guide-1-explore-desktop.mp4',
  'public/guide/guide-1-explore-phone.en.vtt', 'public/guide/guide-1-explore-phone.jpg',
  'public/guide/guide-1-explore-phone.ko.vtt', 'public/guide/guide-1-explore-phone.mp4',
  'public/guide/guide-2-mcp-desktop.en.vtt', 'public/guide/guide-2-mcp-desktop.jpg', 'public/guide/guide-2-mcp-desktop.ko.vtt',
  'public/guide/guide-2-mcp-desktop.mp4', 'public/guide/guide-2-mcp-phone.en.vtt', 'public/guide/guide-2-mcp-phone.jpg',
  'public/guide/guide-2-mcp-phone.ko.vtt', 'public/guide/guide-2-mcp-phone.mp4', 'public/guide/guide-3-api-desktop.en.vtt',
  'public/guide/guide-3-api-desktop.jpg', 'public/guide/guide-3-api-desktop.ko.vtt', 'public/guide/guide-3-api-desktop.mp4',
  'public/guide/guide-3-api-phone.en.vtt', 'public/guide/guide-3-api-phone.jpg', 'public/guide/guide-3-api-phone.ko.vtt',
  'public/guide/guide-3-api-phone.mp4', 'public/guide/manifest.json',
]);
export const ENABLEMENT_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/benchmark-registry.test.ts', 'lib/benchmarks-page.test.ts', 'lib/brand-copy.test.ts', 'lib/brand-tokens.test.ts', 'lib/changelog.test.ts',
  'lib/cookbook-content.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/design-tokens.test.ts', 'lib/developer-snippets.test.ts',
  'lib/docs-content.test.ts', 'lib/docs-navigation.test.ts', 'lib/guide-content.test.ts', 'lib/keyless-read.test.ts',
  'lib/keyless-try-it.test.ts',
  'lib/product-claims-sync.test.ts', 'lib/resources-hub.test.ts', 'lib/seo-surface.test.ts', 'lib/site-nav-model.test.ts', 'lib/trust-page-answers.test.ts',
]);
// Phase 4 follow-ups (DELTA-REVIEW-2026-10-19 N-3): the browser suites that read this owner's pages. A change to only
// components/guide/* or app/product-polish.css selected no browser suite, so the /guide T3 template rule (templates), the token
// sweep (brand-tokens, whose unit twin lib/brand-tokens.test.ts reads app/product-polish.css and joins the units above), the
// keyless try-it this owner mounts on /developers, and the p4 spec's /developers, /docs/mcp and /guide checks could all regress
// unselected. Each has exactly one row in run-repair-check.mjs.
export const ENABLEMENT_AFFECTED_BROWSER_FILES = Object.freeze([
  'e2e/brand-tokens.spec.ts', 'e2e/keyless-try-it.spec.ts', 'e2e/p4-followups.spec.ts', 'e2e/templates.spec.ts',
]);
// Phase 4 follow-ups (codex/p4-followups-20261019): the four new or changed paths no owner listed. The RSC-leak probe and its
// fixture suite, the phase's browser spec, and lib/developer-snippets.ts (the MCP placeholder path). They select the probe suite,
// the two suites that read the snippets, the docs suite that pins the placeholder, the p4 spec and visual-refinement, which
// imports the snippets. Product code, so never nativeReuse.
export const P4_FOLLOWUPS_AFFECTED_PATHS = Object.freeze([
  'e2e/p4-followups.spec.ts', 'lib/developer-snippets.ts', 'lib/rsc-leak-probe.test.ts', 'scripts/launch-qa/rsc-leak-probe.mjs',
]);
export const P4_FOLLOWUPS_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/developer-snippets.test.ts', 'lib/docs-content.test.ts', 'lib/keyless-try-it.test.ts', 'lib/rsc-leak-probe.test.ts',
]);
export const P4_FOLLOWUPS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/p4-followups.spec.ts', 'e2e/visual-refinement.spec.ts']);
// Exact literal alternation: every regular-expression metacharacter is escaped, not only '.', because the cookbook route
// carries a literal [slug] segment that would otherwise be read as a character class.
const exactPathAlternation = paths => paths.map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
// WO-LI-2 phase A (large-intake-split): the isolated PDF splitter service and its part rule. Exact repo-root paths, no wildcard, no default
// owner: a new file in the service directory is unmapped until it is added here. The service lives at the repository root
// (quarantine-sidecar/, not nextjs/quarantine-sidecar/), so it needs root ownership like the CDR does. Nothing in this group is deployed, wired,
// or reads an environment; its Python suite is run by no hosted workflow yet (the CDR's is the same), so the group selects only the vitest files.
export const LARGE_INTAKE_SPLIT_SERVICE_PATHS = Object.freeze([
  '.dockerignore', '.gitattributes', 'Dockerfile', 'NOTICE', 'README.md', 'app.py', 'request_boundary.py', 'requirements.txt', 'runner.py', 'service.yaml', 'split_core.py', 'split_limits.py',
  'measure/gs3_part_inflation.py', 'measure/gs4_hostile.py',
  'tests/pdf_fixtures.py', 'tests/support.py', 'tests/test_app.py', 'tests/test_core.py', 'tests/test_runner.py', 'tests/test_service_definition.py',
  'tests/fixtures/encrypted_empty_user_password.pdf', 'tests/fixtures/encrypted_user_password.pdf',
].map(path => `quarantine-sidecar/split-cloudrun/${path}`));
export const LARGE_INTAKE_SPLIT_NEXTJS_PATHS = Object.freeze(['lib/large-intake/parts.ts', 'lib/large-intake/parts.test.ts', 'lib/large-intake/parts-cross-tree.test.ts'].map(path => `nextjs/${path}`));
export const LARGE_INTAKE_SPLIT_UNIT_FILES = Object.freeze(['lib/large-intake/parts.test.ts', 'lib/large-intake/parts-cross-tree.test.ts', 'lib/intake-ceiling-cross-tree.test.ts', 'lib/intake/split-plan.test.ts']);
// Exact public marketing endpoints observed at published024. No wildcard or default owner.
// Source, styles, SEO, media and their changed browser/unit contracts stay checked together.
// This adds no inherited PASS and always invalidates historical native reuse.
// Home Release 2 (main dbe22b1e, PR #149) adds the shared chrome it changed (root layout, font probe, both primary navs),
// the recompile scene stylesheet, the three suites for scenes this owner already holds, the consent reveal suite and five
// public specs (pricing-plan-overview reveals the card before refusing it). The Explore and workspace audit specs changed
// only to start from a stored consent refusal now that the card appears after 8 s. dialog-focus-audit runs in the audit
// project. explore-guided-entry is owned here without a browser row: the shared project map admits Explore only as
// explore.spec.ts in 1440. failure-states-audit has its browser row again (audit, audit-768, audit-1280, as its
// Playwright width list declares): since the PR #141 fix of 2026-10-16 its workspace-intake cases open the source review
// first, then take the 'Approve maximum & upload' fallback, on both the per-file and the whole-set approval path.
// UX program 2026-10-17 (phase 2 lanes P2-01..P2-21 and the phase 3 fixes, B-01): the public routes, stylesheets, shared public
// components, the consent-gated Vercel collector and funnel module, the claims registry, the Playwright config and the public
// specs and suites the program changed join these exact endpoints (135 now; the six of them main's enablement owner
// holds since PR #159 stay with that owner). They add their direct suites below and the
// templates, type-scale, site-alignment, brand-tokens, benchmarks, film-line and solutions browser suites, each with its reviewed
// project row in run-repair-check.mjs. Still exact paths, no wildcard and no default owner.
// Direction C (PR #183, 2026-11-04): /login's layout (its light viewport) and the explore frame on /product join as exact
// paths (135 -> 137), the same direct suites and browser specs; no suite or spec is added.
// Direction C round 3 (PR #194, 2026-11-05): the explore frame's two components (its rest focus on /product) and the capture
// component join as exact paths (139 -> 142); no suite or spec is added. The first-use spec gets its own owner below.
// Dark D4A (2026-12-14, 146 -> 163): the nine retired routes' files are deleted endpoints (opengraph-image, css modules, diagram/sample
// components, their page test) and two tests lost their importer of the deleted pages. A deleted path stays mapped (it is a changed endpoint);
// only a deleted check leaves the selected unit files (lib/product-left-column.test.ts here, lib/explore-frame.test.ts in trust-copy).
// s55 lme-competitor-chart (PR #576, 163 -> 167): the /benchmarks LME-S dot plot's component, its css module, its data module and that module's
// test join as exact paths; the test also joins the unit files (e2e/benchmarks.spec.ts already selects the browser suite).
// s56 benchmarks result boards (PR #646, five paths): the /benchmarks board component, its css module, its data module, that module's test and
// the /journal/research forensic note data join as exact paths; the test also joins the unit files.
export const PUBLIC_MARKETING_AFFECTED_PATHS = Object.freeze([
  "docs/gtm/CLAIMS_REGISTRY.yaml",
  "nextjs/app/arena/page.tsx",
  "nextjs/app/benchmarks/benchmarks.module.css",
  "nextjs/app/benchmarks/e2e-results.module.css",
  "nextjs/app/benchmarks/e2e-results.tsx",
  "nextjs/app/benchmarks/gdp-pdf/gdp-pdf.module.css",
  "nextjs/app/benchmarks/gdp-pdf/page.tsx",
  "nextjs/app/benchmarks/lme-chart.module.css",
  "nextjs/app/benchmarks/lme-chart.tsx",
  "nextjs/app/changelog/page.tsx",
  "nextjs/app/contact/page.tsx",
  "nextjs/app/demo/page.tsx",
  "nextjs/app/enterprise/page.tsx",
  "nextjs/app/error.tsx",
  "nextjs/app/evaluation/opengraph-image.tsx",
  "nextjs/app/evidence/page.tsx",
  "nextjs/app/explore/opengraph-image.tsx",
"nextjs/app/explore/page.tsx",
  "nextjs/app/how-it-works/opengraph-image.tsx",
  "nextjs/app/how-it-works/page.tsx",
  "nextjs/app/integrations/opengraph-image.tsx",
  "nextjs/app/integrations/page.tsx",
  "nextjs/app/knowledge-compiler/opengraph-image.tsx",
  "nextjs/app/knowledge-compiler/page.tsx",
  "nextjs/app/ko/contact/page.tsx",
  "nextjs/app/ko/evaluation/opengraph-image.tsx",
  "nextjs/app/ko/pricing/opengraph-image.tsx",
  "nextjs/app/ko/pricing/page.tsx",
  "nextjs/app/ko/pricing/pricing.module.css",
  "nextjs/app/landing-v2.css",
  "nextjs/app/layout.tsx",
  "nextjs/app/login/layout.tsx",
  "nextjs/app/not-found.tsx",
  "nextjs/app/paper-product.css",
  "nextjs/app/product/compiled-world/opengraph-image.tsx",
  "nextjs/app/product/compiled-world/page.tsx",
  "nextjs/app/product/continuous-knowledge/continuous-knowledge.module.css",
  "nextjs/app/product/continuous-knowledge/opengraph-image.tsx",
  "nextjs/app/product/continuous-knowledge/page.tsx",
  "nextjs/app/product/document-understanding/opengraph-image.tsx",
  "nextjs/app/product/document-understanding/page.tsx",
  "nextjs/app/product/knowledge-compiler/page.tsx",
  "nextjs/app/product/opengraph-image.tsx",
  "nextjs/app/product/page.tsx",
  "nextjs/app/reproducibility/page.tsx",
  "nextjs/app/research/page.tsx",
  "nextjs/app/resources/opengraph-image.tsx",
  "nextjs/app/resources/resources.module.css",
  "nextjs/app/security/page.tsx",
  "nextjs/app/sitemap.ts",
  "nextjs/app/solutions/page.tsx",
  "nextjs/app/solutions/solutions.module.css",
  "nextjs/app/sources/page.tsx",
  "nextjs/app/status/page.tsx",
  "nextjs/app/terms/page.tsx",
  "nextjs/app/trust/page.tsx",
  "nextjs/app/wanted-sans-korean.css",
  "nextjs/components/demo-version-diff.module.css",
  "nextjs/components/evaluation-page.module.css",
  "nextjs/components/evidence/region-highlight.module.css",
  "nextjs/components/explore/evidence-workbench.module.css",
  "nextjs/components/explore/explore-frame-canvas.tsx",
  "nextjs/components/explore/explore-frame.module.css",
  "nextjs/components/explore/explore-frame.tsx",
  "nextjs/components/explore/explore-stage.module.css",
  "nextjs/components/font-outline-probe.tsx",
  "nextjs/components/knowledge-compiler-diagram.module.css",
  "nextjs/components/knowledge-compiler-diagram.tsx",
  "nextjs/components/landing-v2/hero-statement.tsx",
  "nextjs/components/landing-v2/hero-still.tsx",
  "nextjs/components/landing-v2/home-measurement.tsx",
  "nextjs/components/landing-v2/product-capture.tsx",
  "nextjs/components/landing-v2/scenes/recompile.module.css",
  "nextjs/components/landing-v2/scenes/recompile.tsx",
  "nextjs/components/landing-v2/scenes/start.module.css",
  "nextjs/components/landing-v2/scenes/start.tsx",
  "nextjs/components/landing-v2/scenes/trust.module.css",
  "nextjs/components/landing-v2/scenes/trust.tsx",
  "nextjs/components/landing-v2/source-first-home.module.css",
  "nextjs/components/landing-v2/source-inspection-film.tsx",
  "nextjs/components/marketing-consent.module.css",
  "nextjs/components/marketing-story.module.css",
  "nextjs/components/mobile-primary-nav.tsx",
  "nextjs/components/policy-layout.tsx",
  "nextjs/components/pricing-plan-overview.module.css",
  "nextjs/components/public-package-proof.tsx",
  "nextjs/components/public-page-shell.tsx",
  "nextjs/components/public-proof-registry.module.css",
  "nextjs/components/public-proof-registry.tsx",
  "nextjs/components/public-site-chrome.module.css",
  "nextjs/components/public-site-chrome.tsx",
  "nextjs/components/signed-product-demo.module.css",
  "nextjs/components/site-nav/desktop-primary-nav.tsx",
  "nextjs/components/vercel-collector.tsx",
  "nextjs/components/world-diff-sample.tsx",
  "nextjs/components/world-recompile-timeline.tsx",
  "nextjs/e2e/benchmarks.spec.ts",
  "nextjs/e2e/brand-tokens.spec.ts",
  "nextjs/e2e/compiler-contract.spec.ts",
  "nextjs/e2e/detail-integrity.spec.ts",
  "nextjs/e2e/dialog-focus-audit.spec.ts",
  "nextjs/e2e/evidence-first.spec.ts",
  "nextjs/e2e/explore-guided-entry.spec.ts",
  "nextjs/e2e/failure-states-audit.spec.ts",
  "nextjs/e2e/film-line-stability.spec.ts",
  "nextjs/e2e/hero-four-stage-restoration.spec.ts",
  "nextjs/e2e/hero-home-responsive.spec.ts",
  "nextjs/e2e/home-evidence-line.spec.ts",
  "nextjs/e2e/home-source-routes.spec.ts",
  "nextjs/e2e/landing-hero-mobile.spec.ts",
  "nextjs/e2e/launch-qa-accessibility.spec.ts",
  "nextjs/e2e/launch-qa-mobile-nav.spec.ts",
  "nextjs/e2e/marketing-consent.spec.ts",
  "nextjs/e2e/marketing-story.spec.ts",
  "nextjs/e2e/mobile-landing.spec.ts",
  "nextjs/e2e/premium-craft.spec.ts",
  "nextjs/e2e/pricing-plan-overview.spec.ts",
  "nextjs/e2e/production-hardening.spec.ts",
  "nextjs/e2e/public-composition.spec.ts",
  "nextjs/e2e/public-layout-balance.spec.ts",
  "nextjs/e2e/public-package-proof.spec.ts",
  "nextjs/e2e/site-alignment.spec.ts",
  "nextjs/e2e/site-chrome-v2.spec.ts",
  "nextjs/e2e/site-nav.spec.ts",
  "nextjs/e2e/solutions-workflows.spec.ts",
  "nextjs/e2e/sources.spec.ts",
  "nextjs/e2e/support/overflow.ts",
  "nextjs/e2e/templates.spec.ts",
  "nextjs/e2e/type-scale.spec.ts",
  "nextjs/e2e/ultimate-blueprint.spec.ts",
  "nextjs/e2e/ux-polish.spec.ts",
  "nextjs/e2e/visual-continuity.spec.ts",
  "nextjs/e2e/visual-refinement.spec.ts",
  "nextjs/lib/benchmark-registry.test.ts",
  "nextjs/lib/benchmark-registry.ts",
  "nextjs/lib/brand-copy.test.ts",
  "nextjs/lib/brand-tokens.test.ts",
  "nextjs/lib/continuous-knowledge-page.test.ts",
  "nextjs/lib/e2e-results.test.ts",
  "nextjs/lib/e2e-results.ts",
  "nextjs/lib/forensic-note.ts",
  "nextjs/lib/evidence-regions.test.ts",
  "nextjs/lib/funnel-events.ts",
  "nextjs/lib/hero-phone-mode.ts",
  "nextjs/lib/landing-v2-hero-statement.test.ts",
  "nextjs/lib/landing-v2-motion.test.ts",
  "nextjs/lib/landing-v2-recompile.test.ts",
  "nextjs/lib/landing-v2-recompile.ts",
  "nextjs/lib/landing-v2-start.test.ts",
  "nextjs/lib/landing-v2-tokens.test.ts",
  "nextjs/lib/landing-v2-trust.test.ts",
  "nextjs/lib/lme-competitor-chart.test.ts",
  "nextjs/lib/lme-competitor-chart.ts",
  "nextjs/lib/marketing-consent-reveal.test.ts",
  "nextjs/lib/marketing-story.test.ts",
  "nextjs/lib/og-card-frame.test.ts",
  "nextjs/lib/product-left-column.test.ts",
  "nextjs/lib/production-posture.test.ts",
  "nextjs/lib/seo-surface.test.ts",
  "nextjs/lib/site-nav-model.test.ts",
  "nextjs/lib/site-navigation.ts",
  "nextjs/lib/solution-proof-sample.test.ts",
  "nextjs/lib/visual-refinement.test.ts",
  "nextjs/playwright.config.ts",
  "nextjs/public/film/source-inspection/desktop.webm",
  "nextjs/public/film/source-inspection/desktop.webp",
  "nextjs/public/film/source-inspection/en.vtt",
  "nextjs/public/film/source-inspection/ko.vtt",
  "nextjs/public/film/source-inspection/manifest.json",
  "nextjs/public/film/source-inspection/mobile.webm",
  "nextjs/public/film/source-inspection/mobile.webp",
  "nextjs/public/llms.txt",
  // 2026-12-08, the `/` LCP lane after #299: app/tavonel.css was split into one sheet per surface.
  // The sheets and their guard are public-surface CSS, so they are owned by this group exactly.
]);
// lib/g1-copy-truth.test.ts pins public/llms.txt's quickstart and integrations lines since the G1-COPY fix round (COPY re-review R2-N2).
export const PUBLIC_MARKETING_AFFECTED_UNIT_FILES = Object.freeze([
  "lib/benchmark-registry.test.ts",
  "lib/benchmarks-page.test.ts",
  "lib/brand-copy.test.ts",
  "lib/brand-tokens.test.ts",
  "lib/category-guide.test.ts",
  "lib/changelog.test.ts",
  "lib/contact-qualification.test.ts",
  "lib/cookbook-content.test.ts",
  "lib/copy-trust-guard.test.ts",
  "lib/developer-snippets.test.ts",
  "lib/docs-navigation.test.ts",
  "lib/e2e-results.test.ts",
  "lib/evidence-regions.test.ts",
  "lib/explore-sample-labels.test.ts",
  "lib/explore-sample.test.ts",
  "lib/explore-story.test.ts",
  "lib/funnel-events.test.ts",
  "lib/g1-copy-truth.test.ts",
  "lib/gdp-pdf-page-data.test.ts",
  "lib/landing-v2-hero-statement.test.ts",
  "lib/landing-v2-motion.test.ts",
  "lib/landing-v2-page.test.ts",
  "lib/landing-v2-recompile.test.ts",
  "lib/landing-v2-start.test.ts",
  "lib/landing-v2-tokens.test.ts",
  "lib/landing-v2-trust.test.ts",
  "lib/legal-terms-consistency.test.ts",
  "lib/lme-competitor-chart.test.ts",
  "lib/marketing-analytics.test.ts",
  "lib/marketing-consent-reveal.test.ts",
  "lib/marketing-story.test.ts",
  "lib/og-card-frame.test.ts",
  "lib/one-path-contract.test.ts",
  "lib/pilot-evaluation-worksheet.test.ts",
  "lib/pricing-plan-overview.test.ts",
  "lib/product-claims-sync.test.ts",
  "lib/production-hardening.test.ts",
  "lib/production-posture.test.ts",
  "lib/prohibited-phrases.test.ts",
  "lib/public-package-proof.test.ts",
  "lib/resources-hub.test.ts",
  "lib/sample-analytics-admission.test.ts",
  "lib/seo-surface.test.ts",
  "lib/site-nav-model.test.ts",
  "lib/solution-proof-sample.test.ts",
  "lib/solutions-hub.test.ts",
  "lib/solutions-thumbnails.test.ts",
  "lib/status-probe.test.ts",
  "lib/structured-data.test.ts",
  "lib/support-targets.test.ts",
  "lib/trust-page-answers.test.ts",
  "lib/trust-provisions.test.ts",
  "lib/ui-sweep-2026-09-22.test.ts",
  "lib/visual-refinement.test.ts",
]);
export const PUBLIC_MARKETING_AFFECTED_BROWSER_FILES = Object.freeze([
  "e2e/benchmarks.spec.ts",
  "e2e/brand-tokens.spec.ts",
  "e2e/compiler-contract.spec.ts",
  "e2e/detail-integrity.spec.ts",
  "e2e/dialog-focus-audit.spec.ts",
  "e2e/evidence-first.spec.ts",
  "e2e/failure-states-audit.spec.ts",
  "e2e/film-line-stability.spec.ts",
  "e2e/hero-home-responsive.spec.ts",
  "e2e/home-evidence-line.spec.ts",
  "e2e/home-source-routes.spec.ts",
  "e2e/landing-hero-mobile.spec.ts",
  "e2e/launch-qa-accessibility.spec.ts",
  "e2e/launch-qa-mobile-nav.spec.ts",
  "e2e/marketing-consent.spec.ts",
  "e2e/marketing-story.spec.ts",
  "e2e/mobile-landing.spec.ts",
  "e2e/premium-craft.spec.ts",
  "e2e/pricing-plan-overview.spec.ts",
  "e2e/production-hardening.spec.ts",
  "e2e/public-composition.spec.ts",
  "e2e/public-layout-balance.spec.ts",
  "e2e/public-package-proof.spec.ts",
  "e2e/site-alignment.spec.ts",
  "e2e/site-chrome-v2.spec.ts",
  "e2e/site-nav.spec.ts",
  "e2e/solutions-workflows.spec.ts",
  "e2e/sources.spec.ts",
  "e2e/templates.spec.ts",
  "e2e/type-scale.spec.ts",
  "e2e/ux-polish.spec.ts",
  "e2e/visual-continuity.spec.ts",
  "e2e/visual-refinement.spec.ts",
]);
// The only package delta reviewed here adds two already locked ESLint plugins as direct devDependencies.
// Pin both Git postimages; any further dependency change requires a new reviewed owner, not admission by filename.
// B-01 (2026-10-19): package.json re-pinned after review of the one later delta, P2-17 daf71ecb: `test:scripts` also runs
// scripts/release-gate-check.test.mjs, and a `release:gate-check` script runs the read-only check. Two script lines, no
// dependency, lockfile or engine change; the lockfile pin is unchanged.
// SEC (2026-10-25): both pins re-pinned after review of the next 15.5.24 → 15.5.28 security bump (GHSA-2464-fhr4-w9xw): package.json range
// ^15.5.9 → ^15.5.28; the lockfile moves only next, sharp 0.35.4 → 0.35.5, @img/sharp-libvips-* 1.3.3 → 1.3.4 and next's own caniuse-lite,
// nanoid and source-map-js. Lockfile-only resolution, no source change.
// D-05 R4 (PR #176): package.json re-pinned after one script delta: `prebuild` now starts with
// `node scripts/gate-surface.mjs --deploy`, the gate-surface digest step. No dependency, lockfile or engine change.
// OPS GAPS (2026-12-10): both pins re-pinned after review of one dependency add, `@sentry/nextjs` ^11.25.0 (peer next ^15), for
// server-side error reporting that is off unless SENTRY_DSN is set (lib/sentry-server.ts). package.json gains that one line; the
// lockfile gains the Sentry tree and moves nothing else that is already pinned.
// FLAKE (2026-12-13): package.json re-pinned after two script adds, `lint:cached` and `check:local`
// (eslint --cache for repeated local gate runs); `check`/`lint` byte-identical, no dependency, lockfile or engine change.
// V35 (INTEGRATION-FND step 03, W35-08b): both pins re-pinned after review of the one delta, ADR lock L9: nextjs/package.json adds the single
// exact-pinned devDependency "@electric-sql/pglite": "0.5.17" (in-process PostgreSQL for the job-ledger SQL suites; no script, engine or
// other dependency change); the lockfile adds only that package's importer entry, its integrity line and its snapshot (8 lines).
// s56 vision reader: both pins re-pinned for two dependency adds, "@anthropic-ai/sdk" ^1.25.0 (the Ask vision reader) and
// "@napi-rs/canvas" ^1.0.8 (already locked as pdfjs-dist's optional canvas; now direct, for server rendering). The lockfile
// gains the SDK and its own dependencies; no existing version moves, no script or engine change.
// s56 PR4b: tsconfig.json pinned after review of one compiler option, "allowImportingTsExtensions": true (noEmit project; lets
// lib/immutable-keys.ts name shared/nativeTextInputs.ts so Node's native ESM loads it). Any later tsconfig edit needs a re-pin.
// P1-12 (s62, 2027-01-02): both pins re-pinned for the next 15.5.28 → 15.5.29 security patch. package.json range ^15.5.29;
// the lockfile moves only next, @next/env and the @next/swc-* binaries, held at 15.5.29. No other version, script or source change.
export const MARKETING_TOOLING_POSTIMAGES = Object.freeze({
  "nextjs/package.json": "38c9d82719fb6f358325b0e97d501fbe719ddfe1b5606da5390b7cf2e2eb8296",
  "nextjs/pnpm-lock.yaml": "a260b516bc2f14fc1a01385d3592afa7bc0f2f9cfa12067531878cda8697161c",
  "nextjs/tsconfig.json": "1ab3bfe917e060929e0c2466651439af055c5e582b21e8d0b2b7713976e2031e"
});
// Shared test discovery: the exact global Vitest config, edited by the product author. A change is admitted only when every
// existing include survives, the additions are the registered mobile-view suite and the five PR suites that the repair-only
// configs used to discover alone (so `pnpm test` and the prebuild hermetic run them), and nothing outside the include list moved.
export const VITEST_DISCOVERY_CONFIG_PATH = 'nextjs/vitest.config.ts';
export const VITEST_DISCOVERY_INCLUDES = Object.freeze([
  'lib/**/*.test.ts', 'lib/**/*.spec.ts', 'eval/**/metrics.test.ts',
  'components/explore/evidence-workbench.test.tsx', 'components/landing-v2/hero-source-card.test.tsx', 'components/evaluation-page.test.tsx',
  'components/compile-stage-player.mobile-view.test.tsx',
  'components/compile-stage.test.tsx', 'components/intake-triage-review.test.tsx', 'components/intake-triage-review.interaction.test.ts',
  'app/api/documents/**/route.test.ts', 'app/api/compile-jobs/route.test.ts',
  'scripts/router/*.test.mjs', 'scripts/billing/*.test.mjs',
]);
const VITEST_DISCOVERY_INCLUDE_SLOT = '\n    include: [@@],\n';
// The config with its include list cut out: root, JSX runtime, alias, environment, env and comments stay byte-exact.
const VITEST_DISCOVERY_FRAME = [
  'import { defineConfig } from "vitest/config";',
  'import path from "node:path";',
  '',
  'const packageRoot = path.resolve(import.meta.dirname);',
  '',
  'export default defineConfig({',
  '  root: packageRoot,',
  '  // Component render tests use the same automatic JSX runtime as Next.js.',
  '  esbuild: { jsx: "automatic" },',
  '  resolve: {',
  '    alias: { "@": packageRoot },',
  '  },',
  '  test: {',
  '    environment: "node",',
  '    // Deployment flags must not turn isolated route tests into live database calls.',
  '    // Durable boundary suites explicitly stub production/opt-in mode and the RPC.',
  '    env: { VERCEL_ENV: "preview", TAVONEL_DURABLE_WORKSPACE_GUARDS: "0" },',
  '    // The eval metric tests only: pure functions over committed result files, fast enough for',
  '    // every run. eval/ask-eval/run.harness.test.ts and eval/k08-live-engine/emit-inputs.test.ts',
  '    // stay out -- they write report files and take minutes, and live in eval/vitest.config.ts.',
  '    // scripts/router/*, scripts/billing/*: operator CLIs whose pure planning/aggregation half is unit tested here.',
].join('\n') + VITEST_DISCOVERY_INCLUDE_SLOT + '  },\n});\n';
export function vitestDiscoveryConfigFailures(source) {
  const text = String(source).replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  const lists = [...text.matchAll(/\n    include: \[([^\]]*)\],\n/g)];
  if (lists.length !== 1) return ['the config must declare exactly one include list'];
  const failures = [];
  if (text.replace(lists[0][0], VITEST_DISCOVERY_INCLUDE_SLOT) !== VITEST_DISCOVERY_FRAME) failures.push('changed outside its include list (root, runtime, JSX, alias, environment and env stay fixed)');
  const body = lists[0][1], includes = [...body.matchAll(/"([^"\\\n]*)"/g)].map(match => match[1]);
  if (body.replace(/"[^"\\\n]*"/g, '').replace(/[\s,]/g, '')) failures.push('the include list may hold only double-quoted path literals');
  for (const include of VITEST_DISCOVERY_INCLUDES) if (!includes.includes(include)) failures.push(`include is missing: ${include}`);
  for (const include of new Set(includes)) {
    if (!VITEST_DISCOVERY_INCLUDES.includes(include)) failures.push(`include is not admitted: ${include}`);
    else if (includes.indexOf(include) !== includes.lastIndexOf(include)) failures.push(`include is duplicated: ${include}`);
  }
  return failures;
}
// W2-E2 answerability gate (codex/w2-e2-20261108): the pure gate, its shadow wiring and suite, and the pre-registered
// replay under eval/ask-quality/e2 (prereg, replay module, runner, README, its synthetic suite and the two committed receipts).
// They select the gate's suite and the replay's suite. The Ask route the shadow is wired into stays with
// w1-remote-mcp-a1-a5 (one owner per path), which now selects lib/answerability.test.ts for it. Product code, so never
// nativeReuse; exact paths, no wildcard, no default owner; eval/ask-quality/cache and any later receipt stay unmapped.
export const ASK_ANSWERABILITY_E2_AFFECTED_PATHS = Object.freeze([
  'eval/ask-quality/e2/PREREG-E2.json', 'eval/ask-quality/e2/README.md', 'eval/ask-quality/e2/e2.ts', 'eval/ask-quality/e2/metrics.test.ts', 'eval/ask-quality/e2/receipts/calibration-2026-11-08T082201899Z-99e9448d5587.json', 'eval/ask-quality/e2/receipts/holdout-2026-11-08T082317556Z-9dd7cb825748.json', 'eval/ask-quality/e2/run_e2.mjs', 'lib/answerability-shadow.ts', 'lib/answerability.test.ts', 'lib/answerability.ts',
]);
export const ASK_ANSWERABILITY_E2_AFFECTED_UNIT_FILES = Object.freeze(['eval/ask-quality/e2/metrics.test.ts', 'lib/answerability.test.ts']);
// J10 (/ask claim-to-evidence grounding check, shadow, default off): the pure core, its shadow wiring and their suites,
// plus the Ask reader route suite that pins "same response, one hash-only line". The Ask route and ask-sota-reader.test.ts
// keep their owners. Product code, so never nativeReuse; exact paths.
export const ASK_CLAIM_GROUNDING_J10_AFFECTED_PATHS = Object.freeze([
  'lib/ask-claim-judge.test.ts', 'lib/ask-claim-judge.ts', 'lib/ask-claim-shadow.test.ts', 'lib/ask-claim-shadow.ts', 'lib/ask-claim-verify.test.ts',
  'lib/ask-claim-verify.ts', 'lib/jev-decision-gateway.ts',
]);
export const ASK_CLAIM_GROUNDING_J10_AFFECTED_UNIT_FILES = Object.freeze(['lib/ask-claim-judge.test.ts', 'lib/ask-claim-shadow.test.ts', 'lib/ask-claim-verify.test.ts', 'lib/ask-sota-reader.test.ts']);
// J13 (de-identified ops/failure triage, shadow, default off): the classifier and its suite, which also pins the one
// call in operations-alert-triggers.ts (that file keeps its owner). Product code, so never nativeReuse; exact paths.
export const JEV_OPS_TRIAGE_J13_AFFECTED_PATHS = Object.freeze(['lib/jev-ops-triage.test.ts', 'lib/jev-ops-triage.ts']);
export const JEV_OPS_TRIAGE_J13_AFFECTED_UNIT_FILES = Object.freeze(['lib/jev-ops-triage.test.ts']);
// J12 (onboarding goal and World template recommender, default off): the pure module and its suite. The agent tool file that
// exposes it stays with jev-gate-control-plane. Product code, so never nativeReuse; exact paths.
export const ONBOARDING_RECOMMEND_J12_AFFECTED_PATHS = Object.freeze([
  'lib/onboarding-goal-recommend.test.ts', 'lib/onboarding-goal-recommend.ts',
]);
export const ONBOARDING_RECOMMEND_J12_AFFECTED_UNIT_FILES = Object.freeze(['lib/onboarding-goal-recommend.test.ts']);
// J07 (contradiction / revision update / scope difference, advisory, default off): the classifier and its suite.
// Nothing imports it yet. Product code, so never nativeReuse; exact paths.
export const JEV_J07_PAIR_S56_AFFECTED_PATHS = Object.freeze(['lib/jev-j07-pair-classify.test.ts', 'lib/jev-j07-pair-classify.ts']);
export const JEV_J07_PAIR_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/jev-j07-pair-classify.test.ts']);
// s56 MCP Apps cards (/api/mcp, TAVONEL_REMOTE_MCP_UI, default off): the facade, the two views, the diff pairing and their suite, which
// drives the route; the stage-2 and facade suites pin what the route answers with the flag off. Product code, so never nativeReuse.
export const MCP_APPS_CARDS_S56_AFFECTED_PATHS = Object.freeze([
  'lib/remote-mcp-page-image.test.ts', 'lib/remote-mcp-page-image.ts',
  'lib/remote-mcp-ui-diff.ts', 'lib/remote-mcp-ui-html.ts', 'lib/remote-mcp-ui.test.ts', 'lib/remote-mcp-ui.ts',
]);
export const MCP_APPS_CARDS_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/remote-mcp-facade.test.ts', 'lib/remote-mcp-page-image.test.ts', 'lib/remote-mcp-stages.test.ts', 'lib/remote-mcp-ui.test.ts',
]);
// s56 vision routing (/ask, shadow and routed, default off): the routing, rendering and vision reader modules and their suites, plus the Ask reader route suite that pins
// the flag-off response. The Ask route and ask-sota-reader.test.ts keep their owners. Product code, so never nativeReuse; exact paths.
export const ASK_VISION_ROUTE_S56_AFFECTED_PATHS = Object.freeze([
  'lib/ask-vision-pages.ts', 'lib/ask-vision-reader.test.ts', 'lib/ask-vision-reader.ts', 'lib/ask-vision-route.test.ts', 'lib/ask-vision-route.ts',
]);
export const ASK_VISION_ROUTE_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/ask-sota-reader.test.ts', 'lib/ask-vision-reader.test.ts', 'lib/ask-vision-route.test.ts',
]);
// s56 worked benchmark cases (/benchmarks/cases): the page, its component, data and suite. lib/v34/route-design.ts and its test keep
// their owners. Public copy, so never nativeReuse; exact paths.
export const HARDEST_CASES_S56_AFFECTED_PATHS = Object.freeze([
  'app/benchmarks/cases/page.tsx', 'components/benchmarks/hardest-cases.module.css', 'components/benchmarks/hardest-cases.tsx',
  'components/v34/hard-cases/hard-cases.module.css', 'components/v34/hard-cases/hard-cases.tsx',
  'lib/hardest-cases.test.ts', 'lib/hardest-cases.ts', 'lib/v34/hard-cases-home.test.ts',
]);
export const HARDEST_CASES_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/hardest-cases.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/v34/hard-cases-home.test.ts', 'lib/v34/route-design.test.ts',
]);
// s56 home launch (PR #650): the home proof figures and their suite, the published LongMemEval-S misses and the two crops of the
// Apple 10-K p.32 the evidence bridge shows. The home route files, pages.manifest.json and render-source-pages.mjs keep their
// owners. Public copy, so never nativeReuse; exact paths.
export const HOME_LAUNCH_S56_AFFECTED_PATHS = Object.freeze([
  'components/v34/routes/home/proof-trace-visual.module.css', 'components/v34/routes/home/proof-trace-visual.tsx',
  'lib/v34/home-benchmarks.test.ts', 'lib/v34/home-benchmarks.ts', 'public/benchmark-data/longmemeval-s-500q-misses.json',
  'public/explore-sample/pages/apple-2025-form-10-k-p032-r31-140-965-234.webp', 'public/explore-sample/pages/apple-2025-form-10-k-p032.webp',
]);
export const HOME_LAUNCH_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/source-page-rasters.test.ts', 'lib/v34/home-benchmarks.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/route-bodies.test.ts',
  'lib/v34/source-licenses.test.ts',
]);
export const HOME_LAUNCH_S56_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/home-v34.spec.ts']);
// s56 home Proof stage (the four-trace block under the hero): its component, data, sheet, suite and three committed source
// images. home.tsx keeps its owner. Public copy, so never nativeReuse; exact paths.
export const HOME_PROOF_STAGE_S56_AFFECTED_PATHS = Object.freeze([
  'components/v34/proof-stage/content.ts', 'components/v34/proof-stage/proof-stage.module.css', 'components/v34/proof-stage/proof-stage.tsx', 'lib/v34/proof-stage.test.ts', 'public/proof-stage/3m-2018-10k-p058-ppe.webp', 'public/proof-stage/3m-2018-10k-p058.webp', 'public/proof-stage/us5456789-sheet1.webp',
]);
export const HOME_PROOF_STAGE_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/v34/css-containment.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/proof-stage.test.ts', 'lib/v34/proof-surface-crawl.test.ts', 'lib/v34/route-design.test.ts',
]);
// s56 comparison pictures (U2 + U5): radar, cost scatter, dual bar cards and the stacking table, and their suite. No page imports them yet. Exact paths.
export const COMPARE_VISUALS_S56_AFFECTED_PATHS = Object.freeze([
  'components/v34/compare/compare-visuals.module.css', 'components/v34/compare/cost-scatter.tsx', 'components/v34/compare/dual-bar-card.tsx', 'components/v34/compare/measure.ts', 'components/v34/compare/radar-chart.tsx', 'components/v34/compare/source-note.tsx', 'components/v34/compare/stack-table.tsx', 'lib/compare-visuals.test.ts',
]);
export const COMPARE_VISUALS_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/compare-visuals.test.ts', 'lib/prohibited-phrases.test.ts', 'lib/v34/css-containment.test.ts']);
// s56 home memory chart: the client chart of the LongMemEval-S band, its sheet and its suite. home.tsx, home-benchmarks.ts and
// home-page.test.ts keep their owners. Public copy, so never nativeReuse; exact paths.
export const HOME_MEMORY_CHART_S56_AFFECTED_PATHS = Object.freeze([
  'components/v34/routes/home/memory-chart.module.css', 'components/v34/routes/home/memory-chart.tsx', 'lib/v34/memory-chart.test.ts',
]);
export const HOME_MEMORY_CHART_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/v34/css-containment.test.ts', 'lib/v34/home-benchmarks.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/memory-chart.test.ts',
  'lib/v34/shell-client-weight.test.ts',
]);
// Library organize B2 (codex/w2-b2-20261108): the near-duplicate, document-type and topic-tag shadow methods, their intake
// recorder and Library DTOs, and their suite. The compile-run hook keeps its compile-source-observations owner, which already
// selects collection-compile-run.test.ts; this owner selects it too because the recorder is asserted from the compile side.
// The migrations and pgTAP fixtures keep the database-contract owner; founder-test-reset-migration.test.ts keeps library-dedup-b1.
// No browser suite: nothing renders it yet (B4). Never nativeReuse.
export const LIBRARY_ORGANIZE_B2_AFFECTED_PATHS = Object.freeze(['lib/library-methods.ts', 'lib/library-shadow.test.ts', 'lib/library-shadow.ts']);
export const LIBRARY_ORGANIZE_B2_AFFECTED_UNIT_FILES = Object.freeze(['lib/collection-compile-run.test.ts', 'lib/library-shadow.test.ts']);
// W2-D intake (codex/w2-d-20261108, PROGRAM-2026-11-04 §4.D D1/D3): the stage-1 capability-route suite and the table
// product-DPI Arena harness with its Python suite. Repository-relative, because the harness lives beside the CDR. The shared
// ceiling, the CDR, reader and worker sources keep their owners (table-read-intake-ceiling, cdr-cloudrun-service,
// ocr-gpu-worker, ocr-worker). The two direct suites are the stage-1 route suite and the cross-tree pin; the harness's own
// pytest runs in malware-scan-qualification with the rest of tests/. No browser, database or worker lane. Never nativeReuse.
export const W2_D_INTAKE_STAGE1_AFFECTED_PATHS = Object.freeze([
  'nextjs/lib/processing-ceiling-stage1.test.ts',
  'quarantine-sidecar/cdr-cloudrun/table_dpi_arena.py',
  'quarantine-sidecar/cdr-cloudrun/tests/test_table_dpi_arena.py',
]);
export const W2_D_INTAKE_STAGE1_AFFECTED_UNIT_FILES = Object.freeze(['lib/intake-ceiling-cross-tree.test.ts', 'lib/processing-ceiling-stage1.test.ts']);
// Ceiling stage 1b (WO-CEILING-2, 25 MiB / 80 pages, inactive until measured): the route and selection-time suite, the measurement
// evaluator and its suite, the browser upload timeout that now scales with the ceiling, and the root migration contract suite. The
// shared ceiling, worker, rasterizer and SQL files keep their owners (table-read-intake-ceiling, ocr-worker, cdr-cloudrun-service,
// database-contract). server/foundation/intakeCeilingMigration.test.ts runs under the root vitest (`vitest run` at the repository
// root), not this directory's, so it names no unit suite here. No browser, database or worker lane. Never nativeReuse.
export const CEILING_STAGE_1B_AFFECTED_PATHS = Object.freeze([
  'nextjs/lib/ceiling-stage-1b-measure.test.ts',
  'nextjs/lib/processing-ceiling-stage1b.test.ts',
  'nextjs/lib/upload-transfer.ts',
  'nextjs/scripts/ceiling-stage-1b-measure.mjs',
  'server/foundation/intakeCeilingMigration.test.ts',
]);
export const CEILING_STAGE_1B_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/ceiling-stage-1b-measure.test.ts', 'lib/intake-ceiling-cross-tree.test.ts', 'lib/processing-ceiling-stage1b.test.ts', 'lib/upload-transfer.test.ts',
]);
// Large-source intake copy (codex/large-source-segmentation-20261110, ADR-0006): the drop box's limits notice, which now states
// the per-source ceiling, and its suite. The notice is rendered by the workspace, whose suite pins the call. Product copy, so
// never nativeReuse. No browser, database or worker lane.
export const LARGE_SOURCE_INTAKE_COPY_AFFECTED_PATHS = Object.freeze(['nextjs/lib/compile-limits.test.ts', 'nextjs/lib/compile-limits.ts', 'nextjs/lib/page-count.test.ts', 'nextjs/lib/page-count.ts']);
export const LARGE_SOURCE_INTAKE_COPY_AFFECTED_UNIT_FILES = Object.freeze(['lib/compile-limits.test.ts', 'lib/intake-approval-rollout-off.test.ts', 'lib/page-count.test.ts', 'lib/workspace-existing-compile.test.ts']);
// V35 W35-06 (INTEGRATION-FND step 01): partitioned resumable classification, duplicate review and the sealed gold-manifest evaluation harness.
// Not wired into any route, job or flag; every module is a library plus its own suite. Product code, so never nativeReuse. No browser, database or worker lane.
export const V35_LIBRARY_EVAL_AFFECTED_PATHS = Object.freeze(['nextjs/lib/library-eval-gate-core.ts', 'nextjs/lib/library-eval-gate.ts', 'nextjs/lib/library-eval-manifest.test.ts', 'nextjs/lib/library-eval-manifest.ts', 'nextjs/lib/library-eval-shipped.test.ts', 'nextjs/lib/library-eval-synthetic.test.ts', 'nextjs/lib/library-eval-synthetic.ts', 'nextjs/lib/library-eval-trusted-keys.ts', 'nextjs/lib/library-eval.test.ts', 'nextjs/lib/library-eval.ts', 'nextjs/lib/library-partition-cohort.test.ts', 'nextjs/lib/library-partition-review.test.ts', 'nextjs/lib/library-partition-review.ts', 'nextjs/lib/library-partition.test.ts', 'nextjs/lib/library-partition.ts']);
export const V35_LIBRARY_EVAL_AFFECTED_UNIT_FILES = Object.freeze(['lib/library-eval-manifest.test.ts', 'lib/library-eval-shipped.test.ts', 'lib/library-eval-synthetic.test.ts', 'lib/library-eval.test.ts', 'lib/library-partition-cohort.test.ts', 'lib/library-partition-review.test.ts', 'lib/library-partition.test.ts']);
// V35 W35-08 (INTEGRATION-FND step 02): approval-bound job authority, settlement ledger and the compile worker's ledger wiring, behind TAVONEL_COMPILE_LEDGER_MODE (default off).
// Library code plus its own suites and the worker differential fixture. Product code, so never nativeReuse. No browser, database or worker lane.
export const V35_COMPILE_JOB_LEDGER_AFFECTED_PATHS = Object.freeze(['nextjs/lib/compile-job-approval.test.ts', 'nextjs/lib/compile-job-approval.ts', 'nextjs/lib/compile-job-run-ledger-routes.test.ts', 'nextjs/lib/compile-job-run-ledger-wiring.test.ts', 'nextjs/lib/compile-job-run-ledger-wiring.ts', 'nextjs/lib/compile-job-run-ledger.test.ts', 'nextjs/lib/compile-job-run-ledger.ts', 'nextjs/lib/compile-job-v35-invariants.test.ts', 'nextjs/lib/compile-job-v35-invariants.ts', 'nextjs/lib/compile-job-v35-state.test.ts', 'nextjs/lib/compile-job-v35-state.ts', 'nextjs/lib/compile-job-v35.test.ts', 'nextjs/lib/compile-job-v35.ts', 'nextjs/lib/compile-job-worker-base.fixture.ts', 'nextjs/lib/compile-job-worker.differential.test.ts']);
export const V35_COMPILE_JOB_LEDGER_AFFECTED_UNIT_FILES = Object.freeze(['lib/compile-job-approval.test.ts', 'lib/compile-job-run-ledger-routes.test.ts', 'lib/compile-job-run-ledger-wiring.test.ts', 'lib/compile-job-run-ledger.test.ts', 'lib/compile-job-v35-invariants.test.ts', 'lib/compile-job-v35-state.test.ts', 'lib/compile-job-v35.test.ts', 'lib/compile-job-worker.differential.test.ts']);
// V35 W35-08b (INTEGRATION-FND step 03): the durable SQL job-ledger port (supabase, psql and audit adapters, key derivation, operation approvals) and the optional local-PostgreSQL helper its real-database suite uses.
// The SQL itself is owned by database-contract; these are the TypeScript port and its suites. The realpg suite skips its real-database cases unless V35_LOCAL_PG_URL is set and still passes its unset-case. Product code, so never nativeReuse. No browser lane.
export const V35_COMPILE_JOB_LEDGER_SQL_AFFECTED_PATHS = Object.freeze(['nextjs/lib/compile-job-ledger-keys.test.ts', 'nextjs/lib/compile-job-ledger-keys.ts', 'nextjs/lib/compile-job-ledger-sql-audit.ts', 'nextjs/lib/compile-job-ledger-sql-psql.ts', 'nextjs/lib/compile-job-ledger-sql-supabase.test.ts', 'nextjs/lib/compile-job-ledger-sql-supabase.ts', 'nextjs/lib/compile-job-ledger-sql-testkit.ts', 'nextjs/lib/compile-job-ledger-sql.differential.test.ts', 'nextjs/lib/compile-job-ledger-sql.migration.test.ts', 'nextjs/lib/compile-job-ledger-sql.r2.test.ts', 'nextjs/lib/compile-job-ledger-sql.realpg.test.ts', 'nextjs/lib/compile-job-ledger-sql.scale.test.ts', 'nextjs/lib/compile-job-ledger-sql.test.ts', 'nextjs/lib/compile-job-ledger-sql.ts', 'nextjs/lib/compile-job-operation-approvals.test.ts', 'nextjs/lib/compile-job-operation-approvals.ts', 'nextjs/scripts/db/job-ledger-local-pg.mjs']);
export const V35_COMPILE_JOB_LEDGER_SQL_AFFECTED_UNIT_FILES = Object.freeze(['lib/compile-job-ledger-keys.test.ts', 'lib/compile-job-ledger-sql-supabase.test.ts', 'lib/compile-job-ledger-sql.differential.test.ts', 'lib/compile-job-ledger-sql.migration.test.ts', 'lib/compile-job-ledger-sql.r2.test.ts', 'lib/compile-job-ledger-sql.realpg.test.ts', 'lib/compile-job-ledger-sql.scale.test.ts', 'lib/compile-job-ledger-sql.test.ts', 'lib/compile-job-operation-approvals.test.ts']);
// V35 W35-08d (INTEGRATION-FND step 04): the workspace policy epoch (reader, test kit) and the production assembly of the compile money ledger.
// The migration is owned by database-contract. Product code, so never nativeReuse. No browser lane.
export const V35_WORKSPACE_POLICY_EPOCH_AFFECTED_PATHS = Object.freeze(['nextjs/lib/compile-job-assembled.e2e.test.ts', 'nextjs/lib/compile-job-ledger-production.test.ts', 'nextjs/lib/compile-job-ledger-production.ts', 'nextjs/lib/workspace-policy-epoch-testkit.ts', 'nextjs/lib/workspace-policy-epoch.realpg.test.ts', 'nextjs/lib/workspace-policy-epoch.sql.test.ts', 'nextjs/lib/workspace-policy-epoch.test.ts', 'nextjs/lib/workspace-policy-epoch.ts']);
export const V35_WORKSPACE_POLICY_EPOCH_AFFECTED_UNIT_FILES = Object.freeze(['lib/compile-job-assembled.e2e.test.ts', 'lib/compile-job-ledger-production.test.ts', 'lib/workspace-policy-epoch.realpg.test.ts', 'lib/workspace-policy-epoch.sql.test.ts', 'lib/workspace-policy-epoch.test.ts']);
// V35 W35-03 (INTEGRATION-FND step 05): the Workflow Control MCP at /api/mcp-workflow (separate from the read-only /api/mcp), flag off: its two routes, the module, store, tools, jobs, OAuth and runtime, with their suites.
// The suites that walk app/ or read the route classification (route classification, CSRF matrix, route surface, agent MCP isolation) ride along, as for the other MCP owners. Product code, so never nativeReuse. No browser lane.
export const V35_WORKFLOW_MCP_AFFECTED_PATHS = Object.freeze(['nextjs/app/api/mcp-workflow/metadata/route.ts', 'nextjs/app/api/mcp-workflow/route.ts', 'nextjs/lib/workflow-mcp-jobs.test.ts', 'nextjs/lib/workflow-mcp-jobs.ts', 'nextjs/lib/workflow-mcp-oauth.test.ts', 'nextjs/lib/workflow-mcp-oauth.ts', 'nextjs/lib/workflow-mcp-route.test.ts', 'nextjs/lib/workflow-mcp-runtime.ts', 'nextjs/lib/workflow-mcp-store.test.ts', 'nextjs/lib/workflow-mcp-store.ts', 'nextjs/lib/workflow-mcp-testkit.ts', 'nextjs/lib/workflow-mcp-tools.test.ts', 'nextjs/lib/workflow-mcp-tools.ts', 'nextjs/lib/workflow-mcp.test.ts', 'nextjs/lib/workflow-mcp.ts']);
export const V35_WORKFLOW_MCP_AFFECTED_UNIT_FILES = Object.freeze(['lib/agent-mcp-isolation.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/workflow-mcp-jobs.test.ts', 'lib/workflow-mcp-oauth.test.ts', 'lib/workflow-mcp-route.test.ts', 'lib/workflow-mcp-store.test.ts', 'lib/workflow-mcp-tools.test.ts', 'lib/workflow-mcp.test.ts']);
// V35 W35-03b (INTEGRATION-FND step 06): the durable Workflow MCP: its own OAuth issuer and routes, the trusted approval pages and route, SQL audit and rate limit, compile and source adapters, and the agent-MCP isolation allow-list that now names them.
// The migration is owned by database-contract. The approval pages have no browser suite in this change (flags off); the route guards that walk app/ ride along. Product code, so never nativeReuse.
// The Workflow MCP ontology draft tools. Product code, so never nativeReuse; the migration is owned by database-contract. No browser lane.
export const V37_WORKFLOW_MCP_ONTOLOGY_AFFECTED_PATHS = Object.freeze(['nextjs/lib/workflow-mcp-ontology-store.ts', 'nextjs/lib/workflow-mcp-ontology-tools.ts', 'nextjs/lib/workflow-mcp-ontology.migration.test.ts', 'nextjs/lib/workflow-mcp-ontology.test.ts', 'nextjs/lib/workflow-mcp-ontology.ts']);
export const V37_WORKFLOW_MCP_ONTOLOGY_AFFECTED_UNIT_FILES = Object.freeze(['lib/workflow-mcp-ontology.migration.test.ts', 'lib/workflow-mcp-ontology.test.ts', 'lib/workflow-mcp.test.ts']);
export const V35_WORKFLOW_MCP_DURABLE_AFFECTED_PATHS = Object.freeze(['nextjs/app/.well-known/oauth-authorization-server/api/mcp-workflow/route.ts', 'nextjs/app/.well-known/oauth-protected-resource/api/mcp-workflow/route.ts', 'nextjs/app/api/approvals/workflow/route.ts', 'nextjs/app/api/mcp-workflow/oauth/authorize/route.ts', 'nextjs/app/api/mcp-workflow/oauth/register/route.ts', 'nextjs/app/api/mcp-workflow/oauth/revoke/route.ts', 'nextjs/app/api/mcp-workflow/oauth/token/route.ts', 'nextjs/app/approvals/connect/layout.tsx', 'nextjs/app/approvals/connect/page.tsx', 'nextjs/app/approvals/layout.tsx', 'nextjs/app/approvals/workflow/layout.tsx', 'nextjs/app/approvals/workflow/page.tsx', 'nextjs/lib/agent-mcp-isolation-allowlist.test.ts', 'nextjs/lib/workflow-mcp-approval-http.ts', 'nextjs/lib/workflow-mcp-approval.test.ts', 'nextjs/lib/workflow-mcp-approval.ts', 'nextjs/lib/workflow-mcp-audit-bound.test.ts', 'nextjs/lib/workflow-mcp-audit-rate.test.ts', 'nextjs/lib/workflow-mcp-audit.ts', 'nextjs/lib/workflow-mcp-compile.ts', 'nextjs/lib/workflow-mcp-durable-testkit.ts', 'nextjs/lib/workflow-mcp-durable.test.ts', 'nextjs/lib/workflow-mcp-durable.ts', 'nextjs/lib/workflow-mcp-issuer.test.ts', 'nextjs/lib/workflow-mcp-issuer.ts', 'nextjs/lib/workflow-mcp-paths.ts', 'nextjs/lib/workflow-mcp-ratelimit.ts', 'nextjs/lib/workflow-mcp-route-durable.test.ts', 'nextjs/lib/workflow-mcp-sources.test.ts', 'nextjs/lib/workflow-mcp-sources.ts']);
export const V35_WORKFLOW_MCP_DURABLE_AFFECTED_UNIT_FILES = Object.freeze(['lib/agent-mcp-isolation-allowlist.test.ts', 'lib/agent-mcp-isolation.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/workflow-mcp-approval.test.ts', 'lib/workflow-mcp-audit-bound.test.ts', 'lib/workflow-mcp-audit-rate.test.ts', 'lib/workflow-mcp-durable.test.ts', 'lib/workflow-mcp-issuer.test.ts', 'lib/workflow-mcp-route-durable.test.ts', 'lib/workflow-mcp-sources.test.ts']);
// V35 W35-08e (INTEGRATION-FND step 07): Workflow MCP approvals bind the WORKSPACE policy epoch, fail-closed creation-time source access; the assembled test kit and the official-SDK client script.
// lib/workflow-mcp-epoch.e2e.test.ts and scripts/e2e/workflow-mcp-sdk-client.py are owned but not selected: that suite skips every case unless an isolated Python venv with the MCP SDK exists, and a fully skipped suite is no passing check. Product code, so never nativeReuse. No browser lane.
export const V35_WORKFLOW_MCP_EPOCH_AFFECTED_PATHS = Object.freeze(['nextjs/lib/compile-job-approval-structural.test.ts', 'nextjs/lib/workflow-mcp-assembled-testkit.ts', 'nextjs/lib/workflow-mcp-epoch-binding.test.ts', 'nextjs/lib/workflow-mcp-epoch.e2e.test.ts', 'nextjs/lib/workflow-mcp-production-wiring.test.ts', 'nextjs/scripts/e2e/workflow-mcp-sdk-client.py']);
export const V35_WORKFLOW_MCP_EPOCH_AFFECTED_UNIT_FILES = Object.freeze(['lib/compile-job-approval-structural.test.ts', 'lib/workflow-mcp-epoch-binding.test.ts', 'lib/workflow-mcp-production-wiring.test.ts']);
// V35 W35-55 (INTEGRATION-FND step 08): Workflow MCP scan_sources / classify_sources behind TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED (flag off): the manifest, classifier, source text reader, root grant and the sources tool module with their suites and test kit.
// lib/workflow-mcp-sources-testkit.ts is owned but selects no suite of its own. The migration is owned by database-contract. Product code, so never nativeReuse. No browser lane.
export const V35_WORKFLOW_MCP_SOURCES_AFFECTED_PATHS = Object.freeze(['nextjs/lib/source-text-read.test.ts', 'nextjs/lib/source-text-read.ts', 'nextjs/lib/workflow-mcp-approval-root.test.ts', 'nextjs/lib/workflow-mcp-classify.ts', 'nextjs/lib/workflow-mcp-manifest.migration.test.ts', 'nextjs/lib/workflow-mcp-manifest.ts', 'nextjs/lib/workflow-mcp-root-grant.test.ts', 'nextjs/lib/workflow-mcp-root-grant.ts', 'nextjs/lib/workflow-mcp-sources-route.test.ts', 'nextjs/lib/workflow-mcp-sources-testkit.ts', 'nextjs/lib/workflow-mcp-sources-tools.test.ts', 'nextjs/lib/workflow-mcp-sources-tools.ts', 'nextjs/lib/workflow-mcp-sources-wiring.test.ts']);
export const V35_WORKFLOW_MCP_SOURCES_AFFECTED_UNIT_FILES = Object.freeze(['lib/agent-mcp-isolation.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/source-text-read.test.ts', 'lib/workflow-mcp-approval-root.test.ts', 'lib/workflow-mcp-manifest.migration.test.ts', 'lib/workflow-mcp-root-grant.test.ts', 'lib/workflow-mcp-sources-route.test.ts', 'lib/workflow-mcp-sources-tools.test.ts', 'lib/workflow-mcp-sources-wiring.test.ts']);
// Train 2026-11-26 (WO-TRAIN-5): the CDR's native office reader (WO-E-TBL-1), its geometry table reader (WO-E-TBL-P2) and the CJK font guard
// (WO-KO-1), with the Core files vendored beside them (vendor/MANIFEST.json pins each to one Core commit; test_native_reader.py checks every
// byte and refuses an unlisted module) and the shared contract the child reads (shared/nativeReadContract.ts, read by test_native_reader.py).
// malware-scan-qualification runs `pytest tests/` and builds the image from the checkout, which COPYs these files; affectedPlan defers it as
// pending debt, exactly as for the service files above. Exact paths: a new vendored file is a new review.
export const CDR_NATIVE_READER_AFFECTED_PATHS = Object.freeze(['quarantine-sidecar/cdr-cloudrun/.dockerignore', 'quarantine-sidecar/cdr-cloudrun/NOTICE', 'quarantine-sidecar/cdr-cloudrun/mypy.ini', 'quarantine-sidecar/cdr-cloudrun/native_read_child.py', 'quarantine-sidecar/cdr-cloudrun/native_reader.py', 'quarantine-sidecar/cdr-cloudrun/table_geometry.py', 'quarantine-sidecar/cdr-cloudrun/tests/native_fixtures.py', 'quarantine-sidecar/cdr-cloudrun/tests/native_guarded_run.py', 'quarantine-sidecar/cdr-cloudrun/tests/native_read_golden.json', 'quarantine-sidecar/cdr-cloudrun/tests/table_synth.py', 'quarantine-sidecar/cdr-cloudrun/tests/test_cjk_fonts.py', 'quarantine-sidecar/cdr-cloudrun/tests/test_native_reader.py', 'quarantine-sidecar/cdr-cloudrun/tests/test_table_geometry.py', 'quarantine-sidecar/cdr-cloudrun/vendor/.gitattributes', 'quarantine-sidecar/cdr-cloudrun/vendor/MANIFEST.json', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/__init__.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/action_key.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/answer_compiler.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/authority.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/base.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/build_receipt.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/capability_token.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/collection_events.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/consumption_receipt.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/dependency.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/entity.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/errors.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/events.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/exports.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/identity.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/inspection.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/knowledge.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/knowledge_model.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/models.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/normalization.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/ontology.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/projection.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/prompts.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/public_proof.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/reading_order.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/recompilation.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/reconciler.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/recovery_policy.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/replay.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/runtime_qualification.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/safe_payload.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/schema.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/semantic_diff.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/temporal.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/tracked_build_context.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/trust.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/world_categories.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_cir/world_state.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/docx_parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/html_parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/models.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/pptx_parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/security.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/subtitle_parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_native_parsers/xlsx_parser.py', 'quarantine-sidecar/cdr-cloudrun/vendor/akc_security/files.py', 'shared/nativeReadContract.ts']);
// nativeReuse marks docs/UI-only owners, the only ones that may reuse the historical native inputs. Product, SQL, fixture,
// harness, staging, CI and dependency owners invalidate them and require a fresh seven-case hosted run.
// ops-backlog-sli-20261110 (GA ops gap 4): the B35 evaluator gains a compile backlog age. Its own suite and both routes that call it.
export const OPS_BACKLOG_SLI_AFFECTED_PATHS = Object.freeze(['lib/operational-sli.test.ts', 'lib/operational-sli.ts']);
export const OPS_BACKLOG_SLI_AFFECTED_UNIT_FILES = Object.freeze(['lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-read-route.test.ts', 'lib/operational-sli.test.ts']);
// legal-semicolons-20261109: the legal, consent, trust and /status copy whose semicolons were removed without a change in meaning.
// WO-RELEASE-CONTRACT-1 r2 (2026-11-27): the two archived DPA drafts, whose pen-test promise was removed with /trust's, join it,
// with the two suites that read them and the /trust row (forbidden-public-claims, trust-page-answers): 7 paths, 12 suites.
export const LEGAL_SEMICOLONS_AFFECTED_PATHS = Object.freeze(['app/refunds/page.tsx', 'components/processing-consent-panel.tsx', 'content/trust/provisions.ts', 'lib/status-probe.test.ts', 'lib/status-probe.ts', 'public/policy/TAVONEL_DPA_v1_2026-09-11.md', 'public/policy/TAVONEL_DPA_v2_2026-09-23.md']);
// processing-ga-20261109 (ADR 0008): the processing authorization that reads TAVONEL_PROCESSING_ROLLOUT. The rollout function and
// its grant caller live in lib/processing-workspace-grant.ts, which keeps its ux-billing-checkout owner.
export const PROCESSING_GA_AFFECTED_PATHS = Object.freeze(['lib/customer-data-admission.ts']);
export const PROCESSING_GA_AFFECTED_UNIT_FILES = Object.freeze(['lib/customer-data-admission.test.ts', 'lib/processing-workspace-grant.test.ts']);
// trial-to-paid-20261109: the promote route that admits the free evaluation's one World, the consent summary's
// stylesheet, and the three copy modules that described the old trial refusal.
export const TRIAL_TO_PAID_AFFECTED_PATHS = Object.freeze(['app/api/collections/[id]/promote/route.ts', 'components/processing-consent-panel.module.css', 'lib/activation-cohorts.ts', 'lib/cookbook-content.ts', 'lib/keyword-map.ts', 'e2e/billing-lifecycle.spec.ts', 'app/api/collections/[id]/search/route.ts']);
export const TRIAL_TO_PAID_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/billing-lifecycle.spec.ts']);
export const TRIAL_TO_PAID_AFFECTED_UNIT_FILES = Object.freeze(['lib/activation-cohorts.test.ts', 'lib/activation-rate-limit.test.ts', 'lib/brand-copy.test.ts', 'lib/client-route-weight.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/cookbook-content.test.ts', 'lib/docs-content.test.ts', 'lib/docs-navigation.test.ts', 'lib/funnel-events.test.ts', 'lib/keyword-map.test.ts', 'lib/marketing-analytics.test.ts', 'lib/model-attempt-receipt.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-response-shape.test.ts', 'lib/processing-consent-panel.test.ts', 'lib/product-claims-sync.test.ts', 'lib/public-copy-purge.test.ts', 'lib/recipe-intent.test.ts', 'lib/remote-mcp.test.ts', 'lib/resources-hub.test.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/retrieval-search-authorization.test.ts', 'lib/seo-surface.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/trial-ai-access.test.ts', 'lib/world-activation-plan-gate.test.ts', 'lib/world-promotion-current-source.test.ts']);
export const LEGAL_SEMICOLONS_AFFECTED_UNIT_FILES = Object.freeze(['lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/forbidden-public-claims.test.ts', 'lib/guide-content.test.ts', 'lib/legal-terms-consistency.test.ts', 'lib/processing-consent-panel.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-hardening.test.ts', 'lib/seo-surface.test.ts', 'lib/status-probe.test.ts', 'lib/trust-page-answers.test.ts', 'lib/trust-provisions.test.ts']);
// trust-copy-20261110: the two direct suites whose sample-disclaimer assertions moved to the positive label; each selects itself.
export const TRUST_COPY_AFFECTED_PATHS = Object.freeze(['lib/explore-frame.test.ts', 'lib/public-package-proof.test.ts']);
export const TRUST_COPY_AFFECTED_UNIT_FILES = Object.freeze(['lib/public-package-proof.test.ts']);
// The shared training claim is rendered on the landing, security, company, and contact surfaces.
export const SECURITY_CLAIMS_UNIT_FILES = Object.freeze(['lib/landing-v2-copy.test.ts', 'lib/landing-v2-page.test.ts', 'lib/landing-v2-trust.test.ts', 'lib/prohibited-phrases.test.ts', 'lib/trust-page-answers.test.ts', 'lib/v34/routes-company.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-security.test.ts']);
// sli-alert-noise-20261109: the probe-history reader signs at the real clock; the two SLI routes stop passing an evaluation instant to it.
export const SLI_ALERT_NOISE_AFFECTED_PATHS = Object.freeze(['app/api/internal/sli/route.ts', 'lib/synthetic-probe-store.test.ts', 'lib/synthetic-probe-store.ts']);
// pricing-one-step-buy-20261110: the refund request route and its rule, the billing card's refund section, the
// one-subscription checkout policy, the Paddle overlay type, and two suites re-pinned for Team self-serve.
export const ONE_STEP_BUY_AFFECTED_PATHS = Object.freeze(['app/api/billing/refund-request/route.ts', 'app/api/contact/route.ts', 'components/billing-refund.tsx', 'components/contact-form.tsx', 'components/pipeline-board.tsx', 'lib/billing-refund-request.test.ts', 'lib/billing-store.ts', 'lib/category-guide.test.ts', 'lib/checkout-policy.test.ts', 'lib/checkout-policy.ts', 'lib/contact-route.test.ts', 'lib/paddle-browser.ts', 'lib/plan-feature-matrix.test.ts', 'lib/refund-eligibility.test.ts', 'lib/refund-eligibility.ts', 'lib/workspace-tenancy.test.ts']);
export const ONE_STEP_BUY_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/billing-reconciliation.test.ts', 'lib/billing-refund-request.test.ts', 'lib/category-guide.test.ts', 'lib/checkout-customer-data-gate.test.ts', 'lib/checkout-policy.test.ts', 'lib/contact-route.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/output-escaping.test.ts', 'lib/plan-feature-matrix.test.ts', 'lib/production-route-surface.test.ts', 'lib/refund-eligibility.test.ts', 'lib/route-classification.test.ts', 'lib/use-checkout.test.ts', 'lib/workspace-tenancy.test.ts']);
export const SLI_ALERT_NOISE_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-read-route.test.ts', 'lib/operational-sli.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/synthetic-probe-store.test.ts', 'lib/synthetic-probe.test.ts']);
// hero-compile-tabs-20261110: the tabbed hero film (Extract/Link/Update/Use) in the light tone: the tab component and its stylesheet, the four
// opening-film stages it plays, the tone module, the twenty tab cuts and posters, and the two scripts that made them. Exact
// paths, no glob; a new cut or poster name is a new review. Product UI, so never nativeReuse.
export const HERO_COMPILE_TABS_AFFECTED_PATHS = Object.freeze(['components/landing-v2/hero-compile-tabs.module.css', 'components/landing-v2/hero-compile-tabs.tsx', 'components/opening-film-2.tsx', 'components/opening-film-3.tsx', 'components/opening-film-4.tsx', 'components/opening-film.tsx', 'lib/film-tone.ts', 'public/film/hero-tab-1-2x.avif', 'public/film/hero-tab-1-2x.webp', 'public/film/hero-tab-1.avif', 'public/film/hero-tab-1.mp4', 'public/film/hero-tab-1.webp', 'public/film/hero-tab-2-2x.avif', 'public/film/hero-tab-2-2x.webp', 'public/film/hero-tab-2.avif', 'public/film/hero-tab-2.mp4', 'public/film/hero-tab-2.webp', 'public/film/hero-tab-3-2x.avif', 'public/film/hero-tab-3-2x.webp', 'public/film/hero-tab-3.avif', 'public/film/hero-tab-3.mp4', 'public/film/hero-tab-3.webp', 'public/film/hero-tab-4-2x.avif', 'public/film/hero-tab-4-2x.webp', 'public/film/hero-tab-4.avif', 'public/film/hero-tab-4.mp4', 'public/film/hero-tab-4.webp', 'scripts/film/capture-film-2-tone.mjs', 'scripts/film/hero-tabs.mjs']);
export const HERO_COMPILE_TABS_AFFECTED_UNIT_FILES = Object.freeze(['components/compile-stage-player.mobile-view.test.tsx', 'lib/brand-copy.test.ts', 'lib/landing-v2-page.test.ts', 'lib/one-path-contract.test.ts', 'lib/opening-film.test.ts']);
// e2e/hero-four-stage-restoration.spec.ts left the list when the retire commit 2be02934 deleted it (WO-CI-7 round 4).
export const HERO_COMPILE_TABS_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/hero-home-responsive.spec.ts', 'e2e/landing-hero-film-loading.spec.ts', 'e2e/landing-v2.spec.ts']);
// connectors-developer-20261110: storage connections move from Team to both paid plans; the panel shows plan availability before the click.
export const CONNECTORS_DEVELOPER_AFFECTED_PATHS = Object.freeze(['app/api/connections/route.ts', 'app/api/v1/oauth-connectors/authorize/route.ts', 'components/connections-panel.tsx', 'e2e/connection-sync-status.spec.ts']);
export const CONNECTORS_DEVELOPER_AFFECTED_UNIT_FILES = Object.freeze(['lib/billing-product-access.test.ts', 'lib/connection-sync-lag.test.ts', 'lib/connector-contract.test.ts', 'lib/connector-oauth-route.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/plan-entitlement.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts']);
export const CONNECTORS_DEVELOPER_AFFECTED_BROWSER_FILES = Object.freeze(['e2e/connection-sync-status.spec.ts']);
// world-read-cap-20261110: the read side of a World at the package size a 96 MiB Core stores (named size refusal on every
// read route, sequential candidate loading, the offline export verifier's bounds) and the end-to-end suite that walks it.
export const WORLD_READ_CAP_AFFECTED_PATHS = Object.freeze(['app/api/collections/[id]/route.ts', 'app/api/v1/world/[id]/[lens]/route.ts', 'app/api/v1/world/[id]/route.ts', 'lib/active-world-source-access.ts', 'lib/collection-storage.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-read-model.ts', 'lib/world-rollback-source-access.ts', 'public/developer/tavonel-verify-export.mjs', 'scripts/verify-signed-export.mjs']);
export const WORLD_READ_CAP_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/ask-route-limits.test.ts', 'lib/collection-download.test.ts', 'lib/collection-storage.test.ts', 'lib/compiler-contract.test.ts', 'lib/developer-distribution.test.ts', 'lib/export-route-authorization.test.ts', 'lib/grounded-ask.test.ts', 'lib/openapi-completeness.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-read-model.test.ts', 'lib/world-rollback-source-access.test.ts']);
// source-origin-unproven-20261111: a document with no binding and no confirmed admission is a 409 naming it, not a 503
// outage, on compile start and on every derived-data read (customer-source-scope, derived-data-admission and their callers).
// compile-jobs/route.ts, derived-data-admission(.test), retrieval-pipeline.ts and scoped-admission-boundaries.test.ts already
// have owners (ux-billing-checkout, derived-data-gate, ask-verbatim-windows, member-source-scope), so they are not restated here.
export const SOURCE_ORIGIN_UNPROVEN_AFFECTED_PATHS = Object.freeze(['lib/consumer-context-api.ts', 'lib/customer-source-scope.test.ts', 'lib/customer-source-scope.ts']);
export const SOURCE_ORIGIN_UNPROVEN_AFFECTED_UNIT_FILES = Object.freeze(['lib/api-error-codes.test.ts', 'lib/collection-compile-run.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/corpus-batching.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/customer-source-scope.test.ts', 'lib/derived-data-admission.test.ts', 'lib/durable-compile-orchestration.test.ts', 'lib/production-route-surface.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/route-classification.test.ts', 'lib/scoped-admission-boundaries.test.ts']);
// revoke-not-plan-gated-20261110: the three revocation routes ask for membership and scope, never the plan ("Never let an ACL revoke wait").
export const REVOKE_NOT_PLAN_GATED_AFFECTED_PATHS = Object.freeze(['app/api/connections/[id]/route.ts', 'app/api/v1/oauth-connectors/connections/[id]/route.ts', 'lib/connection-revoke-not-plan-gated.test.ts']);
export const REVOKE_NOT_PLAN_GATED_AFFECTED_UNIT_FILES = Object.freeze(['lib/connection-revoke-not-plan-gated.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/developer-auth.test.ts', 'lib/google-drive-viewer-link-off.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts']);
// V34 program owners (WO-CI-7, lead decisions D-1 and D-4). Every path the program branch changed since the verified baseline,
// by what owns it. Exact paths, no glob: a new V34 file is a new review, and the map fails closed on it until it is owned.
// Each owner selects the real suites the Repair job executes: Vitest files and Playwright specs with a reviewed project row
// in run-repair-check.mjs, or node:test files its Node runner registers. Every owner is built with requireExecutedCheck, so an owner
// whose executed lists are empty fails the map closed for each of its paths; a suite another workflow runs never counts toward that.
// externalChecks name the suites another workflow runs, as a structured claim (workflow, job, exact step command, project).
// buildAffectedMap reads those files at head and refuses a claim whose job/step does not run the file, and two owners naming
// different runners for one file fail the map. Product code, so never nativeReuse.
// The Launch QA Product QA step at this head: no file filter, no grep, so each project runs every spec playwright.config.ts admits to it.
// WO-CI-PAR: the step is one leg of six, `--shard=${{matrix.shard}}/6`, in the job product-qa-shard; claimFailures reads the matrix and the shard token together.
const LAUNCH_QA_PRODUCT_STEP = 'pnpm exec playwright test --project=1440 --project=390 --project=360 --project=reduced-motion --project=audit --project=audit-768 --project=audit-1280 --shard=${{matrix.shard}}/6';
// Round 5: a claim names the whole environment its step runs with, the workflow's, the job's and the step's env merged. Product QA sets
// three keys at job level (the server timeout and the live-commerce posture) and none on the step.
const LAUNCH_QA_PRODUCT_ENV = Object.freeze({ PLAYWRIGHT_WEB_SERVER_TIMEOUT: '480000', PWTEST_SHARD_WEIGHTS: '590:471:1119:1273:991:111', COMMERCIAL_MODE: 'live', TAVONEL_BILLING_LAUNCH_APPROVED: 'true' });
const productQaClaim = project => Object.freeze({ kind: 'playwright', workflow: '.github/workflows/launch-qa.yml', job: 'product-qa-shard', run: LAUNCH_QA_PRODUCT_STEP, env: LAUNCH_QA_PRODUCT_ENV, project });
// ci.yml's nextjs job: `pnpm test` is `vitest run && pnpm test:scripts`, so it runs every file the shared Vitest include admits.
const CI_NEXTJS_VITEST_CLAIM = Object.freeze({ kind: 'vitest', workflow: '.github/workflows/ci.yml', job: 'nextjs', run: 'pnpm test' });
// Product QA runs e2e/change-proposals.spec.ts on every width project and reduced-motion; WO-AN-6 asked for 390, 360, 1440 and
// reduced-motion, so the claim names those four and each is read at head (the spec has no project skip).
const CHANGE_PROPOSALS_CLAIM = Object.freeze({ kind: 'playwright', workflow: '.github/workflows/launch-qa.yml', job: 'product-qa-shard', run: LAUNCH_QA_PRODUCT_STEP, env: LAUNCH_QA_PRODUCT_ENV, projects: Object.freeze(['1440', '390', '360', 'reduced-motion']) });
// Launch QA's v34-matrix job (WO-CI-9): the whole matrix over the live registry rows and the harness self-test, in one step whose
// environment is part of the claim (the QA server, live rows, the three widths). The Repair browser stage runs only the matrix's
// SEO and held passes and the self-test without its WebKit case, so this claim names what only that job runs.
const LAUNCH_QA_V34_STEP = 'pnpm exec playwright test --project=v34-selftest --project=v34-chromium --retries=0 --shard=${{matrix.shard}}/3';
// The job's env (the webServer environment for the build and both servers), then the step's own.
const LAUNCH_QA_V34_ENV = Object.freeze({ NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'foundation-browser-e2e-anon-key', PLAYWRIGHT_LOCAL_HTTP: '1', PWTEST_SHARD_WEIGHTS: '124:124:216',
  PLAYWRIGHT_EXTERNAL_SERVER: '1', PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:3117', V34_RELEASE: 'live', V34_WIDTHS: '390,412,1440', V34_QA_OUT: 'v34-qa-out/qa' });
const v34MatrixJobClaim = project => Object.freeze({ kind: 'playwright', workflow: '.github/workflows/launch-qa.yml', job: 'v34-matrix-shard', run: LAUNCH_QA_V34_STEP, env: LAUNCH_QA_V34_ENV, project });
// Program paths no owner takes, so each fails the map as unmapped with its reason: a red gate with a true reason, not a green one that
// runs nothing (lead decision K3). Empty at this head: the V34 QA harness and the local database harness are run by the Repair job
// (WO-CI-7 round 3, L5/L6), so they have owners below.
export const V34_PROGRAM_UNEXECUTED_PATHS = Object.freeze({});
export const V34_PROGRAM_AFFECTED_OWNERS = Object.freeze({
  // v34-shell: header, drawer, More menu, footer, page frame, JSON-LD, tokens and the shared UI parts: the nav, token and containment suites, every
  // suite that renders them, and the two audits that walk every V34 live route at ten widths, plus contrast over the core routes.
  // Known gap: components/v34/ui/plan-card.tsx and its stylesheet have no importer at this head, so no suite here renders them.
  'v34-shell': Object.freeze({
    paths: Object.freeze(['components/v34/shell/mobile-drawer.module.css', 'components/v34/shell/mobile-drawer.tsx', 'components/v34/shell/more-menu.module.css', 'components/v34/shell/more-menu.tsx', 'components/v34/shell/route-json-ld.tsx', 'components/v34/shell/shell-escape.ts', 'components/v34/shell/site-footer.module.css', 'components/v34/shell/site-footer.tsx', 'components/v34/shell/site-header.module.css', 'components/v34/shell/site-header.tsx', 'components/v34/shell/v34-page.module.css', 'components/v34/shell/v34-page.tsx', 'components/v34/tokens.module.css', 'components/v34/ui/article-layout.module.css', 'components/v34/ui/article-layout.tsx', 'components/v34/ui/article-toc.module.css', 'components/v34/ui/article-toc.tsx', 'components/v34/ui/at-a-glance.module.css', 'components/v34/ui/at-a-glance.tsx', 'components/v34/ui/bridge.module.css', 'components/v34/ui/bridge.tsx', 'components/v34/ui/button-link.module.css', 'components/v34/ui/button-link.tsx', 'components/v34/ui/corpus-stats.module.css', 'components/v34/ui/corpus-stats.tsx', 'components/v34/ui/create-world.ts', 'components/v34/ui/evidence-zoom.module.css', 'components/v34/ui/evidence-zoom.tsx', 'components/v34/ui/figure.module.css', 'components/v34/ui/figure.tsx', 'components/v34/ui/final-cta.module.css', 'components/v34/ui/final-cta.tsx', 'components/v34/ui/hero.module.css', 'components/v34/ui/hero.tsx', 'components/v34/ui/limit-matrix.module.css', 'components/v34/ui/limit-matrix.tsx', 'components/v34/ui/plan-card.module.css', 'components/v34/ui/plan-card.tsx', 'components/v34/ui/proof-surface.module.css', 'components/v34/ui/proof-surface.tsx', 'components/v34/ui/record-card.module.css', 'components/v34/ui/record-card.tsx', 'components/v34/ui/scroll-table.module.css', 'components/v34/ui/scroll-table.tsx', 'components/v34/ui/section.module.css', 'components/v34/ui/section.tsx', 'components/v34/ui/surface.ts', 'components/v34/ui/tag.module.css', 'components/v34/ui/tag.tsx', 'components/v34/ui/text.module.css', 'components/v34/ui/text.tsx', 'components/v34/ui/tool-list.module.css', 'components/v34/ui/tool-list.tsx', 'lib/v34/css-containment.test.ts', 'lib/v34/design-decisions.test.ts', 'lib/v34/design-decisions.ts', 'lib/v34/integration.test.ts', 'lib/v34/nav.test.ts', 'lib/v34/nav.ts', 'lib/v34/proof-surface.test.ts', 'lib/v34/teardown-visuals.test.ts', 'lib/v34/tokens.test.ts']),
    unitFiles: Object.freeze(['lib/cta-truth.test.ts', 'lib/output-escaping.test.ts', 'lib/site-nav-model.test.ts', 'lib/structured-data.test.ts', 'lib/v34/css-containment.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/integration.test.ts', 'lib/v34/nav.test.ts', 'lib/v34/route-bodies.test.ts', 'lib/v34/routes-catalog.test.ts', 'lib/v34/routes-community.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-federation.test.ts', 'lib/v34/routes-governance.test.ts', 'lib/v34/routes-journal-markets.test.ts', 'lib/v34/routes-journal-property.test.ts', 'lib/v34/routes-journal-research.test.ts', 'lib/v34/routes-journal-revision.test.ts', 'lib/v34/routes-journal.test.ts', 'lib/v34/routes-marketplace.test.ts', 'lib/v34/routes-outcomes.test.ts', 'lib/v34/routes-studio.test.ts', 'lib/v34/teardown-visuals.test.ts', 'lib/v34/tokens.test.ts']),
    browserFiles: Object.freeze(['e2e/contrast-zoom-audit.spec.ts', 'e2e/overflow-audit.spec.ts', 'e2e/overlap-audit.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-route-registry: the route registry, its metadata and release gate: every suite that imports them, and the two audits that walk V34_LIVE_PATHS.
  'v34-route-registry': Object.freeze({
    paths: Object.freeze(['lib/v34/release.test.ts', 'lib/v34/release.ts', 'lib/v34/route-metadata.test.ts', 'lib/v34/route-metadata.ts', 'lib/v34/routes.test.ts', 'lib/v34/routes.ts']),
    unitFiles: Object.freeze(['lib/brand-copy.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/page-metadata.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-hardening.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/site-nav-model.test.ts', 'lib/solutions-hub.test.ts', 'lib/structured-data.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/integration.test.ts', 'lib/v34/nav.test.ts', 'lib/v34/release.test.ts', 'lib/v34/route-bodies.test.ts', 'lib/v34/route-metadata.test.ts', 'lib/v34/routes-autopilot.test.ts', 'lib/v34/routes-capabilities.test.ts', 'lib/v34/routes-catalog.test.ts', 'lib/v34/routes-changes.test.ts', 'lib/v34/routes-community.test.ts', 'lib/v34/routes-company.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/v34/routes-connect.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-creators.test.ts', 'lib/v34/routes-developers.test.ts', 'lib/v34/routes-engineering.test.ts', 'lib/v34/routes-enterprise.test.ts', 'lib/v34/routes-evidence.test.ts', 'lib/v34/routes-federation.test.ts', 'lib/v34/routes-film.test.ts', 'lib/v34/routes-governance.test.ts', 'lib/v34/routes-journal-markets.test.ts', 'lib/v34/routes-journal-property.test.ts', 'lib/v34/routes-journal-research.test.ts', 'lib/v34/routes-journal-revision.test.ts', 'lib/v34/routes-journal.test.ts', 'lib/v34/routes-marketplace.test.ts', 'lib/v34/routes-markets.test.ts', 'lib/v34/routes-methods.test.ts', 'lib/v34/routes-outcomes.test.ts', 'lib/v34/routes-personal.test.ts', 'lib/v34/routes-platform.test.ts', 'lib/v34/routes-realestate.test.ts', 'lib/v34/routes-research-program.test.ts', 'lib/v34/routes-research.test.ts', 'lib/v34/routes-security.test.ts', 'lib/v34/routes-skills.test.ts', 'lib/v34/routes-solutions.test.ts', 'lib/v34/routes-steward.test.ts', 'lib/v34/routes-studio.test.ts', 'lib/v34/routes-teams.test.ts', 'lib/v34/routes-trading.test.ts', 'lib/v34/routes-world.test.ts', 'lib/v34/routes.test.ts']),
    browserFiles: Object.freeze(['e2e/overflow-audit.spec.ts', 'e2e/overlap-audit.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-world: the World instrument, the walkthrough, the public reference corpus and its SVG projection route: their suites and their importers.
  'v34-world': Object.freeze({
    paths: Object.freeze(['app/v34/world-layers.svg/route.ts', 'components/v34/walkthrough/identifiers.ts', 'components/v34/walkthrough/walkthrough.module.css', 'components/v34/walkthrough/walkthrough.tsx', 'components/v34/world/canvas2d-renderer.ts', 'components/v34/world/renderer-types.ts', 'components/v34/world/webgl-renderer.ts', 'components/v34/world/world-instrument.tsx', 'components/v34/world/world-island.tsx', 'components/v34/world/world.module.css', 'lib/v34/home-world-edges.test.ts', 'lib/v34/perf-baseline-2026-12-11.json', 'lib/v34/public-corpus.test.ts', 'lib/v34/public-corpus.ts', 'lib/v34/walkthrough.test.ts', 'lib/v34/walkthrough.ts', 'lib/v34/world-budget.test.ts', 'lib/v34/world-budget.ts', 'lib/v34/world-explore-bridge.test.ts', 'lib/v34/world-explore-bridge.ts', 'lib/v34/world-freeze.test.ts', 'lib/v34/world-freeze.ts', 'lib/v34/world-geometry.test.ts', 'lib/v34/world-geometry.ts', 'public/explore-sample/pages/apple-2026-proxy-def14a-reference-p045-r62-466-949-621.webp', 'public/explore-sample/pages/apple-2026-proxy-def14a-reference-p045.webp', 'public/explore-sample/pages/pages.manifest.json', 'public/v34/corpus-d630a531e460.json', 'scripts/build-world-poster.mjs', 'scripts/render-source-pages.mjs']),
    unitFiles: Object.freeze(['lib/brand-copy.test.ts', 'lib/client-route-weight.test.ts', 'lib/product-claims-sync.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/home-world-edges.test.ts', 'lib/v34/integration.test.ts', 'lib/v34/public-corpus.test.ts', 'lib/v34/routes-autopilot.test.ts', 'lib/v34/routes-changes.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/v34/routes-creators.test.ts', 'lib/v34/routes-engineering.test.ts', 'lib/v34/routes-evidence.test.ts', 'lib/v34/routes-realestate.test.ts', 'lib/v34/routes-research.test.ts', 'lib/v34/routes-skills.test.ts', 'lib/v34/routes-steward.test.ts', 'lib/v34/routes-studio.test.ts', 'lib/v34/routes-trading.test.ts', 'lib/v34/routes-world.test.ts', 'lib/v34/walkthrough.test.ts', 'lib/v34/world-explore-bridge.test.ts', 'lib/v34/world-geometry.test.ts']),
    browserFiles: Object.freeze(['e2e/overflow-audit.spec.ts', 'e2e/overlap-audit.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-route-bodies: every V34 route body and its app/ page, image card or retired stylesheet: the per-route suites, the body render suite and
  // the site-wide SEO and metadata walks, plus the three audits over the rendered pages.
  'v34-route-bodies': Object.freeze({
    paths: Object.freeze(['app/autopilot/page.tsx', 'app/billing/opengraph-image.tsx', 'app/billing/page.tsx', 'app/capabilities/opengraph-image.tsx', 'app/capabilities/page.tsx', 'app/catalog/page.tsx', 'app/changes/opengraph-image.tsx', 'app/changes/page.tsx', 'app/community/page.tsx', 'app/company/opengraph-image.tsx', 'app/company/page.tsx', 'app/compiler/opengraph-image.tsx', 'app/compiler/page.tsx', 'app/connect/opengraph-image.tsx', 'app/connect/page.tsx', 'app/contact/contact-faq.module.css', 'app/contact/opengraph-image.tsx', 'app/creators/page.tsx', 'app/developers/opengraph-image.tsx', 'app/engineering/opengraph-image.tsx', 'app/engineering/page.tsx', 'app/evidence/evidence.module.css', 'app/federation/page.tsx', 'app/film/layout.tsx', 'app/film/page.tsx', 'app/governance/page.tsx', 'app/journal/compiler/opengraph-image.tsx', 'app/journal/compiler/page.tsx', 'app/journal/financebench-self-vs-strict-judge/opengraph-image.tsx', 'app/journal/financebench-self-vs-strict-judge/page.tsx', 'app/journal/longmemeval-13-misses/opengraph-image.tsx', 'app/journal/longmemeval-13-misses/page.tsx', 'app/journal/markets/page.tsx', 'app/journal/mcp/opengraph-image.tsx', 'app/journal/mcp/page.tsx', 'app/journal/nasa-sp5079-resistor-r30/opengraph-image.tsx', 'app/journal/nasa-sp5079-resistor-r30/page.tsx', 'app/journal/ocr-skip-router/opengraph-image.tsx', 'app/journal/ocr-skip-router/page.tsx', 'app/journal/opengraph-image.tsx', 'app/journal/page.tsx', 'app/journal/property/page.tsx', 'app/journal/research/opengraph-image.tsx', 'app/journal/research/page.tsx', 'app/journal/revision/opengraph-image.tsx', 'app/journal/revision/page.tsx', 'app/marketplace/page.tsx', 'app/markets/opengraph-image.tsx', 'app/markets/page.tsx', 'app/methods/opengraph-image.tsx', 'app/methods/page.tsx', 'app/outcomes/page.tsx', 'app/personal/opengraph-image.tsx', 'app/personal/page.tsx', 'app/platform/opengraph-image.tsx', 'app/platform/page.tsx', 'app/realestate/page.tsx', 'app/research/opengraph-image.tsx', 'app/research/program/opengraph-image.tsx', 'app/research/program/page.tsx', 'app/skills/page.tsx', 'app/solutions/opengraph-image.tsx', 'app/steward/page.tsx', 'app/studio/opengraph-image.tsx', 'app/studio/page.tsx', 'app/teams/page.tsx', 'app/trading/page.tsx', 'app/world/opengraph-image.tsx', 'app/world/page.tsx', 'components/v34/bands/compile-band.module.css', 'components/v34/bands/compile-band.tsx', 'components/v34/bands/evidence-band.module.css', 'components/v34/bands/evidence-band.tsx', 'components/v34/bands/world-thumb.module.css', 'components/v34/bands/world-thumb.tsx', 'components/v34/route-stub.tsx', 'components/v34/routes/autopilot/autopilot-content.ts', 'components/v34/routes/autopilot/autopilot.module.css', 'components/v34/routes/autopilot/autopilot.tsx', 'components/v34/routes/capabilities/capabilities-content.ts', 'components/v34/routes/capabilities/capabilities-status.ts', 'components/v34/routes/capabilities/capabilities.module.css', 'components/v34/routes/capabilities/capabilities.tsx', 'components/v34/routes/catalog/catalog.module.css', 'components/v34/routes/catalog/catalog.tsx', 'components/v34/routes/changes/changes-art.tsx', 'components/v34/routes/changes/changes-content.ts', 'components/v34/routes/changes/changes.module.css', 'components/v34/routes/changes/changes.tsx', 'components/v34/routes/community/community.module.css', 'components/v34/routes/community/community.tsx', 'components/v34/routes/company/company-art.tsx', 'components/v34/routes/company/company-content.ts', 'components/v34/routes/company/company.module.css', 'components/v34/routes/company/company.tsx', 'components/v34/routes/compiler/compiler-art.tsx', 'components/v34/routes/compiler/compiler-content.ts', 'components/v34/routes/compiler/compiler.module.css', 'components/v34/routes/compiler/compiler.tsx', 'components/v34/routes/connect/connect-content.ts', 'components/v34/routes/connect/connect-sources.ts', 'components/v34/routes/connect/connect.module.css', 'components/v34/routes/connect/connect.tsx', 'components/v34/routes/contact/contact-art.tsx', 'components/v34/routes/contact/contact-content.ts', 'components/v34/routes/contact/contact.module.css', 'components/v34/routes/contact/contact.tsx', 'components/v34/routes/creators/creators-content.ts', 'components/v34/routes/creators/creators.module.css', 'components/v34/routes/creators/creators.tsx', 'components/v34/routes/developers/code-block.module.css', 'components/v34/routes/developers/code-block.tsx', 'components/v34/routes/developers/developers-content.ts', 'components/v34/routes/developers/developers.module.css', 'components/v34/routes/developers/developers.tsx', 'components/v34/routes/engineering/engineering-art.tsx', 'components/v34/routes/engineering/engineering-content.ts', 'components/v34/routes/engineering/engineering.module.css', 'components/v34/routes/engineering/engineering.tsx', 'components/v34/routes/enterprise/enterprise-art.tsx', 'components/v34/routes/enterprise/enterprise-content.ts', 'components/v34/routes/enterprise/enterprise.module.css', 'components/v34/routes/enterprise/enterprise.tsx', 'components/v34/routes/enterprise/sample-frame.module.css', 'components/v34/routes/enterprise/sample-frame.tsx', 'components/v34/routes/evidence/evidence-art.tsx', 'components/v34/routes/evidence/evidence-content.ts', 'components/v34/routes/evidence/evidence-regions.tsx', 'components/v34/routes/evidence/evidence.module.css', 'components/v34/routes/evidence/evidence.tsx', 'components/v34/routes/federation/federation.module.css', 'components/v34/routes/federation/federation.tsx', 'components/v34/routes/film/film-art.tsx', 'components/v34/routes/film/film-content.ts', 'components/v34/routes/film/film.module.css', 'components/v34/routes/film/film.tsx', 'components/v34/routes/governance/governance.module.css', 'components/v34/routes/governance/governance.tsx', 'components/v34/routes/home/home-analytics.tsx', 'components/v34/routes/home/home-content.ts', 'components/v34/routes/home/home.module.css', 'components/v34/routes/home/home.tsx', 'components/v34/routes/journal-compiler/compiler-article.tsx', 'components/v34/routes/journal-compiler/compiler-sources.ts', 'components/v34/routes/journal-compiler/proof-line.module.css', 'components/v34/routes/journal-compiler/proof-line.tsx', 'components/v34/routes/journal-financebench/financebench-article.tsx', 'components/v34/routes/journal-lme-misses/lme-misses-article.tsx', 'components/v34/routes/journal-markets/figures.tsx', 'components/v34/routes/journal-markets/markets-article.tsx', 'components/v34/routes/journal-markets/markets-sources.ts', 'components/v34/routes/journal-mcp/config-block.module.css', 'components/v34/routes/journal-mcp/config-block.tsx', 'components/v34/routes/journal-mcp/mcp-article.tsx', 'components/v34/routes/journal-mcp/mcp-sources.ts', 'components/v34/routes/journal-ocr-skip/ocr-skip-article.tsx', 'components/v34/routes/journal-property/figures.tsx', 'components/v34/routes/journal-property/property-article.tsx', 'components/v34/routes/journal-property/property-sources.ts', 'components/v34/routes/journal-research/figures.tsx', 'components/v34/routes/journal-research/research-article.tsx', 'components/v34/routes/journal-research/research-sources.ts', 'components/v34/routes/journal-resistor/evidence-pair.module.css', 'components/v34/routes/journal-resistor/evidence-pair.tsx', 'components/v34/routes/journal-resistor/nasa-r30-sources.ts', 'components/v34/routes/journal-resistor/resistor-article.tsx', 'components/v34/routes/journal-revision/figures.tsx', 'components/v34/routes/journal-revision/revision-article.tsx', 'components/v34/routes/journal-revision/revision-sources.ts', 'components/v34/routes/journal/article-dates.ts', 'components/v34/routes/journal/covers.module.css', 'components/v34/routes/journal/covers.tsx', 'components/v34/routes/journal/evidence-article.tsx', 'components/v34/routes/journal/journal-content.ts', 'components/v34/routes/journal/journal.module.css', 'components/v34/routes/journal/journal.tsx', 'components/v34/routes/journal/read-next.module.css', 'components/v34/routes/journal/read-next.tsx', 'components/v34/routes/marketplace/marketplace.module.css', 'components/v34/routes/marketplace/marketplace.tsx', 'components/v34/routes/markets/markets-art.tsx', 'components/v34/routes/markets/markets-content.ts', 'components/v34/routes/markets/markets.module.css', 'components/v34/routes/markets/markets.tsx', 'components/v34/routes/methods/methods-art.tsx', 'components/v34/routes/methods/methods-content.ts', 'components/v34/routes/methods/methods.module.css', 'components/v34/routes/methods/methods.tsx', 'components/v34/routes/outcomes/outcomes.module.css', 'components/v34/routes/outcomes/outcomes.tsx', 'components/v34/routes/personal/personal-art.tsx', 'components/v34/routes/personal/personal-content.ts', 'components/v34/routes/personal/personal.module.css', 'components/v34/routes/personal/personal.tsx', 'components/v34/routes/platform/platform-art.tsx', 'components/v34/routes/platform/platform-content.ts', 'components/v34/routes/platform/platform.module.css', 'components/v34/routes/platform/platform.tsx', 'components/v34/routes/realestate/realestate-content.ts', 'components/v34/routes/realestate/realestate.module.css', 'components/v34/routes/realestate/realestate.tsx', 'components/v34/routes/research-program/program-content.ts', 'components/v34/routes/research-program/program.module.css', 'components/v34/routes/research-program/program.tsx', 'components/v34/routes/research/research-art.tsx', 'components/v34/routes/research/research-content.ts', 'components/v34/routes/research/research-data.ts', 'components/v34/routes/research/research.module.css', 'components/v34/routes/research/research.tsx', 'components/v34/routes/security/provisions.module.css', 'components/v34/routes/security/provisions.tsx', 'components/v34/routes/security/security-art.tsx', 'components/v34/routes/security/security-content.ts', 'components/v34/routes/security/security.module.css', 'components/v34/routes/security/security.tsx', 'components/v34/routes/skills/skills-content.ts', 'components/v34/routes/skills/skills.module.css', 'components/v34/routes/skills/skills.tsx', 'components/v34/routes/solutions/solutions-art.tsx', 'components/v34/routes/solutions/solutions-content.ts', 'components/v34/routes/solutions/solutions.module.css', 'components/v34/routes/solutions/solutions.tsx', 'components/v34/routes/steward/steward-content.ts', 'components/v34/routes/steward/steward.module.css', 'components/v34/routes/steward/steward.tsx', 'components/v34/routes/studio/studio-content.ts', 'components/v34/routes/studio/studio.module.css', 'components/v34/routes/studio/studio.tsx', 'components/v34/routes/teams/teams-art.tsx', 'components/v34/routes/teams/teams-content.ts', 'components/v34/routes/teams/teams.module.css', 'components/v34/routes/teams/teams.tsx', 'components/v34/routes/trading/trading-content.ts', 'components/v34/routes/trading/trading.module.css', 'components/v34/routes/trading/trading.tsx', 'components/v34/routes/world/world-content.ts', 'components/v34/routes/world/world.module.css', 'components/v34/routes/world/world.tsx', 'lib/entity-disambiguation.ts', 'lib/v34/compile-band.test.ts', 'lib/v34/contact-inline-underline.test.ts', 'lib/v34/evidence-band.test.ts', 'lib/v34/evidence-status.test.ts', 'lib/v34/evidence-status.ts', 'lib/v34/home-page.test.ts', 'lib/v34/persona-samples.test.ts', 'lib/v34/persona-samples.ts', 'lib/v34/proof-surface-crawl.test.ts', 'lib/v34/route-bodies.test.ts', 'lib/v34/route-provenance.test.ts', 'lib/v34/route-provenance.ts', 'lib/v34/route-test-support.ts', 'lib/v34/routes-autopilot.test.ts', 'lib/v34/routes-capabilities.test.ts', 'lib/v34/routes-catalog.test.ts', 'lib/v34/routes-changes.test.ts', 'lib/v34/routes-community.test.ts', 'lib/v34/routes-company.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/v34/routes-connect.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-creators.test.ts', 'lib/v34/routes-developers.test.ts', 'lib/v34/routes-engineering.test.ts', 'lib/v34/routes-enterprise.test.ts', 'lib/v34/routes-evidence.test.ts', 'lib/v34/routes-federation.test.ts', 'lib/v34/routes-film.test.ts', 'lib/v34/routes-governance.test.ts', 'lib/v34/routes-journal-evidence.test.ts', 'lib/v34/routes-journal-markets.test.ts', 'lib/v34/routes-journal-nasa-r30.test.ts', 'lib/v34/routes-journal-property.test.ts', 'lib/v34/routes-journal-research.test.ts', 'lib/v34/routes-journal-revision.test.ts', 'lib/v34/routes-journal.test.ts', 'lib/v34/routes-marketplace.test.ts', 'lib/v34/routes-markets.test.ts', 'lib/v34/routes-methods.test.ts', 'lib/v34/routes-outcomes.test.ts', 'lib/v34/routes-personal.test.ts', 'lib/v34/routes-platform.test.ts', 'lib/v34/routes-realestate.test.ts', 'lib/v34/routes-research-program.test.ts', 'lib/v34/routes-research.test.ts', 'lib/v34/routes-security.test.ts', 'lib/v34/routes-skills.test.ts', 'lib/v34/routes-solutions.test.ts', 'lib/v34/routes-steward.test.ts', 'lib/v34/routes-studio.test.ts', 'lib/v34/routes-teams.test.ts', 'lib/v34/routes-trading.test.ts', 'lib/v34/routes-world.test.ts', 'lib/v34/source-licenses.test.ts', 'lib/v34/source-licenses.ts', 'lib/v34/visual-assets.test.ts', 'lib/v34/visual-assets.ts', 'lib/v34/world-thumb.test.ts', 'public/journal/nasa-r30/p039-fig26-r30.webp', 'public/journal/nasa-r30/p074-parts-r30.webp', 'scripts/build-evidence-crops.mjs', 'scripts/build-persona-samples.mjs', 'scripts/check-proof-surface.mjs']),
    unitFiles: Object.freeze(['lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/developer-snippets.test.ts', 'lib/g1-copy-truth.test.ts', 'lib/keyless-try-it.test.ts', 'lib/page-metadata.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-hardening.test.ts', 'lib/seo-surface.test.ts', 'lib/solution-workflows.test.ts', 'lib/solutions-hub.test.ts', 'lib/support-targets.test.ts', 'lib/trust-page-answers.test.ts', 'lib/trust-provisions.test.ts', 'lib/v34/contact-inline-underline.test.ts', 'lib/v34/css-containment.test.ts', 'lib/v34/evidence-status.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/integration.test.ts', 'lib/v34/route-bodies.test.ts', 'lib/v34/route-metadata.test.ts', 'lib/v34/routes-autopilot.test.ts', 'lib/v34/routes-capabilities.test.ts', 'lib/v34/routes-catalog.test.ts', 'lib/v34/routes-changes.test.ts', 'lib/v34/routes-community.test.ts', 'lib/v34/routes-company.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/v34/routes-connect.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-creators.test.ts', 'lib/v34/routes-developers.test.ts', 'lib/v34/routes-engineering.test.ts', 'lib/v34/routes-enterprise.test.ts', 'lib/v34/routes-evidence.test.ts', 'lib/v34/routes-federation.test.ts', 'lib/v34/routes-film.test.ts', 'lib/v34/routes-governance.test.ts', 'lib/v34/routes-journal-evidence.test.ts', 'lib/v34/routes-journal-markets.test.ts', 'lib/v34/routes-journal-nasa-r30.test.ts', 'lib/v34/routes-journal-property.test.ts', 'lib/v34/routes-journal-research.test.ts', 'lib/v34/routes-journal-revision.test.ts', 'lib/v34/routes-journal.test.ts', 'lib/v34/routes-marketplace.test.ts', 'lib/v34/routes-markets.test.ts', 'lib/v34/routes-methods.test.ts', 'lib/v34/routes-outcomes.test.ts', 'lib/v34/routes-personal.test.ts', 'lib/v34/routes-platform.test.ts', 'lib/v34/routes-realestate.test.ts', 'lib/v34/routes-research-program.test.ts', 'lib/v34/routes-research.test.ts', 'lib/v34/routes-security.test.ts', 'lib/v34/routes-skills.test.ts', 'lib/v34/routes-solutions.test.ts', 'lib/v34/routes-steward.test.ts', 'lib/v34/routes-studio.test.ts', 'lib/v34/routes-teams.test.ts', 'lib/v34/routes-trading.test.ts', 'lib/v34/routes-world.test.ts', 'lib/v34/routes.test.ts', 'lib/v34/tokens.test.ts']),
    browserFiles: Object.freeze(['e2e/contrast-zoom-audit.spec.ts', 'e2e/overflow-audit.spec.ts', 'e2e/overlap-audit.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-guard-suites: the legacy guard suites brought to the V34 truth, the two helpers they follow and the contrast audit: each selects itself.
  'v34-guard-suites': Object.freeze({
    paths: Object.freeze(['e2e/contrast-zoom-audit.spec.ts', 'lib/client-route-weight.test.ts', 'lib/contact-locale.ts', 'lib/contact-qualification.test.ts', 'lib/developer-snippets.test.ts', 'lib/landing-experiments.test.ts', 'lib/landing-experiments.ts', 'lib/output-escaping.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/security-txt.test.ts', 'lib/solutions-hub.test.ts', 'lib/solutions-thumbnails.test.ts', 'lib/structured-data.test.ts', 'lib/support-targets.test.ts', 'lib/trust-provisions.test.ts', 'lib/v34/mobile-surface-guard.test.ts']),
    unitFiles: Object.freeze(['lib/client-route-weight.test.ts', 'lib/contact-locale.test.ts', 'lib/contact-qualification.test.ts', 'lib/cookbook-content.test.ts', 'lib/developer-snippets.test.ts', 'lib/landing-experiments.test.ts', 'lib/output-escaping.test.ts', 'lib/page-seo.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/security-txt.test.ts', 'lib/seo-surface.test.ts', 'lib/solutions-hub.test.ts', 'lib/solutions-thumbnails.test.ts', 'lib/structured-data.test.ts', 'lib/support-targets.test.ts', 'lib/trust-provisions.test.ts', 'lib/v34/mobile-surface-guard.test.ts']),
    browserFiles: Object.freeze(['e2e/contrast-zoom-audit.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // korean-surface-removal: D33 F0, the /ko surface removed (every /ko URL answers 308): the suites that assert the redirect and the English-only chrome,
  // and the launch accessibility spec, whose "working, visible keyboard skip link" case is the one suite that exercises components/skip-link.tsx.
  'korean-surface-removal': Object.freeze({
    paths: Object.freeze(['app/ko/contact/opengraph-image.tsx', 'app/ko/document-lang.tsx', 'app/ko/evaluation/page.tsx', 'app/ko/opengraph-image.tsx', 'components/evaluation-page.test.tsx', 'components/skip-link.tsx', 'lib/ko-terms.test.ts']),
    unitFiles: Object.freeze(['components/evaluation-page.test.tsx', 'lib/cta-truth.test.ts', 'lib/ko-terms.test.ts', 'lib/og-card-frame.test.ts', 'lib/page-seo.test.ts', 'lib/seo-surface.test.ts', 'lib/site-nav-model.test.ts']),
    browserFiles: Object.freeze(['e2e/launch-qa-accessibility.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // proposals-library: WO-D23-4 and WO-D30: Library decisions and change proposals, their routes, panels and migration suites, plus the route
  // classification and CSRF matrices that every new API route enters. The browser spec has no repair project row.
  'proposals-library': Object.freeze({
    paths: Object.freeze(['app/api/library/decisions/route.ts', 'app/api/library/route.ts', 'app/api/proposals/[id]/decision/route.ts', 'app/api/proposals/[id]/undo/route.ts', 'app/api/proposals/route.ts', 'components/change-proposals-panel.module.css', 'components/change-proposals-panel.tsx', 'components/library-panel.module.css', 'components/library-panel.tsx', 'e2e/change-proposals.spec.ts', 'lib/change-inbox.test.ts', 'lib/change-proposals-panel.test.ts', 'lib/change-proposals-routes.test.ts', 'lib/change-proposals.test.ts', 'lib/change-proposals.ts', 'lib/library-label-decisions-migration.test.ts', 'lib/library-routes.test.ts', 'lib/world-change-proposals-migration.test.ts']),
    unitFiles: Object.freeze(['lib/change-inbox.test.ts', 'lib/change-proposals-panel.test.ts', 'lib/change-proposals-routes.test.ts', 'lib/change-proposals.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/library-label-decisions-migration.test.ts', 'lib/library-routes.test.ts', 'lib/library-shadow.test.ts', 'lib/route-classification.test.ts', 'lib/world-change-proposals-migration.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'e2e/change-proposals.spec.ts': CHANGE_PROPOSALS_CLAIM,
    }),
  }),
  // workspace-journey: D23-1/3/5: the file states, purpose picker and journey rail. The census browser spec has no repair project row.
  'workspace-journey': Object.freeze({
    paths: Object.freeze(['components/workspace-getting-started.tsx', 'components/workspace-purpose-picker.module.css', 'components/workspace-purpose-picker.tsx', 'e2e/file-census-resume.spec.ts', 'lib/file-states.test.ts', 'lib/file-states.ts', 'lib/workspace-journey.test.ts', 'lib/workspace-journey.ts']),
    unitFiles: Object.freeze(['lib/copy-trust-guard.test.ts', 'lib/file-states.test.ts', 'lib/workspace-journey.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'e2e/file-census-resume.spec.ts': productQaClaim('1440'),
    }),
  }),
  // compile-pipeline: D06-3, D13 and D24-2: compile-input manifest, receipt v2 signing and its promote/rollback check, queue timing. The two
  // compile browser specs have no repair project row.
  'compile-pipeline': Object.freeze({
    paths: Object.freeze(['e2e/compile-job-states-mobile.spec.ts', 'e2e/compile-resume.spec.ts', 'lib/collection-compile-v2-only.test.ts', 'lib/compile-input-manifest.test.ts', 'lib/compile-input-manifest.ts', 'lib/compile-queue-timing.test.ts', 'lib/compile-queue-timing.ts', 'lib/compile-receipt-signing.test.ts', 'lib/compile-receipt-signing.ts', 'lib/fixtures/compile-input-manifest.v1.json', 'lib/promotion-receipt-check.test.ts', 'lib/promotion-receipt-check.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/world-promotion-current-source.test.ts', 'lib/world-rollback-source-access.test.ts']),
    unitFiles: Object.freeze(['lib/answer-receipt-signing.test.ts', 'lib/collection-compile-run.test.ts', 'lib/collection-compile-v2-only.test.ts', 'lib/compile-input-manifest.test.ts', 'lib/compile-queue-timing.test.ts', 'lib/compile-receipt-signing.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/promotion-receipt-check.test.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-promotion-current-source.test.ts', 'lib/world-rollback-source-access.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'e2e/compile-job-states-mobile.spec.ts': productQaClaim('390'),
      'e2e/compile-resume.spec.ts': productQaClaim('audit'),
    }),
  }),
  // world-temporal-lens: D16 and D18: lens URL state, temporal view, activation history, by-id reads and sealed page tokens. The two lens
  // browser specs have no repair project row.
  'world-temporal-lens': Object.freeze({
    paths: Object.freeze(['e2e/fixtures/world-lens-model.ts', 'e2e/world-graph-scale.spec.ts', 'e2e/world-lens.spec.ts', 'lib/sealed-claims.test.ts', 'lib/sealed-claims.ts', 'lib/world-activation-history.test.ts', 'lib/world-activation-history.ts', 'lib/world-lens-by-id.test.ts', 'lib/world-lens-url.test.ts', 'lib/world-lens-url.ts', 'lib/world-temporal-routes.test.ts', 'lib/world-temporal-view.test.ts', 'lib/world-temporal-view.ts']),
    unitFiles: Object.freeze(['lib/sealed-claims.test.ts', 'lib/world-activation-history.test.ts', 'lib/world-lens-by-id.test.ts', 'lib/world-lens-url.test.ts', 'lib/world-temporal-routes.test.ts', 'lib/world-temporal-view.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'e2e/world-graph-scale.spec.ts': productQaClaim('1440'),
      'e2e/world-lens.spec.ts': productQaClaim('1440'),
    }),
  }),
  // control-plane: D29 and D31: the signed capability manifest and the World release contract, with the signature-scope suite.
  'control-plane': Object.freeze({
    paths: Object.freeze(['lib/capability-manifest.test.ts', 'lib/capability-manifest.ts', 'lib/export-signing.test.ts', 'lib/world-release.test.ts', 'lib/world-release.ts']),
    unitFiles: Object.freeze(['lib/capability-manifest.test.ts', 'lib/export-signing.test.ts', 'lib/world-release.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // developer-surface: D18-3 and D19: the remote MCP facade, readiness, refresh and its matrices, and the signed answer receipt parity suite.
  // WO-MCP-LISTING-2: the OpenAI domain-verification route and its suite join (10 -> 12 paths, 8 -> 9 Node suites).
  // WO-MCP-STAGES: the stage-2 read tools and output-schema layer, and the CIMD / loopback / CORS OAuth work, with their suites join developer-surface (12 -> 16 paths, 9 -> 11 Node suites); the csrf shape matrix joins for its two-route OPTIONS allowlist (16 -> 17 paths, 11 -> 12 suites).
  // WO-MCP-3F/3H: the stage-3 read tools, resources, error surface, limiter, audit store and observability rules, with their suites (+13 paths incl. the audit purge route, +6 Node suites).
  // WO-MCP-3G: World-granular grants (the dispatcher guard, store and consent texts) and their two suites join (+4 paths, +2 Node suites); the migration, rollback draft and pgTAP file are owned by the database group.
  // WO-E2E-1: the page layout (rows and column headings rebuilt from stored boxes, flag OFF) and its two suites join (+4 paths, +2 Node suites).
  // s59 P1-3/P2: page links and the abstention next step on remote MCP results (+2 paths, +1 Node suite).
  'developer-surface': Object.freeze({
    paths: Object.freeze(['app/.well-known/openai-apps-challenge/route.ts', 'app/api/internal/remote-mcp/purge/route.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/d18-receipt-parity.test.ts', 'lib/openai-apps-challenge.test.ts', 'lib/remote-mcp-audit-migration.test.ts', 'lib/remote-mcp-audit-store.test.ts', 'lib/remote-mcp-audit-store.ts', 'lib/remote-mcp-auth-matrix.test.ts', 'lib/remote-mcp-cimd-fetch.test.ts', 'lib/remote-mcp-cimd-routes.test.ts', 'lib/remote-mcp-cimd.ts', 'lib/remote-mcp-errors.test.ts', 'lib/remote-mcp-errors.ts', 'lib/remote-mcp-facade.test.ts', 'lib/remote-mcp-facade.ts', 'lib/remote-mcp-injection.test.ts', 'lib/remote-mcp-limits.test.ts', 'lib/remote-mcp-limits.ts', 'lib/remote-mcp-oauth-stages.test.ts', 'lib/remote-mcp-observability.test.ts', 'lib/remote-mcp-observability.ts', 'lib/remote-mcp-output-limit.test.ts', 'lib/remote-mcp-page-links.test.ts', 'lib/remote-mcp-page-links.ts', 'lib/remote-mcp-protocol.test.ts', 'lib/remote-mcp-readiness.test.ts', 'lib/remote-mcp-readiness.ts', 'lib/remote-mcp-refresh.test.ts', 'lib/remote-mcp-resources.ts', 'lib/remote-mcp-stage3.test.ts', 'lib/remote-mcp-stage3.ts', 'lib/remote-mcp-stages.test.ts', 'lib/remote-mcp-stages.ts', 'lib/remote-mcp-table-layout.test.ts', 'lib/remote-mcp-table-layout.ts', 'lib/remote-mcp-world-grants-routes.test.ts', 'lib/remote-mcp-world-grants.test.ts', 'lib/remote-mcp-world-grants.ts', 'lib/remote-mcp-world-ids.ts', 'lib/table-layout.test.ts', 'lib/table-layout.ts']),
    unitFiles: Object.freeze(['lib/csrf-shape-matrix.test.ts', 'lib/d18-receipt-parity.test.ts', 'lib/openai-apps-challenge.test.ts', 'lib/remote-mcp-audit-migration.test.ts', 'lib/remote-mcp-audit-store.test.ts', 'lib/remote-mcp-auth-matrix.test.ts', 'lib/remote-mcp-cimd-fetch.test.ts', 'lib/remote-mcp-cimd-routes.test.ts', 'lib/remote-mcp-errors.test.ts', 'lib/remote-mcp-facade.test.ts', 'lib/remote-mcp-injection.test.ts', 'lib/remote-mcp-limits.test.ts', 'lib/remote-mcp-oauth-stages.test.ts', 'lib/remote-mcp-observability.test.ts', 'lib/remote-mcp-output-limit.test.ts', 'lib/remote-mcp-page-links.test.ts', 'lib/remote-mcp-protocol.test.ts', 'lib/remote-mcp-readiness.test.ts', 'lib/remote-mcp-refresh.test.ts', 'lib/remote-mcp-stage3.test.ts', 'lib/remote-mcp-stages.test.ts', 'lib/remote-mcp-table-layout.test.ts', 'lib/remote-mcp-world-grants-routes.test.ts', 'lib/remote-mcp-world-grants.test.ts', 'lib/table-layout.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // tenant-isolation: D05, D15-3 and D24-3: tenant-key and same-bytes/distinct-ACL contracts, adversarial negatives, the fresh ACL read, the log guard.
  'tenant-isolation': Object.freeze({
    paths: Object.freeze(['lib/adversarial-acl-negatives.test.ts', 'lib/connector-critical-read.test.ts', 'lib/connector-critical-read.ts', 'lib/no-sensitive-log.test.ts', 'lib/same-bytes-distinct-acl.test.ts', 'lib/tenant-key-contract.test.ts']),
    unitFiles: Object.freeze(['lib/adversarial-acl-negatives.test.ts', 'lib/connector-critical-read.test.ts', 'lib/no-sensitive-log.test.ts', 'lib/same-bytes-distinct-acl.test.ts', 'lib/tenant-key-contract.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // billing-reconciliation: D24-5, D27-2/3 and D28-3/4: Paddle reads and reconciliation, revenue paths, settlement economics and the local webhook
  // replay. The operator CLI's suite is an .mjs Vitest file the repair runner does not register; ci.yml runs it (verified claim).
  // Known gap: lib/billing-webhook-replay.db.test.ts runs only its adapter half here; its replay half needs TAVONEL_LOCAL_DSN, which no workflow sets.
  'billing-reconciliation': Object.freeze({
    paths: Object.freeze(['lib/billing-webhook-replay.db.test.ts', 'lib/paddle-api.test.ts', 'lib/paddle-api.ts', 'lib/paddle-reconciliation.test.ts', 'lib/paddle-reconciliation.ts', 'lib/revenue-paths.test.ts', 'lib/revenue-paths.ts', 'lib/settlement-economics.test.ts', 'lib/settlement-economics.ts', 'lib/testing/postgrest-rpc-psql.ts', 'scripts/billing/paddle-reconcile.mjs', 'scripts/billing/paddle-reconcile.test.mjs']),
    unitFiles: Object.freeze(['lib/billing-gate-enforcement.test.ts', 'lib/billing-refund-request.test.ts', 'lib/billing-webhook-replay.db.test.ts', 'lib/paddle-api.test.ts', 'lib/paddle-reconciliation.test.ts', 'lib/revenue-paths.test.ts', 'lib/settlement-economics.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'scripts/billing/paddle-reconcile.test.mjs': CI_NEXTJS_VITEST_CLAIM,
    }),
  }),
  // v34-home (WO-CI-2, WO-CI-5b): the Home drop guard and the V34 Home spec. home-page.test.ts renders home.tsx, which mounts the guard;
  // upload-entry.spec.ts drops a file on the hero and outside it; home-v34.spec.ts runs itself.
  'v34-home': Object.freeze({
    paths: Object.freeze(['components/v34/routes/home/home-drop-guard.tsx', 'e2e/home-v34.spec.ts']),
    unitFiles: Object.freeze(['lib/v34/home-page.test.ts']),
    browserFiles: Object.freeze(['e2e/home-v34.spec.ts', 'e2e/upload-entry.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-changes-contract (WO-CI-11): the compiler contract section of /changes. routes-changes.test.ts renders ChangesBody, which
  // imports it; compiler-contract.spec.ts asserts its eight clauses on /changes.
  'v34-changes-contract': Object.freeze({
    paths: Object.freeze(['components/v34/routes/changes/changes-contract.tsx']),
    unitFiles: Object.freeze(['lib/v34/routes-changes.test.ts']),
    browserFiles: Object.freeze(['e2e/compiler-contract.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-catalog (WO-CAT): the login client, the checkout quote and the catalog suites. cta-truth.test.ts imports the login client and
  // six more suites read its source; checkout-quote.test.ts and checkout-customer-data-gate.test.ts call the checkout route that uses
  // the quote; the two catalog suites run themselves; login-capability.spec.ts opens /login.
  // Round 7 (WO-CAT-3 merged): the included-page expiry pin follows the newest definition of the billing projection, which the catalog's
  // v2 offer-code migration now holds, so the catalog owns that suite and runs it. The migration, its rollback draft and its pgTAP file
  // are SQL (database-contract, whose list now carries catalog_v2_offer_codes.sql); billing-store.ts and checkout-policy.ts keep
  // pricing-one-step-buy-20261110 and billing-ledger-replay.ts keeps page-meter, each already selecting the suites that read them.
  'v34-catalog': Object.freeze({
    paths: Object.freeze(['app/login/login-client.tsx', 'lib/billing-catalog.test.ts', 'lib/checkout-quote.test.ts', 'lib/checkout-quote.ts', 'lib/included-page-expiry-migration.test.ts', 'lib/plan-limit-fit.test.ts']),
    unitFiles: Object.freeze(['lib/billing-catalog.test.ts', 'lib/brand-copy.test.ts', 'lib/checkout-customer-data-gate.test.ts', 'lib/checkout-quote.test.ts', 'lib/cta-truth.test.ts', 'lib/funnel-events.test.ts', 'lib/included-page-expiry-migration.test.ts', 'lib/legal-terms-consistency.test.ts', 'lib/plan-limit-fit.test.ts', 'lib/pricing-plan-overview.test.ts', 'lib/product-claims-sync.test.ts', 'lib/recipe-intent.test.ts']),
    browserFiles: Object.freeze(['e2e/login-capability.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-repointed-specs (WO-CI-5c): two legacy specs repointed onto V34 routes; each runs itself, on the project its skips allow.
  'v34-repointed-specs': Object.freeze({
    paths: Object.freeze(['e2e/resources-filter.spec.ts', 'e2e/ultimate-mobile-a11y.spec.ts']),
    unitFiles: Object.freeze([]),
    browserFiles: Object.freeze(['e2e/resources-filter.spec.ts', 'e2e/ultimate-mobile-a11y.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-qa-harness (lane F-qa, L6, WO-CI-9): the V34 matrix helpers, the matrix and the harness's self-test. The self-test imports every
  // helper (v34-drawer.ts included) and runs in the Repair browser stage under v34-selftest; the matrix runs under v34-chromium in
  // production mode, its SEO and held-route passes (run-repair-check.mjs browserRunOptionsByProject). The full matrix and the whole
  // self-test run in Launch QA's v34-matrix job: a claim, read at head, never counted as executed here.
  'v34-qa-harness': Object.freeze({
    paths: Object.freeze(['e2e/support/v34-contrast.ts', 'e2e/support/v34-drawer.ts', 'e2e/support/v34-keyboard.ts', 'e2e/support/v34-measure.ts', 'e2e/support/v34-passes.ts', 'e2e/support/v34-receipt.ts', 'e2e/support/v34-seo.ts', 'e2e/support/v34-world.ts', 'e2e/v34-matrix.spec.ts', 'e2e/v34-support.selftest.spec.ts']),
    unitFiles: Object.freeze([]),
    browserFiles: Object.freeze(['e2e/v34-matrix.spec.ts', 'e2e/v34-support.selftest.spec.ts']),
    externalChecks: Object.freeze({
      'e2e/v34-matrix.spec.ts': v34MatrixJobClaim('v34-chromium'),
      'e2e/v34-support.selftest.spec.ts': v34MatrixJobClaim('v34-selftest'),
    }),
  }),
  // db-harness (L5, L7): the local database harness and the race harnesses. Their eight node:test suites run without a DSN and with
  // no skip, through the Repair Node runner; each imports, spawns or reads (pgtap-subset.sql) its own script. Round 8: WO-CAT-8's
  // plan-allowance race joins (its suite imports the script and spawns it without the opt-in and against a closed port).
  // WO-MIG-GUARD-1: the migration redefinition guard, its allowlist and its suite join (19 -> 22 paths, 9 -> 10 Node suites).
  // WO-TRAIN-2: WO-C-T3's member-scope race joins (its suite imports the script and checks its verdict logic and SQL; it needs no DSN).
  'db-harness': Object.freeze({
    paths: Object.freeze(['scripts/db/agent-grant-race.mjs', 'scripts/db/agent-grant-race.test.mjs', 'scripts/db/connector-acl-race.mjs', 'scripts/db/connector-acl-race.test.mjs', 'scripts/db/database-restore-drill.mjs', 'scripts/db/database-restore-drill.test.mjs', 'scripts/db/job-lease-race.mjs', 'scripts/db/job-lease-race.test.mjs', 'scripts/db/local-cluster.mjs', 'scripts/db/local-cluster.test.mjs', 'scripts/db/member-scope-race.mjs', 'scripts/db/member-scope-race.test.mjs', 'scripts/db/migration-redefinition-allowlist.json', 'scripts/db/migration-redefinition-guard.mjs', 'scripts/db/migration-redefinition-guard.test.mjs', 'scripts/db/pgtap-subset.sql', 'scripts/db/plan-allowance-race.mjs', 'scripts/db/plan-allowance-race.test.mjs', 'scripts/db/run-sql-tests.mjs', 'scripts/db/run-sql-tests.test.mjs', 'scripts/db/world-transition-race.mjs', 'scripts/db/world-transition-race.test.mjs']),
    unitFiles: Object.freeze(['scripts/db/agent-grant-race.test.mjs', 'scripts/db/connector-acl-race.test.mjs', 'scripts/db/database-restore-drill.test.mjs', 'scripts/db/job-lease-race.test.mjs', 'scripts/db/local-cluster.test.mjs', 'scripts/db/member-scope-race.test.mjs', 'scripts/db/migration-redefinition-guard.test.mjs', 'scripts/db/plan-allowance-race.test.mjs', 'scripts/db/run-sql-tests.test.mjs', 'scripts/db/world-transition-race.test.mjs']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-proposals (WO-AN-1): the agent access contract, its import-free consent module and the read-MCP isolation tripwire.
  // agent-access.test.ts imports both modules; agent-mcp-isolation.test.ts imports the tripwire script.
  'agent-proposals': Object.freeze({
    paths: Object.freeze(['lib/agent-access.test.ts', 'lib/agent-access.ts', 'lib/agent-consent.ts', 'lib/agent-mcp-isolation.test.ts', 'scripts/agent-mcp-isolation.mjs']),
    unitFiles: Object.freeze(['lib/agent-access.test.ts', 'lib/agent-mcp-isolation.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // proposals-decision-path (WO-AN-2, merged): lookup by id and the signed action receipt, with the proposals suites and the route matrices.
  'proposals-decision-path': Object.freeze({
    paths: Object.freeze(['app/api/proposals/[id]/route.ts', 'lib/action-receipt-signing.test.ts', 'lib/action-receipt-signing.ts']),
    unitFiles: Object.freeze(['lib/action-receipt-signing.test.ts', 'lib/change-proposals-panel.test.ts', 'lib/change-proposals-routes.test.ts', 'lib/change-proposals.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/route-classification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-grants (WO-AN-3, merged): the agent grant, its credential routes and the agent dispatch scope, with the agent proposals suites.
  // The suite also runs for developer-store.ts and developer-auth.ts, through their owner w1-remote-mcp-a1-a5 (WO-AN-3 request).
  'agent-grants': Object.freeze({
    paths: Object.freeze(['app/api/agent-grants/[id]/route.ts', 'app/api/agent-grants/route.ts', 'app/api/internal/agent-grants/revoke-all/route.ts', 'lib/agent-grants.test.ts', 'lib/agent-grants.ts', 'lib/agent-mcp-dispatch.ts']),
    unitFiles: Object.freeze(['lib/agent-access.test.ts', 'lib/agent-grants.test.ts', 'lib/agent-mcp-isolation.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/route-classification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // proposal-executors (WO-AN-4): the compile_plan and ontology_label_patch executors and the two review-store functions the label
  // correction calls. Each executor suite imports its module; proposal-label-correction.ts imports review-store.ts unmocked (no other
  // suite exercises review-store.ts: review-route, collection-candidate-breakdown and synthetic-customer-journey mock it);
  // change-proposals.test.ts and change-proposals-routes.test.ts import the registry that imports both executors.
  'proposal-executors': Object.freeze({
    paths: Object.freeze(['lib/proposal-compile-plan.test.ts', 'lib/proposal-compile-plan.ts', 'lib/proposal-label-correction.test.ts', 'lib/proposal-label-correction.ts', 'lib/review-store.ts']),
    unitFiles: Object.freeze(['lib/change-proposals-routes.test.ts', 'lib/change-proposals.test.ts', 'lib/proposal-compile-plan.test.ts', 'lib/proposal-label-correction.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-access-panel (WO-AN-6): the Agent access panel. agent-access-panel.test.ts renders it; change-proposals.spec.ts walks it
  // (consent, create, disconnect), run by Launch QA Product QA on the four projects WO-AN-6 named: a claim read at head.
  'agent-access-panel': Object.freeze({
    paths: Object.freeze(['components/workspace/agent-access-panel.module.css', 'components/workspace/agent-access-panel.tsx', 'lib/agent-access-panel.test.ts']),
    unitFiles: Object.freeze(['lib/agent-access-panel.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({
      'e2e/change-proposals.spec.ts': CHANGE_PROPOSALS_CLAIM,
    }),
  }),
  // agent-mcp-route (WO-AN-5, merged): the agent MCP route, its nine tools, the agent proposal DTO and the security suite, with the route
  // matrices every new API route enters. WO-AGENT-OAUTH-1: the agent resource's OAuth module and its dance suite join (6 -> 8 paths, 7 -> 8 suites).
  // WO-AGENT-OAUTH-2: the refresh suite joins (8 -> 9 paths, 8 -> 9 suites); the consent audit writer and its suite join (9 -> 11 paths, 9 -> 10 suites).
  // WO-CN-09: the flag-gated connect and workflow tools, their guard, the registry and one suite join (11 -> 16 paths, 10 -> 11 suites).
  // MCP answer/scope fix (PR #330): the registry suite and the route's propose-scope suite join (16 -> 18 paths, 11 -> 13 suites).
  // MCP audit 2026-12-11: the guidance suite (get_upload_instructions, get_review_status, list_documents latest) joins (18 -> 19 paths, 13 -> 14 suites).
  'agent-mcp-route': Object.freeze({
    paths: Object.freeze(['app/api/agent-mcp/route.ts', 'lib/agent-audit.test.ts', 'lib/agent-audit.ts', 'lib/agent-mcp-registry.test.ts', 'lib/agent-mcp-registry.ts', 'lib/agent-mcp-route-scope.test.ts', 'lib/agent-mcp-tools-connect.test.ts', 'lib/agent-mcp-tools-connect.ts', 'lib/agent-mcp-tools-guard.ts', 'lib/agent-mcp-tools-guidance.test.ts', 'lib/agent-mcp-tools-workflow.ts', 'lib/agent-mcp-tools.test.ts', 'lib/agent-mcp-tools.ts', 'lib/agent-oauth-refresh.test.ts', 'lib/agent-oauth.test.ts', 'lib/agent-oauth.ts', 'lib/agent-proposal-view.test.ts', 'lib/agent-proposal-view.ts', 'lib/agent-proposals-security.test.ts']),
    unitFiles: Object.freeze(['lib/agent-audit.test.ts', 'lib/agent-mcp-registry.test.ts', 'lib/agent-mcp-route-scope.test.ts', 'lib/agent-mcp-tools-connect.test.ts', 'lib/agent-mcp-tools-guidance.test.ts', 'lib/agent-mcp-tools.test.ts', 'lib/agent-oauth-refresh.test.ts', 'lib/agent-oauth.test.ts', 'lib/agent-proposal-view.test.ts', 'lib/agent-proposals-security.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // v34-retained-shell (WO-CI-6B and 6C, merged): the retained-route shell suite, which renders app/explore/page.tsx inside the V34 frame
  // and reads the explore stage and its stylesheet, and the /explore key guard spec. boundPaths are paths another owner keeps
  // (public-marketing-surface, paper-product-route-css) that also select this group's checks, so a change to them runs them as well.
  // e2e/explore-shell-keys.spec.ts skips itself outside project 1440 and launches WebKit from there. Repair installs Chromium only and its
  // 1440 row cannot drop one case (run options are per project), so a Repair row would fail as written; Product QA runs project 1440 with
  // no file filter and installs WebKit, so the spec is that job's verified claim.
  'v34-retained-shell': Object.freeze({
    paths: Object.freeze(['e2e/explore-shell-keys.spec.ts', 'lib/v34/retained-shell.test.ts']),
    boundPaths: Object.freeze(['app/explore/page.tsx', 'components/explore/explore-stage.module.css', 'components/explore/explore-stage.tsx']),
    unitFiles: Object.freeze(['lib/v34/retained-shell.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({ 'e2e/explore-shell-keys.spec.ts': productQaClaim('1440') }),
  }),
  // Round 8 (release head e9364899): the 28 paths the release lanes and wave 5 added without an owner. Each group names the suites
  // that import, render or read its paths. None binds a path another owner keeps: those owners' exact-owner pins stay as reviewed, and
  // the three keepers that do not select the new suites yet (app/sitemap.ts, the settle and legacy status routes, the two collection
  // read routes) are recorded for the lead rather than widened here.
  // catalog-meters (WO-CAT-4, WO-CAT-3B, WO-CAT-8): the knowledge-query meter and the three v1 routes it meters. kqu-meter.test.ts
  // imports the meter and all three routes; the other three suites run themselves (plan-meter-refusals reads the OpenAPI route and the
  // failure copy, billing-status-notices calls the billing status route, subscription-upgrade-migration reads migration 0011).
  'catalog-meters': Object.freeze({
    paths: Object.freeze(['app/api/v1/collections/[id]/ask/route.ts', 'app/api/v1/collections/[id]/search/route.ts', 'app/api/v1/world/[id]/ask/route.ts', 'lib/billing-status-notices.test.ts', 'lib/kqu-meter.test.ts', 'lib/kqu-meter.ts', 'lib/plan-meter-refusals.test.ts', 'lib/subscription-upgrade-migration.test.ts']),
    unitFiles: Object.freeze(['lib/billing-status-notices.test.ts', 'lib/kqu-meter.test.ts', 'lib/plan-meter-refusals.test.ts', 'lib/subscription-upgrade-migration.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // workspace-e2e-fixtures (WO-CAT-3B, WO-CAT-8 item 8): the shared workspace fixture and the one-path workspace spec, whose billing
  // status mocks gained planCode. A fixture change runs every spec that imports it and has a Repair row (detail-integrity is left out:
  // it runs only behind its own detail gate); those specs open the same workspace shell under the same mocks. one-path.spec.ts is not
  // a Repair row: at module load it writes screenshots under ../.chatgpt2codex, which is not ignored, and the affected checkout guard
  // refuses untracked paths (assertAffectedCheckout). Product QA runs it on the four width projects: a claim read at head.
  'workspace-e2e-fixtures': Object.freeze({
    paths: Object.freeze(['e2e/fixtures/workspace-fixture.ts', 'e2e/one-path.spec.ts']),
    unitFiles: Object.freeze([]),
    browserFiles: Object.freeze(['e2e/billing-lifecycle.spec.ts', 'e2e/connection-sync-status.spec.ts', 'e2e/contrast-zoom-audit.spec.ts', 'e2e/dialog-focus-audit.spec.ts', 'e2e/failure-states-audit.spec.ts', 'e2e/launch-qa-remote-mcp.spec.ts', 'e2e/recipe-continuation.spec.ts', 'e2e/self-serve-journey.spec.ts', 'e2e/upload-entry.spec.ts', 'e2e/workspace-intake-triage.spec.ts', 'e2e/workspace-source-observation.spec.ts']),
    externalChecks: Object.freeze({
      'e2e/one-path.spec.ts': Object.freeze({ kind: 'playwright', workflow: '.github/workflows/launch-qa.yml', job: 'product-qa-shard', run: LAUNCH_QA_PRODUCT_STEP, env: LAUNCH_QA_PRODUCT_ENV, projects: Object.freeze(['1440', '390', '360', 'reduced-motion']) }),
    }),
  }),
  // page-meter-cohort (WO-REL-2): the page meter behind a workspace cohort. page-meter-cohort.test.ts imports it; the settle route and
  // the legacy status route import it, and settle-route-worker-body.test.ts, billing-secrets.test.ts and status-route-contract.test.ts
  // call those routes.
  'page-meter-cohort': Object.freeze({
    paths: Object.freeze(['lib/page-meter-cohort.test.ts', 'lib/page-meter-cohort.ts', 'lib/settle-route-worker-body.test.ts']),
    unitFiles: Object.freeze(['lib/billing-secrets.test.ts', 'lib/page-meter-cohort.test.ts', 'lib/settle-route-worker-body.test.ts', 'lib/status-route-contract.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // sale-opening (WO-REL-1): the public sale status and the plan-name rule. Every suite that imports public-status.ts, and the plan-name
  // suite, which runs itself.
  'sale-opening': Object.freeze({
    paths: Object.freeze(['lib/public-plan-names.test.ts', 'lib/public-status.ts']),
    unitFiles: Object.freeze(['lib/checkout-customer-data-gate.test.ts', 'lib/checkout-quote.test.ts', 'lib/cta-truth.test.ts', 'lib/g1-copy-truth.test.ts', 'lib/operator-status.test.ts', 'lib/public-plan-names.test.ts', 'lib/public-status.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // sitemap-shallow (WO-CI-37): the shallow-clone suite for app/sitemap.ts, which runs itself.
  'sitemap-shallow': Object.freeze({
    paths: Object.freeze(['lib/sitemap-shallow.test.ts']),
    unitFiles: Object.freeze(['lib/sitemap-shallow.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // v34-held-feature (WO-CI-18): the held-feature gate, read from Home's import graph. Every suite that imports the import graph
  // (held-flag through the gate, retained-shell, link-rows) and every spec with a Repair row that imports the gate.
  'v34-held-feature': Object.freeze({
    paths: Object.freeze(['e2e/support/held-feature.ts', 'lib/v34/held-flag.test.ts', 'lib/v34/import-graph.ts']),
    unitFiles: Object.freeze(['lib/v34/held-flag.test.ts', 'lib/v34/link-rows.test.ts', 'lib/v34/retained-shell.test.ts']),
    browserFiles: Object.freeze(['e2e/film-line-stability.spec.ts', 'e2e/landing-hero-film-loading.spec.ts', 'e2e/landing-hero-mobile.spec.ts', 'e2e/marketing-story.spec.ts', 'e2e/specimen-strip.spec.ts', 'e2e/visual-refinement.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-in-sentence-guard (WO-CI-30, WO-CI-36, WO-CI-37): the in-sentence link guard and its browser classifier. Every suite that imports
  // the guard and both specs that import the classifier.
  'v34-in-sentence-guard': Object.freeze({
    paths: Object.freeze(['e2e/in-sentence-links.ts', 'lib/v34/in-sentence-guard.test.ts', 'lib/v34/in-sentence-guard.ts', 'lib/v34/link-rows.test.ts']),
    unitFiles: Object.freeze(['lib/v34/in-sentence-guard.test.ts', 'lib/v34/link-rows.test.ts', 'lib/v34/routes-contact.test.ts', 'lib/v34/routes-enterprise.test.ts', 'lib/v34/routes-security.test.ts']),
    browserFiles: Object.freeze(['e2e/mobile-landing.spec.ts', 'e2e/p4-followups.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-frame (WO-CI-19, WO-CI-21): the server-only route-template map and the shell's server-side section state. route-templates.test.ts
  // imports the map; shell-nav-state.test.ts renders the V34 page frame, which imports it; docs-reading-layout.spec.ts imports it.
  'v34-frame': Object.freeze({
    paths: Object.freeze(['lib/v34/route-design.test.ts', 'lib/v34/route-design.ts', 'lib/v34/route-templates.test.ts', 'lib/v34/route-templates.ts', 'lib/v34/shell-nav-state.test.ts']),
    unitFiles: Object.freeze(['lib/v34/route-design.test.ts', 'lib/v34/route-templates.test.ts', 'lib/v34/shell-nav-state.test.ts']),
    browserFiles: Object.freeze(['e2e/docs-reading-layout.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // v34-shell-client-weight (WO-CI-16, merged): the shell's own current() and the suite that keeps every client module of the shell
  // and home away from next/server and the route registry; nav.test.ts holds current()'s cases.
  'v34-shell-client-weight': Object.freeze({
    paths: Object.freeze(['components/v34/shell/current.ts', 'lib/v34/shell-client-weight.test.ts']),
    unitFiles: Object.freeze(['lib/v34/nav.test.ts', 'lib/v34/shell-client-weight.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // source-availability (WO-REL-4): which sources a workspace is offered. configuredOAuthProviders() is the one server-side fact
  // the /api/v1/oauth-connectors route, the /connect cards and the workspace source tiles read; its own suite, the tile render
  // suite, the /connect render suite and the copy pins exercise them.
  'source-availability': Object.freeze({
    paths: Object.freeze(['app/api/v1/oauth-connectors/route.ts', 'components/workspace/source-choices.tsx', 'lib/connector-oauth-secrets.test.ts', 'lib/connector-oauth-secrets.ts', 'lib/workspace-source-choices.test.ts']),
    unitFiles: Object.freeze(['lib/brand-copy.test.ts', 'lib/connector-oauth-secrets.test.ts', 'lib/v34/routes-connect.test.ts', 'lib/workspace-source-choices.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // root-stylesheet-scope (WO-CI-16d): which sheets the root imports and which routes import the workspace sheets instead.
  // The two token suites pin both ends, so a sheet cannot drift back into every route's first paint unnoticed.
  'root-stylesheet-scope': Object.freeze({
    paths: Object.freeze(['app/dev/compile-stage/page.tsx', 'app/globals.css']),
    unitFiles: Object.freeze(['lib/design-tokens.test.ts', 'lib/landing-v2-tokens.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // Train 2026-11-24 (WO-TRAIN-1, head 74e7a64a): the paths the six train lanes added without an owner, in six owners.
  // acting-workspace (WO-C-T1): the acting-workspace resolver and the routes it moved. acting-workspace.test.ts imports the resolver and the
  // mine, select, progress and rollback routes; processing-terms-acceptance-route, document-source-route, progress-route,
  // world-rollback-source-access and world-discovery-routes import the processing-terms, source, progress, rollback and retrieval-index
  // routes; route-classification reads every route file. acting-workspace.spec.ts skips itself outside 390 and has no Repair row: Product QA
  // runs project 390, a claim read at head.
  'acting-workspace': Object.freeze({
    paths: Object.freeze(['app/api/access/processing-terms/route.ts', 'app/api/collections/[id]/world/rollback/route.ts', 'app/api/documents/[id]/progress/route.ts', 'app/api/documents/[id]/source/route.ts', 'app/api/v1/collections/[id]/retrieval-index/route.ts', 'app/api/workspaces/mine/route.ts', 'app/api/workspaces/select/route.ts', 'e2e/acting-workspace.spec.ts', 'lib/acting-workspace-roles.test.ts', 'lib/acting-workspace.test.ts', 'lib/acting-workspace.ts', 'lib/customer-data-admission-routes.test.ts', 'lib/world-discovery-routes.test.ts']),
    unitFiles: Object.freeze(['lib/acting-workspace-roles.test.ts', 'lib/acting-workspace.test.ts', 'lib/customer-data-admission-routes.test.ts', 'lib/document-source-route.test.ts', 'lib/processing-terms-acceptance-route.test.ts', 'lib/progress-route.test.ts', 'lib/route-classification.test.ts', 'lib/world-discovery-routes.test.ts', 'lib/world-rollback-source-access.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({ 'e2e/acting-workspace.spec.ts': productQaClaim('390') }),
  }),
  // member-source-scope (WO-C-T3): the member scope gate and the routes it was wired into. member-source-scope.test.ts imports the gate,
  // the v1 collections list and the member sources route; adversarial-acl-negatives imports the job and cancel routes;
  // durable-compile-orchestration and corpus-batching read the blockers, cancel and corpus routes; review-route imports v1/reviews;
  // world-discovery-routes imports manifest-status; route-classification checks every route's memberScope mechanism in its file, which is
  // a check that reads collections/[id]/world and v1/runs/[runId]/events. WO-TRAIN-2: member-source-scope-routes.test.ts drives both
  // through their handlers (a member without scope is refused MEMBER_SOURCE_SCOPE_DENIED). The race harness is db-harness's.
  // WO-PROJ-K2: the per-member projection (member-projection.ts) and the grouped source list it reads (collection-source-access.ts);
  // member-projection.test.ts runs both, member-projection-routes.test.ts drives /search and /ask, collection-source-access.test.ts the groups.
  // Review r1: world-store.ts (observedAt over admitted sources), run by world-freshness and world-store suites.
  'member-source-scope': Object.freeze({
    paths: Object.freeze(['app/api/collections/[id]/world/route.ts', 'app/api/compile-jobs/[jobId]/blockers/route.ts', 'app/api/compile-jobs/[jobId]/cancel/route.ts', 'app/api/compile-jobs/[jobId]/retry/route.ts', 'app/api/compile-jobs/[jobId]/route.ts', 'app/api/compile-jobs/corpus/[corpusId]/route.ts', 'app/api/v1/collections/route.ts', 'app/api/v1/reviews/route.ts', 'app/api/v1/runs/[runId]/events/route.ts', 'app/api/v1/world/[id]/manifest-status/route.ts', 'app/api/workspaces/[workspaceKey]/members/[userId]/sources/route.ts', 'lib/collection-source-access.test.ts', 'lib/collection-source-access.ts', 'lib/compile-job-retry-route.test.ts', 'lib/member-projection-routes.test.ts', 'lib/member-projection.test.ts', 'lib/member-projection.ts', 'lib/member-source-scope-routes.test.ts', 'lib/member-source-scope.test.ts', 'lib/member-source-scope.ts', 'lib/retrieval-search-authorization.test.ts', 'lib/review-route.test.ts', 'lib/route-classification.test.ts', 'lib/scoped-admission-boundaries.test.ts', 'lib/tenant-isolation-negative.test.ts', 'lib/world-store.ts']),
    unitFiles: Object.freeze(['lib/adversarial-acl-negatives.test.ts', 'lib/collection-source-access.test.ts', 'lib/compile-job-retry-route.test.ts', 'lib/corpus-batching.test.ts', 'lib/durable-compile-orchestration.test.ts', 'lib/member-projection-routes.test.ts', 'lib/member-projection.test.ts', 'lib/member-source-scope-routes.test.ts', 'lib/member-source-scope.test.ts', 'lib/retrieval-search-authorization.test.ts', 'lib/review-route.test.ts', 'lib/route-classification.test.ts', 'lib/scoped-admission-boundaries.test.ts', 'lib/tenant-isolation-negative.test.ts', 'lib/world-discovery-routes.test.ts', 'lib/world-freshness.test.ts', 'lib/world-store.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // connector-provider-qualification (WO-E-CON-1): the synthetic provider pages and the suite that reads and parses every JSON file of
  // lib/__fixtures__/connector-pages at load.
  'connector-provider-qualification': Object.freeze({
    paths: Object.freeze(['lib/__fixtures__/connector-pages/dropbox-continue-409-path.json', 'lib/__fixtures__/connector-pages/dropbox-continue-500.json', 'lib/__fixtures__/connector-pages/dropbox-continue-reset.json', 'lib/__fixtures__/connector-pages/dropbox-deleted-folder-page.json', 'lib/__fixtures__/connector-pages/dropbox-move-page-1.json', 'lib/__fixtures__/connector-pages/dropbox-move-page-2.json', 'lib/__fixtures__/connector-pages/dropbox-move-page-3.json', 'lib/__fixtures__/connector-pages/dropbox-resync-page-1.json', 'lib/__fixtures__/connector-pages/dropbox-resync-page-2.json', 'lib/__fixtures__/connector-pages/graph-delta-410.json', 'lib/__fixtures__/connector-pages/graph-delta-503.json', 'lib/__fixtures__/connector-pages/graph-delta-page-1.json', 'lib/__fixtures__/connector-pages/graph-delta-page-2.json', 'lib/__fixtures__/connector-pages/graph-resync-410.json', 'lib/__fixtures__/connector-pages/graph-resync-page-1.json', 'lib/__fixtures__/connector-pages/graph-resync-page-2.json', 'lib/connector-provider-qualification.test.ts']),
    unitFiles: Object.freeze(['lib/connector-provider-qualification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // format-census (WO-CEN-1): the census script and the suite that imports it.
  'format-census': Object.freeze({
    paths: Object.freeze(['lib/format-census.test.ts', 'scripts/format-census.mjs']),
    unitFiles: Object.freeze(['lib/format-census.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // developer-channel (WO-LOC-3, WO-LOC-7): developer-distribution.test.ts runs the CLI and pins the digest of every channel asset, the
  // source agent's systemd unit included; export-signing.test.ts runs the channel signing script on a synthetic channel.
  // WO-TRAIN-2: channel-install.test.mjs is a registered Repair Node suite and runs itself: it serves channel.json and the assets it names
  // from 127.0.0.1, installs them into a fresh directory and runs the CLI and MCP from there.
  'developer-channel': Object.freeze({
    paths: Object.freeze(['public/developer/channel-install.test.mjs', 'public/developer/tavonel-cli.mjs', 'public/developer/tavonel-source-agent.service', 'scripts/sign-developer-channel.mjs']),
    unitFiles: Object.freeze(['lib/developer-distribution.test.ts', 'lib/export-signing.test.ts', 'public/developer/channel-install.test.mjs']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // developer-keys-inventory (WO-D19-12): the inventory suite, which runs itself.
  'developer-keys-inventory': Object.freeze({
    paths: Object.freeze(['lib/developer-keys-inventory.test.ts']),
    unitFiles: Object.freeze(['lib/developer-keys-inventory.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-audit-routes (codex/v34-an-8, merged at 9a258268; WO-TRAIN-1's pending owner, moved by WO-TRAIN-2): the agent grant activity
  // route and the proposal receipt route. change-proposals-routes.test.ts imports both and calls GET; route-classification reads every route.
  'agent-audit-routes': Object.freeze({
    paths: Object.freeze(['app/api/agent-grants/[id]/activity/route.ts', 'app/api/proposals/[id]/receipt/route.ts']),
    unitFiles: Object.freeze(['lib/change-proposals-routes.test.ts', 'lib/route-classification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // Train 2026-11-26 (WO-TRAIN-5): the paths the train's lanes added after WO-TRAIN-2, in nine owners.
  // ask-verbatim-windows (WO-ASK-0): Ask answers with verbatim windows of the matching regions. ask-evidence-window.test.ts runs the window
  // module; retrieval-pipeline.test.ts and ask-synthetic.test.ts import the pipeline and the synthetic statement World fixture; the other
  // suites import retrieval-pipeline.ts itself (a suite that only mocks it is not listed).
  'ask-verbatim-windows': Object.freeze({
    // BACKLOG #23 option B joins here: the unit-quarantine operator route and its suite,
    // because retrieval-store.ts (already owned above) carries the exclusion filter and
    // the operator wrappers the route calls.
    paths: Object.freeze(['app/api/internal/retrieval-unit-quarantine/route.ts', 'lib/__fixtures__/ask-synthetic/statement-world.ts', 'lib/ask-evidence-window.test.ts', 'lib/ask-evidence-window.ts', 'lib/ask-synthetic.test.ts', 'lib/model-attempt-receipt.ts', 'lib/retrieval-cd-characterisation.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/retrieval-pipeline.ts', 'lib/retrieval-store.test.ts', 'lib/retrieval-store.ts', 'lib/retrieval-unit-quarantine.test.ts']),
    unitFiles: Object.freeze(['lib/answer-receipt-signing.test.ts', 'lib/answerability.test.ts', 'lib/ask-evidence-window.test.ts', 'lib/ask-route-limits.test.ts', 'lib/ask-synthetic.test.ts', 'lib/derived-data-admission.test.ts', 'lib/explore-sample.test.ts', 'lib/member-projection.test.ts', 'lib/model-attempt-receipt.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-response-shape.test.ts', 'lib/remote-mcp-injection.test.ts', 'lib/retrieval-cd-characterisation.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/retrieval-store.test.ts', 'lib/retrieval-unit-quarantine.test.ts', 'lib/route-classification.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // workspace-active-world (WO-WS-1): the in-page World choice. workspace-in-page-choices.test.ts imports the component and
  // workspace-screen-frame.test.ts imports it too; the spec drives it in the browser and is a Product QA claim (no Repair browser row).
  'workspace-active-world': Object.freeze({
    paths: Object.freeze(['components/workspace/in-page-choices.tsx', 'e2e/workspace-ask-active-world.spec.ts', 'lib/workspace-in-page-choices.test.ts']),
    unitFiles: Object.freeze(['lib/workspace-in-page-choices.test.ts', 'lib/workspace-screen-frame.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({ 'e2e/workspace-ask-active-world.spec.ts': productQaClaim('1440') }),
  }),
  // ask-facet-retrieval (LoCoMo retrieval fix, flag-gated, default OFF): deterministic facet expansion (query-expansion.ts), reserved-slot context
  // selection (context-selection.ts) and weighted RRF (rank-fusion.ts) are pipeline-internal. Its own group (not ask-verbatim-windows) so this
  // entry never edits that owner's lines; the pipeline and window suites run with it because they carry the ON and OFF cases.
  'ask-facet-retrieval': Object.freeze({
    paths: Object.freeze(['lib/context-selection.test.ts', 'lib/context-selection.ts', 'lib/query-expansion.test.ts', 'lib/query-expansion.ts', 'lib/rank-fusion.test.ts', 'lib/rank-fusion.ts']),
    unitFiles: Object.freeze(['lib/ask-evidence-window.test.ts', 'lib/ask-route-limits.test.ts', 'lib/context-selection.test.ts', 'lib/query-expansion.test.ts', 'lib/rank-fusion.test.ts', 'lib/retrieval-pipeline.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // workspace-product-frame (WO-WS-2, WO-WS-4): the screen frame and the V34 token layer on the workspace. workspace-screen-frame.test.ts imports
  // the frame and workspace-v34-tokens.test.ts reads the token layer; the isolated intake-layout spec has a Repair row at 1440, and
  // e2e/support/workspace-review-actions.ts is imported by world-lifecycle.spec.ts, which has Repair rows at 1440, 390 and reduced-motion.
  'workspace-product-frame': Object.freeze({
    paths: Object.freeze(['components/v34/ui/screen.tsx', 'e2e/support/workspace-review-actions.ts', 'e2e/workspace-intake-layout.spec.ts', 'lib/workspace-screen-frame.test.ts', 'lib/workspace-v34-tokens.test.ts']),
    unitFiles: Object.freeze(['lib/workspace-screen-frame.test.ts', 'lib/workspace-v34-tokens.test.ts']),
    browserFiles: Object.freeze(['e2e/workspace-intake-layout.spec.ts', 'e2e/world-lifecycle.spec.ts']),
    externalChecks: Object.freeze({}),
  }),
  // compile-source-stages: the per-source stage line. compile-source-stages.test.ts imports the module and the component.
  'compile-source-stages': Object.freeze({
    paths: Object.freeze(['components/compile-source-stages.tsx', 'lib/compile-source-stages.test.ts', 'lib/compile-source-stages.ts']),
    unitFiles: Object.freeze(['lib/compile-source-stages.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // knowledge-steward-patch (WO-KS-2, WO-KS-3): the pure competency coverage evaluator and the ontology patch operations. Each suite
  // imports its module; change-inbox and world-version-diff import collection-patch.ts.
  'knowledge-steward-patch': Object.freeze({
    paths: Object.freeze(['lib/collection-patch.test.ts', 'lib/collection-patch.ts', 'lib/competency-coverage.test.ts', 'lib/competency-coverage.ts', 'lib/ontology-patch.test.ts']),
    unitFiles: Object.freeze(['lib/change-inbox.test.ts', 'lib/collection-patch.test.ts', 'lib/competency-coverage.test.ts', 'lib/ontology-patch.test.ts', 'lib/world-version-diff.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // global-collection-compile (WO-BIG-2): the per-bound "one World?" judgement. Its own suite imports the module.
  // Corpus batching joins it (PR #331): the partitioner that turns a corpus selection into compile-sized
  // parts is the other half of "how does a corpus become Worlds"; its own suite is the direct suite.
  'global-collection-compile': Object.freeze({
    paths: Object.freeze(['lib/corpus-batching.ts', 'lib/global-collection-compile.test.ts', 'lib/global-collection-compile.ts']),
    unitFiles: Object.freeze(['lib/corpus-batching.test.ts', 'lib/global-collection-compile.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // router-shadow (WO-RTR-1, WO-RTR-2): the evidence table as data, the page classifier and the internal trace store. router-shadow-trace.test.ts
  // reads the JSON table and imports the classifier; router-shadow-store.test.ts imports the store and the classifier; the hook suite
  // drives the compile hook over both. WO-RTR-GAPS-1: the RTR-4 report (lib/router-shadow-report.ts, its suite) and its operator CLI
  // (scripts/router/shadow-report.mjs; its vitest file runs in the full suite through the scripts/router include). WO-RTR-FND-2: the candidate
  // policies (lib/router-candidate-policies.ts), the page-router activation gate (lib/page-router-activation-gate.ts, default refuses, no importer)
  // and the dry-run-by-default evidence runner (scripts/router/evidence-run.mjs, its vitest file through the scripts/router include).
  'router-shadow': Object.freeze({
    paths: Object.freeze(['lib/page-router-activation-gate.test.ts', 'lib/page-router-activation-gate.ts', 'lib/router-candidate-policies.test.ts', 'lib/router-candidate-policies.ts', 'lib/router-evidence-table.v1.json', 'lib/router-shadow-hook.test.ts', 'lib/router-shadow-report.test.ts', 'lib/router-shadow-report.ts', 'lib/router-shadow-store.test.ts', 'lib/router-shadow-store.ts', 'lib/router-shadow-trace.test.ts', 'lib/router-shadow-trace.ts', 'scripts/router/evidence-run.mjs', 'scripts/router/evidence-run.test.mjs', 'scripts/router/shadow-report.mjs', 'scripts/router/shadow-report.test.mjs']),
    unitFiles: Object.freeze(['lib/page-router-activation-gate.test.ts', 'lib/router-candidate-policies.test.ts', 'lib/router-shadow-hook.test.ts', 'lib/router-shadow-report.test.ts', 'lib/router-shadow-store.test.ts', 'lib/router-shadow-trace.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // jev-gate-control-plane (A1 prep): inert foundation control plane (admission, cap
  // reserve/settle, signed gate context, receipt persistence); no caller yet, DB config
  // defaults off. Its own suite imports the module.
  'jev-gate-control-plane': Object.freeze({
    paths: Object.freeze(['app/api/internal/jev-gate/dispatch/route.ts', 'lib/agent-mcp-tools-jev.ts', 'lib/jev-gate-active-routing.test.ts', 'lib/jev-gate-control-plane.test.ts', 'lib/jev-gate-control-plane.ts', 'lib/jev-gate-dispatch-handler.test.ts', 'lib/jev-gate-dispatch-handler.ts', 'lib/jev-gateway-e2e.test.ts', 'lib/jev-gateway-summary.test.ts']),
    unitFiles: Object.freeze(['lib/jev-gate-active-routing.test.ts', 'lib/jev-gate-control-plane.test.ts', 'lib/jev-gate-dispatch-handler.test.ts', 'lib/jev-gateway-e2e.test.ts', 'lib/jev-gateway-summary.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // workspace-payer-entitlement (WO-C-T2): a member's work draws on the workspace's plan; the suite runs itself.
  'workspace-payer-entitlement': Object.freeze({
    paths: Object.freeze(['lib/workspace-payer-entitlement.test.ts']),
    unitFiles: Object.freeze(['lib/workspace-payer-entitlement.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-u37-matrix (WO-AN-9): the local half of the U37 matrix. The Vitest suite generates the 102 rows; the DB-clock subset's pure
  // checks run as a registered Node suite (nine tests, no DSN, no skip: a skipped case fails validateNodeTapReport).
  'agent-u37-matrix': Object.freeze({
    paths: Object.freeze(['lib/agent-proposals-u37.test.ts', 'scripts/db/agent-u37-db.mjs', 'scripts/db/agent-u37-db.test.mjs']),
    unitFiles: Object.freeze(['lib/agent-proposals-u37.test.ts', 'scripts/db/agent-u37-db.test.mjs']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // workspace-world-picture (WO-WS-5): the workspace draws its active World with the public pages' renderer. workspace-world-picture.test.ts imports
  // the adapter, and reads the component and the sheet (a World that is not the active one, a sample, a fetch, an animation or a hover outside the gate fails it).
  'workspace-world-picture': Object.freeze({
    paths: Object.freeze(['components/workspace/world-picture.module.css', 'components/workspace/world-picture.tsx', 'lib/workspace-world-picture.test.ts', 'lib/workspace-world-picture.ts']),
    unitFiles: Object.freeze(['lib/workspace-world-picture.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // mcp-host-proof (WO-MCP-3C): the real-host proof harness (recording, judging, verdict table, direct-http probe) and the one suite that drives
  // it with an in-process server. The suite also runs against mutated copies of the script (MCP_HOST_HARNESS_UNDER_TEST) for the mutant proof.
  'mcp-host-proof': Object.freeze({
    paths: Object.freeze(['lib/mcp-host-harness.test.ts', 'scripts/mcp-host-harness.mjs']),
    unitFiles: Object.freeze(['lib/mcp-host-harness.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // router-arena-receipt (WO-RTR-17): the Foundation consumer of the arena-receipt.v1 benchmark receipt: the pinned schema copy, its sha256 pin
  // suite, the fixture builder and the gate with its suite. lib/page-router-activation-gate.ts (owned by router-shadow) is its only importer, so
  // that gate's suite also runs when this module changes (it holds the "no non-test importer" pin and the receipt-bound ladder cases).
  'router-arena-receipt': Object.freeze({
    paths: Object.freeze(['lib/arena-receipt-fixtures.ts', 'lib/arena-receipt-gate.test.ts', 'lib/arena-receipt-gate.ts', 'lib/arena-receipt-schema-pin.test.ts', 'lib/contracts/arena-receipt.v1.schema.json']),
    unitFiles: Object.freeze(['lib/arena-receipt-gate.test.ts', 'lib/arena-receipt-schema-pin.test.ts', 'lib/page-router-activation-gate.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // agent-source-requests (W-E2E-7): get_source_status and the three request_* source tools, behind TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED. The tools live in
  // lib/agent-mcp-tools-workflow.ts (agent-mcp-route's path); this suite is the new file, so it is its own group: it fakes the document listing and the
  // access check, drives the agent MCP route, and fails if a write function is called or named, an id leaks, or a state fits a request it should not.
  'agent-source-requests': Object.freeze({
    paths: Object.freeze(['lib/agent-mcp-tools-source.test.ts']),
    unitFiles: Object.freeze(['lib/agent-mcp-tools-source.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // source-reprocess (W-E2E-11): a signed-in person re-runs or recovers a source from the Sources board, behind TAVONEL_SOURCE_REPROCESS_ENABLED. The decision
  // (lib/source-reprocess.ts), its real readers (-deps), the route, the row control and the four suites that fake the readers, test them, drive the route and render the
  // control. A change to any of them selects those suites and nothing else: the suites fail if a refusal reaches the enqueue, a flag value other than "true"
  // turns the route on, an API key or an agent starts a run, the approval is implied, or a second click makes a second job.
  'source-reprocess': Object.freeze({
    paths: Object.freeze([
      'app/api/documents/[id]/reprocess/route.ts',
      'components/source-reprocess-control.tsx',
      'lib/source-reprocess-control.test.ts',
      'lib/source-reprocess-deps.test.ts',
      'lib/source-reprocess-deps.ts',
      'lib/source-reprocess-route.test.ts',
      'lib/source-reprocess.test.ts',
      'lib/source-reprocess.ts',
    ]),
    unitFiles: Object.freeze([
      'lib/source-reprocess-control.test.ts',
      'lib/source-reprocess-deps.test.ts',
      'lib/source-reprocess-route.test.ts',
      'lib/source-reprocess.test.ts',
    ]),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
  // source-delete (s56): the confirm-gated delete of an uploaded source from its Sources board row, over the existing lifecycle route, and the suite
  // that drives its two requests and renders each step.
  'source-delete': Object.freeze({
    paths: Object.freeze(['components/source-delete-control.tsx', 'lib/source-delete-control.test.ts']),
    unitFiles: Object.freeze(['lib/source-delete-control.test.ts']),
    browserFiles: Object.freeze([]),
    externalChecks: Object.freeze({}),
  }),
});
// Owners for paths lanes still in flight add, fixed by their work orders: each its own group, selected only by a change to its own paths,
// so a suite it names that is absent today can only be selected by the change that adds it.
// Round 8: WO-CI-16 (codex/v34-ci-16 at 2c52aa89) adds the shell's own current() and the client-weight suite that pins it to
// lib/v34/nav; nav.test.ts holds current()'s cases at this head. Its other write scope (components/v34/shell/**,
// components/v34/routes/home/**, app/layout.tsx) is owned file by file; a further new file there needs its entry. WO-CI-38 (f07e2a3c)
// changes four existing suites, each already owned.
// WO-AN-7B's migration 20261117130300 and its rollback draft (merged) need no entry: every supabase/{migrations,tests,drafts}/*.sql is
// the database-contract group's.
// WO-CI-16 merged and moved to the program owners.
// Train 2026-11-24 (WO-TRAIN-1): codex/v34-an-8 (7a2df0e8) adds the agent grant activity route and the proposal receipt route;
// change-proposals-routes.test.ts on that branch imports both and route-classification reads every route file. WO-TRAIN-2: the lane
// merged (9a258268), and the owner moved to the program owners; none is pending.
export const V34_PROGRAM_PENDING_OWNERS = Object.freeze({});
// D-4 and WO-AN-1: the program's pgTAP files run in the affected SQL fixture job whenever any SQL changes, not only in the full
// rehearsal (round 7: WO-CAT-3's catalog_v2_offer_codes.sql joins the four). Fixtures that build a SQL-bearing head take this list, never
// a copy of it.
// v2 PR-B: the World catalog and router foundation (TAVONEL_WORLD_ROUTER, default off) with its migration, rollback draft
// and fixtures. Nothing imports the module yet, so its two suites and the pgTAP fixture are the whole surface. Exact paths.
export const V2_WORLD_ROUTER_AFFECTED_PATHS = Object.freeze([
  'nextjs/lib/v2-world-router.migration.test.ts', 'nextjs/lib/v2-world-router.test.ts', 'nextjs/lib/v2-world-router.ts',
  'supabase/drafts/rollback-20261229010000-v2-world-catalog.sql', 'supabase/migrations/20261229010000_v2_world_catalog.sql',
  'supabase/tests/v2_world_catalog.sql',
]);
export const V2_WORLD_ROUTER_AFFECTED_UNIT_FILES = Object.freeze(['lib/v2-world-router.migration.test.ts', 'lib/v2-world-router.test.ts']);
export const DATABASE_CONTRACT_DATABASE_TESTS = Object.freeze(['supabase/tests/agent_proposals.sql', 'supabase/tests/catalog_v2_offer_codes.sql', 'supabase/tests/foundation_page_meter.sql', 'supabase/tests/library_label_decisions.sql', 'supabase/tests/world_change_proposals.sql']);
// s56 answer pages: the twelve routes, their share cards, the shared template and its content module. Product code, so never
// nativeReuse; exact paths.
export const ANSWER_PAGES_S56_AFFECTED_PATHS = Object.freeze([
  'app/compare/mem0-vs-supermemory-vs-zep/opengraph-image.tsx', 'app/compare/mem0-vs-supermemory-vs-zep/page.tsx', 'app/compare/reducto-vs-llamaparse-vs-tavonel/opengraph-image.tsx', 'app/compare/reducto-vs-llamaparse-vs-tavonel/page.tsx', 'app/compare/tavonel-vs-claude-projects-openai-file-search/opengraph-image.tsx', 'app/compare/tavonel-vs-claude-projects-openai-file-search/page.tsx', 'app/compare/tavonel-vs-mem0/opengraph-image.tsx', 'app/compare/tavonel-vs-mem0/page.tsx', 'app/compare/tavonel-vs-notebooklm/opengraph-image.tsx', 'app/compare/tavonel-vs-notebooklm/page.tsx', 'app/compare/tavonel-vs-supermemory/opengraph-image.tsx', 'app/compare/tavonel-vs-supermemory/page.tsx', 'app/compare/tavonel-vs-zep/opengraph-image.tsx', 'app/compare/tavonel-vs-zep/page.tsx', 'app/guide/multi-hop-rag-accuracy/opengraph-image.tsx', 'app/guide/multi-hop-rag-accuracy/page.tsx', 'app/guide/verify-pdf-citations-in-claude/opengraph-image.tsx', 'app/guide/verify-pdf-citations-in-claude/page.tsx', 'app/guide/what-is-an-ai-ontology/opengraph-image.tsx', 'app/guide/what-is-an-ai-ontology/page.tsx', 'app/guide/why-rag-fails-on-10-k-tables/opengraph-image.tsx', 'app/guide/why-rag-fails-on-10-k-tables/page.tsx', 'app/solutions/citation-backed-rag/opengraph-image.tsx', 'app/solutions/citation-backed-rag/page.tsx', 'components/v34/answer/answer-page.module.css', 'components/v34/answer/answer-page.tsx', 'components/v34/answer/ontology-diagram.module.css', 'components/v34/answer/ontology-diagram.tsx', 'lib/answer-pages.test.ts', 'lib/answer-pages.ts', 'lib/answer-paths.ts',
]);
export const ANSWER_PAGES_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/answer-pages.test.ts', 'lib/page-metadata.test.ts', 'lib/seo-surface.test.ts', 'lib/seo-title-lengths.test.ts']);
// s56 answer page visuals: the chart, fit cards, flow and limits module of the shared template, and its suite. Exact paths.
export const ANSWER_VISUALS_S56_AFFECTED_PATHS = Object.freeze(['components/v34/answer/answer-page-visuals.module.css', 'components/v34/answer/answer-page-visuals.tsx', 'lib/answer-page-visuals.test.ts']);
export const ANSWER_VISUALS_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/answer-page-visuals.test.ts', 'lib/answer-pages.test.ts', 'lib/v34/css-containment.test.ts']);
// s56 audit S7: the AI ontology guide's article template content and its suite. Exact paths.
export const GUIDE_ARTICLE_S56_AFFECTED_PATHS = Object.freeze(['lib/guide-article.test.ts', 'lib/guide-article.ts']);
export const GUIDE_ARTICLE_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/answer-page-visuals.test.ts', 'lib/answer-pages.test.ts', 'lib/guide-article.test.ts']);
// s56 Home lineage graph (the typed ontology band): its component, data, sheet and suite. home.tsx keeps its owner. Public copy; exact paths.
export const ONTOLOGY_GRAPH_S56_AFFECTED_PATHS = Object.freeze([
  'components/v34/ontology-graph/content.ts', 'components/v34/ontology-graph/lineage.ts', 'components/v34/ontology-graph/ontology-graph.module.css',
  'components/v34/ontology-graph/ontology-graph.tsx', 'lib/v34/ontology-graph.test.ts',
]);
export const ONTOLOGY_GRAPH_S56_AFFECTED_UNIT_FILES = Object.freeze([
  'lib/brand-copy.test.ts', 'lib/v34/css-containment.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/ontology-graph.test.ts',
  'lib/v34/proof-surface-crawl.test.ts', 'lib/v34/route-design.test.ts',
]);
// s56 red-team PR-E: the /status MCP handshake check and the layout spec that lists the page's sections. Exact paths.
export const STATUS_MCP_CHECK_AFFECTED_PATHS = Object.freeze(['e2e/status-layout.spec.ts', 'lib/mcp-endpoint-check.test.ts', 'lib/mcp-endpoint-check.ts']);
export const STATUS_MCP_CHECK_AFFECTED_UNIT_FILES = Object.freeze(['lib/mcp-endpoint-check.test.ts', 'lib/status-probe.test.ts', 'lib/trust-page-answers.test.ts']);
// s56 /tools/pdf-rotation-checker: the free browser-only tool, its parser and suite. Exact paths.
export const PDF_ROTATION_TOOL_AFFECTED_PATHS = Object.freeze([
  'app/tools/pdf-rotation-checker/opengraph-image.tsx', 'app/tools/pdf-rotation-checker/page.tsx', 'components/tools/pdf-rotation-checker.module.css', 'components/tools/pdf-rotation-checker.tsx', 'lib/pdf-rotation.test.ts', 'lib/pdf-rotation.ts',
]);
export const PDF_ROTATION_TOOL_AFFECTED_UNIT_FILES = Object.freeze(['lib/page-metadata.test.ts', 'lib/pdf-rotation.test.ts', 'lib/seo-surface.test.ts', 'lib/seo-title-lengths.test.ts']);
// s56: the browser-only /tools/citation-checker page, its matcher and the matcher suite. Exact paths.
export const CITATION_CHECKER_S56_AFFECTED_PATHS = Object.freeze([
  'app/tools/citation-checker/opengraph-image.tsx', 'app/tools/citation-checker/page.tsx', 'components/tools/citation-checker.module.css', 'components/tools/citation-checker.tsx', 'lib/citation-match.test.ts', 'lib/citation-match.ts', 'lib/citation-sample.ts',
]);
export const CITATION_CHECKER_S56_AFFECTED_UNIT_FILES = Object.freeze(['lib/citation-match.test.ts', 'lib/page-metadata.test.ts', 'lib/seo-surface.test.ts', 'lib/seo-title-lengths.test.ts']);
export const AFFECTED_GROUPS = Object.freeze([
  // s58 MCP PR7: discover_local_sources, the files it adds to the npm stdio package (mcp-npm-package owns the package as a whole) and the
  // suite that runs its path, link and cap guards and holds its upload list and size ceiling equal to shared/. It reads a person's disk,
  // so never nativeReuse.
  affectedGroup('mcp-local-discovery-s58', /^(?:packages\/tavonel-mcp\/(?:local-(?:discovery|server)\.mjs|scripts\/local-discovery\.test\.mjs)|nextjs\/lib\/mcp-local-discovery\.test\.ts)$/,
    { unitFiles: ['lib/mcp-local-discovery.test.ts'] }),
  affectedGroup('pdf-rotation-tool-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(PDF_ROTATION_TOOL_AFFECTED_PATHS)})$`),
    { unitFiles: PDF_ROTATION_TOOL_AFFECTED_UNIT_FILES }),
  // 2026-12-08, the `/` LCP lane after #299: `app/tavonel.css` was split into one sheet per surface.
  // The new paths are sheet-only (the base sheet keeps its existing owner), so this group runs the
  // guard that pins which routes import which sheet and reuses the unchanged native passes.
  // 2026-12-12, taste phase 1 (PR #360): lib/taste-phase1.test.ts holds the instrument ring, motion and
  // weight contract for the base sheet, so it joins this owner rather than opening a group of its own: the
  // same change edits app/tavonel.css, the same lane runs the guards, and the claim stays sheet-only.
  affectedGroup('status-mcp-check-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(STATUS_MCP_CHECK_AFFECTED_PATHS)})$`),
    { unitFiles: STATUS_MCP_CHECK_AFFECTED_UNIT_FILES, browserFiles: ['e2e/status-layout.spec.ts'] }),
  // s61: the confirmation byte check (text has no signature), the picker and declared type, and the capability type that
  // widens with the native text gate. The root suite covers server/foundation. Product code, so never nativeReuse.
  affectedGroup('native-text-enable-s61', /^(?:nextjs\/lib\/magic-bytes(?:\.test)?\.ts|nextjs\/lib\/native-text-gate-on\.test\.ts|nextjs\/lib\/qualified-input\.ts|server\/foundation\/uploadCapability\.ts)$/,
    { unitFiles: ['lib/connect-ingest-upload-routes.test.ts', 'lib/format-census.test.ts', 'lib/magic-bytes.test.ts', 'lib/native-text-gate-on.test.ts', 'lib/qualified-input.test.ts'] }),
  // s56 native source anchors PR1: the ADR, the two unwired shared contracts and their suites. shared/ is outside nextjs/, so the
  // suites live in nextjs/lib. No product path imports these yet; product code all the same, so never nativeReuse.
  affectedGroup('native-source-anchor-s56', /^(?:docs\/adr\/ADR-native-text-source-anchors\.md|shared\/(?:sourceAnchor|textSourceIntake|nativeTextInputs|textBilling|qualifiedDocumentInputs)\.ts|shared\/textSourceFixtures\.json|shared\/(?:documentProcessing|tenantDomain)\.ts|nextjs\/lib\/(?:source-anchor|text-source-intake|text-source-fixtures|native-text-artifact-access|native-text-artifact-skip|native-text-intake-billing|native-text-compile-input)\.test\.ts|nextjs\/lib\/native-text-compile-input\.ts|nextjs\/lib\/immutable-keys(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/document-source-route.test.ts', 'lib/documents-route.test.ts', 'lib/immutable-keys.test.ts', 'lib/native-text-artifact-access.test.ts', 'lib/native-text-artifact-skip.test.ts', 'lib/native-text-compile-input.test.ts', 'lib/native-text-intake-billing.test.ts', 'lib/qualified-input.test.ts', 'lib/source-anchor.test.ts', 'lib/text-source-fixtures.test.ts', 'lib/text-source-intake.test.ts'] }),
  // s59 ADR PR4: segmentation and anchor checks, the compile path that now sends native text, and the unapplied
  // source_anchor migration with its rollback draft. Product code all the same, so never nativeReuse.
  affectedGroup('native-text-pr4-wiring-s59', /^(?:nextjs\/lib\/native-text-segmentation(?:\.test)?\.ts|nextjs\/lib\/native-text-source-anchor-migration\.test\.ts|supabase\/(?:migrations\/20270101090000_native_text_source_anchor|drafts\/rollback-20270101090000-native-text-source-anchor)\.sql)$/,
    { unitFiles: ['lib/collection-compile-run.test.ts', 'lib/collection-download.test.ts', 'lib/compile-job-worker.test.ts', 'lib/core-runtime-v2.test.ts', 'lib/native-text-compile-input.test.ts', 'lib/native-text-segmentation.test.ts', 'lib/native-text-source-anchor-migration.test.ts', 'lib/retrieval-units.test.ts'] }),
  // s61: native text on the read side (store, read model, Ask, remote MCP) plus the locator kinds and the gated manifest rows.
  // The two server/foundation suites and the schema copy run in the root `vitest run`. Product code, so never nativeReuse.
  affectedGroup('native-text-read-path-s61', /^(?:nextjs\/lib\/(?:change-inbox|context-packet)\.ts|nextjs\/lib\/native-text-read-path\.test\.ts|server\/foundation\/(?:capabilityManifest|uskcEnums)\.test\.ts|shared\/(?:capabilityManifest\.ts|capabilityManifest\.schema\.json|uskcEnums\.ts))$/,
    { unitFiles: ['lib/capability-manifest-route.test.ts', 'lib/capability-tier-badges.test.ts', 'lib/change-inbox.test.ts', 'lib/connect/route-table.test.ts', 'lib/context-packet.test.ts', 'lib/native-text-read-path.test.ts', 'lib/remote-mcp-facade.test.ts', 'lib/retrieval-store.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/world-read-model-core-v2.test.ts'] }),
  // s61: the native text switch's artifact, its root suite, the Cloud Run parity suite (Python, run by hand) and the
  // /sources census pin and table. Never nativeReuse.
  affectedGroup('native-text-switch-s61', /^(?:nextjs\/lib\/capability-tier-badges\.test\.ts|server\/foundation\/capabilityManifestInputs\.test\.ts|shared\/capabilityInputs\.generated\.json|quarantine-sidecar\/cdr-cloudrun\/tests\/test_text_inputs_and_manifest_parity\.py|nextjs\/components\/source-capability-table\.tsx)$/,
    { unitFiles: ['lib/brand-copy.test.ts', 'lib/capability-tier-badges.test.ts', 'lib/trust-page-answers.test.ts'], browserFiles: ['e2e/sources.spec.ts'] }),
  // s58: the Product-Core field map and its Core commit pin. Only its root suite imports it (`vitest run` at the
  // repository root), so it names no unit suite here. Never nativeReuse.
  affectedGroup('product-core-field-map-s58', /^(?:shared\/productCoreFieldMap\.ts|server\/foundation\/productCoreFieldMap\.test\.ts)$/),
  // s56 PR-TRUTH: the capability grid module, its suite, and the other suites that read it. Product copy, so never nativeReuse.
  affectedGroup('capability-grid-s56', /^nextjs\/lib\/capabilities(?:\.test)?\.ts$/,
    { unitFiles: ['lib/brand-copy.test.ts', 'lib/capabilities.test.ts', 'lib/compiler-contract.test.ts', 'lib/v34/routes-capabilities.test.ts'] }),
  affectedGroup('answer-pages-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(ANSWER_PAGES_S56_AFFECTED_PATHS)})$`),
    { unitFiles: ANSWER_PAGES_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('answer-visuals-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(ANSWER_VISUALS_S56_AFFECTED_PATHS)})$`),
    { unitFiles: ANSWER_VISUALS_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('guide-article-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(GUIDE_ARTICLE_S56_AFFECTED_PATHS)})$`),
    { unitFiles: GUIDE_ARTICLE_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('ontology-graph-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(ONTOLOGY_GRAPH_S56_AFFECTED_PATHS)})$`),
    { unitFiles: ONTOLOGY_GRAPH_S56_AFFECTED_UNIT_FILES, browserFiles: HOME_LAUNCH_S56_AFFECTED_BROWSER_FILES }),
  affectedGroup('citation-checker-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(CITATION_CHECKER_S56_AFFECTED_PATHS)})$`),
    { unitFiles: CITATION_CHECKER_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('tavonel-css-scope', /^nextjs\/(?:app\/tavonel-(?:public|docs|workspace|connect|pricing|trust|solutions|product|stories)\.css|lib\/(?:tavonel-css-scope|tavonel-sheets|ui-sweep-2026-09-22|taste-phase1)\.test?\.ts|lib\/tavonel-sheets\.ts|scripts\/launch-qa\/css-scope-coverage\.mjs)$/,
    { unitFiles: ['lib/tavonel-css-scope.test.ts', 'lib/taste-phase1.test.ts'], nativeReuse: true }),
  affectedGroup('public-marketing-surface', new RegExp(`^(?:${exactPathAlternation(PUBLIC_MARKETING_AFFECTED_PATHS)})$`),
    { unitFiles: PUBLIC_MARKETING_AFFECTED_UNIT_FILES, browserFiles: PUBLIC_MARKETING_AFFECTED_BROWSER_FILES }),
  affectedGroup('marketing-tooling-lock', new RegExp(`^(?:${exactPathAlternation(Object.keys(MARKETING_TOOLING_POSTIMAGES))})$`),
    { selector: true, unitFiles: [REPAIR_NODE_EVIDENCE_CONTRACT_FILE, REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE] }),
  affectedGroup('intake-triage', /^nextjs\/(?:app\/api\/(?:v1\/)?uploads\/.+|components\/intake-triage-review[^/]*|lib\/(?:intake-[^/]+|compute-reservation[^/]*|r2-triage-seal[^/]*)|e2e\/workspace-intake-triage\.spec\.ts)$/,
    { unitFiles: INTAKE_TRIAGE_UNIT_TESTS, browserFiles: [INTAKE_TRIAGE_SWITCH_OFF_BROWSER_FILE] }),
  affectedGroup('acl', /^nextjs\/lib\/(?:(?:connector-source-access|google-drive-acl-capture|source-acl-admission-migration)(?:\.test)?\.ts|acl-refresh-core\.test\.mjs|ask-route-limits\.test\.ts)$/,
    { unitFiles: ['lib/acl-refresh-core.test.mjs', 'lib/ask-route-limits.test.ts', 'lib/connector-source-access.test.ts', 'lib/google-drive-acl-capture.test.ts', 'lib/source-acl-admission-migration.test.ts', 'lib/pgtap-fixtures.test.ts'],
      fixtureContract: Object.freeze({ suite: 'lib/pgtap-fixtures.test.ts', declaredCases: 24 }) }),
  affectedGroup('acl', /^supabase\/(?:migrations|tests|drafts)\/(?:.*\/)?google_viewer_principal_boundary\.sql$/,
    { unitFiles: ['lib/acl-refresh-core.test.mjs', 'lib/ask-route-limits.test.ts', 'lib/connector-source-access.test.ts', 'lib/google-drive-acl-capture.test.ts', 'lib/source-acl-admission-migration.test.ts', 'lib/pgtap-fixtures.test.ts'],
      fixtureContract: Object.freeze({ suite: 'lib/pgtap-fixtures.test.ts', declaredCases: 24 }), database: true, databaseTests: ['supabase/tests/google_viewer_principal_boundary.sql'] }),
  affectedGroup('billing-access-plan-gates', /^nextjs\/lib\/(?:billing-product-access|billing-gate-enforcement|billing-gate-enforce-route|plan-entitlement|world-activation-plan-gate)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/billing-product-access.test.ts', 'lib/billing-gate-enforcement.test.ts', 'lib/billing-gate-enforce-route.test.ts', 'lib/plan-entitlement.test.ts', 'lib/world-activation-plan-gate.test.ts'] }),
  // P05 (PR #578): the /billing hub screen, its sheet and the suite that holds its states and links. Product UI, so never nativeReuse.
  affectedGroup('billing-hub', /^nextjs\/(?:components\/v34\/routes\/billing\/billing(?:\.module\.css|\.tsx)|lib\/v34\/billing-hub\.test\.ts)$/,
    { unitFiles: ['lib/v34/billing-hub.test.ts'] }),
  // s56 one-click connect: the setup tabs /connect and /developers share, and the copy button every code block mounts. Product UI, so never nativeReuse.
  affectedGroup('one-click-connect', /^nextjs\/components\/(?:docs-copy-button|v34\/routes\/developers\/client-(?:setup|tabs))\.tsx$/,
    { unitFiles: ['lib/developer-snippets.test.ts', 'lib/keyless-try-it.test.ts', 'lib/public-plan-names.test.ts', 'lib/v34/routes-connect.test.ts', 'lib/v34/routes-developers.test.ts'] }),
  affectedGroup('docs', /^(?:README\.md|nextjs\/(?:README\.md|lib\/(?:docs-[a-z-]+|retrieval-docs-parity)(?:\.test)?\.ts|app\/docs\/.+|components\/(?:docs\/.+|docs-search\.(?:tsx|module\.css))|e2e\/docs-reading-layout\.spec\.ts))$/,
    { unitFiles: ['lib/docs-content.test.ts', 'lib/docs-navigation.test.ts', 'lib/retrieval-docs-parity.test.ts'], browserFiles: ['e2e/docs-reading-layout.spec.ts'], nativeReuse: true }),
  // Retrieval hosting cutover (2026-12-12): the model adapters and the profile that names them, the
  // document-content trust label the answer path emits, the registry file the deployment is given,
  // the gateway Worker that fronts Workers AI, and the health script. The only executable checks that
  // own these paths are their suites; the gateway is a deployment artifact with no local suite, so it
  // rides this owner rather than a new lane. No browser, database or CDR worker lane is selected: none
  // of these paths changes a route's HTML, a migration, or the quarantine worker.
  affectedGroup('retrieval-hosting',
    /^(?:nextjs\/(?:docs\/runbooks\/[A-Za-z0-9_.-]+\.(?:md|json)|lib\/(?:document-content-trust|embedder-adapter|embedder-adapter-cloudflare|embedder-adapter-runpod|reranker-adapter|reranker-adapter-cloudflare|reranker-adapter-runpod|retrieval-profile|retrieval-runtime-config|retrieval-registry-cutover|retrieval-model-provider-governance|prompt-injection)(?:\.test)?\.ts|scripts\/retrieval-health\.mjs)|quarantine-sidecar\/foundation-retrieval-gateway\/[A-Za-z0-9_./-]+)$/,
    { unitFiles: ['lib/document-content-trust.test.ts', 'lib/embedder-adapter-cloudflare.test.ts',
      'lib/reranker-adapter-cloudflare.test.ts', 'lib/retrieval-registry-cutover.test.ts',
      'lib/retrieval-runtime-config.test.ts', 'lib/prompt-injection.test.ts'] }),
  // Self-hosted RunPod Flash retrieval runtime (retrieval-runtime/): the Python service, its README and its
  // stdlib smoke suite (`python retrieval-runtime/test_main.py`, not a Vitest lane). The directory existed
  // before this owner; PR #474 is the first change since the verified baseline and maps all three exact
  // paths, with no browser, database, worker or build lane and never nativeReuse.
  affectedGroup('retrieval-runtime', /^retrieval-runtime\/(?:README\.md|main\.py|test_main\.py)$/, { unitFiles: [] }),
  // 2026-12-31 unused RunPod removal: the smoke script, the two synthetic-qualification policies and their suites are
  // deleted endpoints and stay owned here so the deletion is a mapped change. The shadow-rollout seed and the Korean
  // pipeline smoke changed with the retrieval env. Exact paths, never nativeReuse.
  affectedGroup('runpod-retirement',
    /^(?:nextjs\/(?:scripts\/(?:runpod-retrieval-smoke\.mjs|router\/seed-shadow-rollout(?:\.test)?\.mjs)|lib\/(?:ocr-release-qualification|retrieval-pipeline-korean-smoke)\.test\.ts)|shared\/(?:ocrReleaseQualification|runpodSyntheticQualification)\.ts|server\/foundation\/runpodSyntheticQualification\.test\.ts)$/,
    { unitFiles: ['lib/legal-terms-consistency.test.ts', 'lib/retrieval-pipeline-korean-smoke.test.ts', 'lib/retrieval-runtime-config.test.ts'],
      externalChecks: { 'scripts/router/seed-shadow-rollout.test.mjs': CI_NEXTJS_VITEST_CLAIM } }),
  // The directory lens reuses the unchanged navigation helper; only this exact source dependency joins lifecycle checks.
  // app/workspace-no1.css is the workspace shell's global sheet (scoped to .one-path-workspace), the twin of the shell module
  // app/workspace/workspace-ultimate.module.css already owned here; it joins by exact path (direction C, PR #183).
  // lib/workspace-existing-compile.test.ts joins by exact path and runs here: it pins the compile notice sentence that now lives in
  // lib/workspace-failure-copy.ts (WO-ENT-UX-1). It stays in the large-source-intake-copy unitFiles too.
  // lib/workspace-switch.ts, its suite and components/workspace-switch-notice.tsx join by exact path: the 404 "switch workspace" offer
  // the page renders, which reuses failureSentence from lib/workspace-failure-copy.ts. Selecting it adds no unit file to the pinned lifecycle list.
  affectedGroup('workspace-lifecycle',/^nextjs\/(?:app\/workspace\/.+|app\/workspace-no1\.css|components\/(?:world-studio-ultimate|world-directory-tree|world-ontology-viewer|world-graph-canvas|workspace-ultimate-shell)(?:\.module\.css|\.tsx)|components\/workspace-switch-notice\.tsx|components\/world-visual\/.+|lib\/(?:visual-world-model|world-graph-layout|workspace-failure-copy|workspace-switch|world-directory-and-ontology)(?:\.test)?\.ts|lib\/workspace-existing-compile\.test\.ts|lib\/world-explorer-navigation\.ts|e2e\/world-lifecycle\.spec\.ts)$/,
    { unitFiles: ['lib/world-directory-and-ontology.test.ts', 'lib/visual-world-model.test.ts', 'lib/world-graph-layout.test.ts', 'lib/workspace-failure-copy.test.ts', 'lib/workspace-existing-compile.test.ts'], browserFiles: ['e2e/world-lifecycle.spec.ts'], nativeReuse: true }),
  // PR #579: the suite that holds the /api HTML payload contract (example-response Copy buttons mount on open).
  affectedGroup('api-reference-payload', /^nextjs\/lib\/api-reference-payload\.test\.ts$/,
    { unitFiles: ['lib/api-reference-payload.test.ts'] }),
  // V36 UI (W36-12 / W36-22, PR #294): the imported screens keep their own group under components/v36 and lib/v36 — the route map
  // and truth labels, the ontology question card, the evidence preview reasons. Unit-only: the World Studio browser suite these
  // components sit in is already selected by workspace-lifecycle on the same change, so this owner adds no browser, database,
  // worker or build lane. Product UI on existing surfaces, so nativeReuse stays on and no fresh native run is claimed.
  affectedGroup('v36-ui', /^nextjs\/(?:components|lib)\/v36\/.+$/,
    { unitFiles: ['lib/v36/route-map.test.ts', 'lib/v36/truth-label.test.ts', 'lib/v36/world-gaps.test.ts'], nativeReuse: true }),
  // W36-11 server side (PR #301): the three compile-plan routes, the two ontology question routes and the agent-facing
  // workflow tools. The contract modules under lib/v36 stay owned by v36-ui; this owner adds only the paths that group
  // does not match, plus the suites that exercise the new routes and tools (they live in lib/v36 so the shared Vitest
  // include admits them, and they import the route handlers by their app path). No browser, database, worker or build
  // lane here: none of these routes or tools is reachable while its flag is off. The schema moved from the docs draft
  // to supabase/migrations/20261208090000_v36_workflow_plans_and_ontology.sql (W36-11 activation), so it and its pgTAP
  // file belong to the database-contract group: the full rehearsal runs that fixture, while the affected lane keeps its
  // own five program fixtures (DATABASE_CONTRACT_DATABASE_TESTS), which this activation does not extend.
  // Product API behavior, so never nativeReuse.
  affectedGroup('w36-11-workflow-server',
    /^(?:nextjs\/app\/api\/v1\/(?:compile-plans|ontology\/questions)(?:\/[^/]+)*\/route(?:\.test)?\.ts|nextjs\/lib\/agent-mcp-tools-workflow-v36(?:\.test)?\.ts|nextjs\/lib\/compile-admission\.ts)$/,
    { unitFiles: ['lib/v36/compile-plan.test.ts', 'lib/v36/compile-plan-receipt.test.ts', 'lib/v36/compile-routes.test.ts',
      'lib/v36/compile-plan-store.test.ts', 'lib/v36/compile-plan-route.test.ts', 'lib/v36/compile-plan-approve-route.test.ts',
      'lib/v36/compile-plan-compile-route.test.ts', 'lib/v36/ontology-question-route.test.ts', 'lib/v36/ontology-answer-route.test.ts',
      'lib/agent-mcp-tools-workflow-v36.test.ts'] }),
  // W36-12 approval screen (PR #307): the one screen that reads a plan back before a person approves it, and the browser spec that
  // drives it. The route it calls (app/api/v1/compile-plans/[digest]/route.ts) is owned by w36-11-workflow-server, the page under
  // app/workspace by workspace-lifecycle, and the ontology card by v36-ui on the same change; this owner adds only the three paths
  // none of them matches, plus the two suites that hold the screen's own reads. Product UI, so never nativeReuse.
  affectedGroup('w36-12-approval-ui',
    /^nextjs\/(?:components\/compile-plan-approval(?:\.module\.css|\.tsx)|e2e\/compile-plan-approval\.spec\.ts)$/,
    { unitFiles: ['lib/v36/compile-plan-read-route.test.ts', 'lib/v36/compile-plan-approve-route.test.ts'],
      browserFiles: ['e2e/compile-plan-approval.spec.ts'] }),
  // Review clearance (owner decision 2026-12-10, ADR-0011 "Amendment 2026-12-10"): the nine new nextjs paths that let a person clear a
  // contradiction-family review reason, one reason at a time, on one exact candidate digest -- the pure gate (lib/review-clearance.ts),
  // its store, the review-clearance route, the client hook and panel, and their four suites. The paths this change edits are already
  // owned: the promote and ask routes by grounded-ask / world-lifecycle, app/workspace/page.tsx by workspace-lifecycle, the copy by
  // workspace-plain-language, lib/api-error-codes.ts by api-error-contract, and the migration, its rollback draft and its pgTAP fixture
  // (supabase/migrations/20261210090000_foundation_review_clearances.sql, supabase/drafts/rollback-20261210090000-..., supabase/tests/
  // foundation_review_clearances.sql) by database-contract, whose full rehearsal executes the fixture. This owner adds the suites that hold
  // the rule at each consumer (promote, rollback, the active-World read, the free evaluation's attempt count) and the world-lifecycle
  // browser spec that drives the Activate screen. It does not extend the affected lane's five program database fixtures.
  // Product API and UI behavior, so never nativeReuse.
  affectedGroup('review-clearance',
    /^nextjs\/(?:app\/api\/collections\/\[id\]\/review-clearance\/route\.ts|components\/review-clearance-panel\.tsx|lib\/(?:review-clearance(?:-store|-migration\.test|-routes\.test|-ui\.test|\.test)?|use-review-clearance)\.ts)$/,
    { unitFiles: ['lib/review-clearance.test.ts', 'lib/review-clearance-routes.test.ts', 'lib/review-clearance-ui.test.ts', 'lib/review-clearance-migration.test.ts',
      'lib/world-promotion-current-source.test.ts', 'lib/world-rollback-source-access.test.ts', 'lib/self-service-trial-compile-capacity.test.ts',
      'lib/collection-download.test.ts', 'lib/workspace-failure-copy.test.ts', 'lib/plain-language.test.ts', 'lib/v36/world-gaps.test.ts', 'lib/api-error-codes.test.ts'],
      browserFiles: ['e2e/world-lifecycle.spec.ts'] }),
  // s56 SEO: /llms-full.txt and the two suites that hold both llms files (llms.txt itself stays with the public-marketing owner).
  // Public copy, so never nativeReuse. The served-200 spec runs in the product-qa job's 1440 project.
  affectedGroup('llms-full', /^nextjs\/(?:public\/llms-full\.txt|lib\/llms-txt\.test\.ts|e2e\/llms-txt\.spec\.ts)$/,
    { unitFiles: ['lib/llms-txt.test.ts', 'lib/public-plan-names.test.ts'], externalChecks: { 'e2e/llms-txt.spec.ts': productQaClaim('1440') } }),
  // s56 (PR #733): the source-page copy record, with the suites that read it for claims, Korean terms and the proof sample.
  // Public copy, so never nativeReuse.
  affectedGroup('proof-copy', /^nextjs\/lib\/proof-copy\.ts$/,
    { unitFiles: ['lib/copy-trust-guard.test.ts', 'lib/ko-terms.test.ts', 'lib/solution-proof-sample.test.ts'] }),
  // W01 (PR #582): the /login?next= destination allow-list and its suite. Auth redirect behavior, so never nativeReuse.
  affectedGroup('login-next', /^nextjs\/lib\/login-next(?:\.test)?\.ts$/,
    { unitFiles: ['lib/login-next.test.ts', 'lib/recipe-intent.test.ts'] }),
  // Home's two bands under the hero (the film slot and the four-step pipeline) and the /compare page (PR #315). Every
  // sibling these touch is already owned: home.tsx, nav, routes and route-templates by the V34 shell owners, next.config.mjs, llms.txt,
  // guide-content and marketing-analytics by theirs. This owner adds only the paths none of them matches, with the three new
  // suites that read them and the width spec that lays the bands and /compare out. The home film's files (the v13.9.2 28-second
  // hero loop and its poster, the 89-second full film in public/film, and the archived cuts) are owned here by exact name. Product UI, so never nativeReuse.
  // s56: /compare's benchmark figures (lib/compare-benchmarks) and their suite join by exact name,
  // as does the phrase guard that carries the table's one exemption.
  affectedGroup('v34-home-bands-compare',
    /^nextjs\/(?:app\/compare\/(?:opengraph-image|page)\.tsx|components\/v34\/routes\/compare\/(?:compare-content\.ts|compare\.module\.css|compare\.tsx)|components\/v34\/routes\/home\/(?:film-player|film-slot|pipeline)\.(?:module\.css|tsx)|e2e\/home-bands\.spec\.ts|lib\/compare-benchmarks(?:\.test)?\.ts|lib\/prohibited-phrases\.test\.ts|lib\/v34\/(?:film-quiet-proof(?:\.test)?|home-bands\.test|pipeline|routes-compare\.test)\.ts|public\/media\/(?:README\.md|quiet-proof-16x9(?:-poster\.jpg|\.en\.vtt|\.mp4)|tavonel-hero-loop-v13-9-2-28s-en\.mp4|tavonel-hero-loop-v13-9-2-poster\.jpg)|public\/film\/tavonel-brand-film-v13-9-2-en\.mp4)$/, 
    { unitFiles: ['lib/compare-benchmarks.test.ts', 'lib/prohibited-phrases.test.ts', 'lib/v34/film-quiet-proof.test.ts', 'lib/v34/home-bands.test.ts', 'lib/v34/routes-compare.test.ts'],
      browserFiles: ['e2e/home-bands.spec.ts'] }),
  // Grounded Ask: exactly eight paths. Overlaps acl on ask-route-limits.test.ts and workspace-lifecycle on app/workspace/page.tsx;
  // both keep their own selections. Product Ask behavior, so never nativeReuse: any match requires the fresh native run.
  // Pricing price/KQU comparison chart (PR #585): component, sheet and its suite. Product UI, so never nativeReuse.
  affectedGroup('pricing-plan-compare',
    /^nextjs\/(?:components\/pricing-plan-compare\.(?:module\.css|tsx)|lib\/pricing-plan-compare\.test\.ts)$/,
    { unitFiles: ['lib/pricing-plan-compare.test.ts', 'lib/pricing-plan-overview.test.ts'] }),
  affectedGroup('grounded-ask', /^nextjs\/(?:app\/workspace\/page\.tsx|lib\/(?:grounded-ask(?:-packet)?\.test|grounded-ask|workspace-ask-copy(?:\.test)?|context-packet\.test|ask-route-limits\.test)\.ts)$/,
    { unitFiles: ['lib/grounded-ask.test.ts', 'lib/grounded-ask-packet.test.ts', 'lib/context-packet.test.ts', 'lib/ask-route-limits.test.ts', 'lib/workspace-ask-copy.test.ts'] }),
  // Ordinary Explore answer: exactly eleven paths (evidence-act and technical-details joined 2026-12-13 for E11/E8; explore-story/explore-sample already read both). Product UI, so never nativeReuse; its one browser suite runs only in project 1440
  // of the shared map. Separate from the historical 424 Explore repair report, which keeps its own planExploreRepairBrowserRuns.
  affectedGroup('explore-answer', /^nextjs\/(?:lib\/explore-(?:(?:sample|story)(?:\.test)?|entry-proof\.test)\.ts|components\/explore\/(?:ask-overlay|evidence-act|evidence-workbench(?:\.test)?|technical-details)\.tsx|e2e\/explore\.spec\.ts)$/,
    { unitFiles: ['lib/explore-entry-proof.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/visual-world-model.test.ts', 'components/explore/evidence-workbench.test.tsx'], browserFiles: ['e2e/explore.spec.ts'] }),
  // Explore stage redesign (2026-12-19): the four newly split Explore stage components (diff bar, MCP packet viewer,
  // globe layer, world act). They reuse the same five ordinary Explore suites and the one 1440 browser spec; product
  // UI, so never nativeReuse. Kept separate from the exact eleven-path ordinary Explore owner pinned by the CI contracts.
  affectedGroup('explore-redesign-stage', /^nextjs\/components\/explore\/(?:change-diff-bar|mcp-packet-viewer|world-act|world-globe-layer)\.tsx$/,
    { unitFiles: ['lib/explore-entry-proof.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/visual-world-model.test.ts', 'components/explore/evidence-workbench.test.tsx'], browserFiles: ['e2e/explore.spec.ts'] }),
  // Explore evidence restoration (PR #586, E01-E03): the region choice module and its restoration suite, run with
  // the ordinary Explore suites and the browser lookbehind guard. Product UI, so never nativeReuse.
  affectedGroup('explore-evidence-restoration',
    /^nextjs\/lib\/(?:explore-entry-proof|explore-evidence-restoration\.test)\.ts$/,
    { unitFiles: ['lib/explore-entry-proof.test.ts', 'lib/explore-evidence-restoration.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/solution-proof-sample.test.ts', 'lib/source-page-rasters.test.ts', 'lib/v34/walkthrough.test.ts'], browserFiles: ['e2e/explore.spec.ts'] }),
  // Source-page highlight geometry (PR #619): the public-sample rectangle helpers and their suite, which also
  // pins the selection frame in the viewer's module sheet. Product UI, so never nativeReuse.
  affectedGroup('source-page-geometry', /^nextjs\/lib\/source-page-geometry(?:\.test)?\.ts$/,
    { unitFiles: ['lib/source-page-geometry.test.ts', 'lib/source-page-rasters.test.ts'], browserFiles: ['e2e/explore.spec.ts'] }),
  // World act ambient motion (2026-12-20): the idle/tab/modal guard for the globe and edge-packet
  // loops, its hook, its suite and the one 1440 browser spec that counts the browser's running
  // animations. Product UI, so never nativeReuse.
  affectedGroup('explore-ambient-motion',
    /^nextjs\/(?:lib\/ambient-motion(?:\.test)?\.ts|components\/explore\/use-ambient-motion\.ts|e2e\/world-ambient-motion\.spec\.ts)$/,
    { unitFiles: ['lib/ambient-motion.test.ts', 'lib/explore-entry-proof.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/visual-world-model.test.ts', 'components/explore/evidence-workbench.test.tsx'],
      browserFiles: ['e2e/world-ambient-motion.spec.ts'] }),
  // Explore shared selection store (2026-12-21): the pure selection contract (query parsing, URL writing,
  // preview id), its suite, the client store and view switch that share one selection across Globe, Graph
  // and Table, and the parallel view that reads it. Same five ordinary Explore suites and the one 1440
  // browser spec; product UI, so never nativeReuse.
  affectedGroup('explore-shared-store',
    /^nextjs\/(?:lib\/explore-selection(?:\.test)?\.ts|components\/explore\/(?:parallel-view|selection-store|view-switch)\.tsx)$/,
    { unitFiles: ['lib/explore-selection.test.ts', 'lib/explore-entry-proof.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/visual-world-model.test.ts', 'components/explore/evidence-workbench.test.tsx'],
      browserFiles: ['e2e/explore.spec.ts'] }),
  // Explore touch-targets spec (2026-12-20): the 44px mobile touch floor and the World field pager staying focused
  // and clear of the sticky header. Product QA's product-qa-shard step runs every width project with no file filter,
  // so the spec is that job's claim at 390, where both cases run; Repair has no reviewed project row for it.
  affectedGroup('explore-touch-targets', /^nextjs\/e2e\/explore-touch-targets\.spec\.ts$/,
    { externalChecks: { 'e2e/explore-touch-targets.spec.ts': productQaClaim('390') } }),
  // Explore MCP dialog focus (2026-12-20): the recorded MCP dialog's Tab trap and focus return. Product QA's
  // product-qa-shard step runs every width project with no file filter, so the spec is that job's claim at 1440.
  // Repair has no reviewed project row for this spec and names none; nothing else in it is owned here.
  affectedGroup('explore-mcp-focus', /^nextjs\/e2e\/explore-mcp-focus\.spec\.ts$/,
    { externalChecks: { 'e2e/explore-mcp-focus.spec.ts': productQaClaim('1440') } }),
  // The original-source proof path (the PDF page and highlighted region behind a sample answer). Product QA's width
  // projects run it with no file filter, so it is that job's claim at 1440; Repair has no reviewed project row for it.
  affectedGroup('explore-original-source-spec', /^nextjs\/e2e\/original-source\.spec\.ts$/,
    { externalChecks: { 'e2e/original-source.spec.ts': productQaClaim('1440') } }),
  // Workspace More panel rows (2026-12-21): the "Tools and settings" rows stay one left-aligned line below 1280px.
  // The Product QA width projects run the spec with no file filter, so it is that job's claim at 1440 (it runs at all seven widths
  // and reduced motion); Repair has no reviewed project row for it and names none. The unit suite pins the CSS rule and runs in Vitest.
  affectedGroup('workspace-more-panel-rows-spec', /^nextjs\/e2e\/workspace-more-panel-rows\.spec\.ts$/,
    { externalChecks: { 'e2e/workspace-more-panel-rows.spec.ts': productQaClaim('1440') } }),
  affectedGroup('workspace-more-panel-rows-unit', /^nextjs\/lib\/workspace-more-panel-rows\.test\.ts$/,
    { unitFiles: ['lib/workspace-more-panel-rows.test.ts'] }),
  affectedGroup('explore-sample-labels', /^nextjs\/lib\/explore-sample-labels\.test\.ts$/,
    { unitFiles: ['lib/explore-sample-labels.test.ts'] }),
  // Guided Proof Journey (2026-12-09, the 3-minute no-account path in §8-7): exactly the rail's
  // component, its stylesheet, the copy and recorded-exchange module, and the one suite written with
  // them. That suite is `lib/*.test.ts` on purpose -- it renders the rail with `createElement` rather
  // than JSX, so the Repair selector's own unit rule (`lib/**/*.test.ts`, or a path registered by
  // hand in run-repair-check.mjs) admits it without widening that hand-kept list. Ordinary public
  // UI, so never nativeReuse. The rail adds no act of its own -- each step calls the opener the
  // stage already had -- so its browser evidence is `e2e/explore.spec.ts`, which the two Explore
  // owners above already select; this owner takes no browser row and no reviewed project width.
  affectedGroup('explore-proof-journey', /^nextjs\/(?:components\/explore\/proof-journey(?:\.module\.css|\.tsx)|lib\/explore-proof-journey(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/explore-proof-journey.test.ts'] }),
  // Masterplan v2 §0-2 #2 and #4 (2026-12-10): the pre-payment file check on /pricing and the
  // cohort report behind the activation numbers. Public product UI plus one read-only operator
  // CLI, so never nativeReuse. The check adds no route and reuses the workspace preflight's
  // planner (`lib/intake/split-plan.ts`) and reader (`lib/page-count.ts`), whose own owners keep
  // their suites; this owner takes the new files and the suites that hold them.
  affectedGroup('launch-v2-fit-and-cohorts',
    /^nextjs\/(?:components\/source-fit-check\.tsx|lib\/(?:source-fit(?:\.test)?\.ts|activation-cohorts-(?:source|report)(?:\.test)?\.ts)|scripts\/activation-cohort-report\.mjs)$/,
    { unitFiles: ['lib/source-fit.test.ts', 'lib/activation-cohorts-source.test.ts', 'lib/activation-cohorts-report.test.ts', 'lib/activation-cohorts.test.ts', 'lib/intake/measured-counts.test.ts', 'lib/funnel-events.test.ts', 'lib/plan-limit-fit.test.ts'] }),
  // Core V2 relation predicates (ai-knowledge-compiler#193, 2026-12-10): `supplies` / `purchases_from` join `mentions` in the
  // projection allowlist, and the graph legend and table say them in words. Every other path this change touches already has an owner
  // (core-runtime-v2, collection-compiler/-patch, compiler-contract, docs-content, product-claims-sync, world-graph-canvas); the one
  // unmapped endpoint is the renderer-side test of the same predicates. No schema or route changes, so no database lane and no
  // nativeReuse. The owner names the suites that hold the predicate set so a change to it runs all of them together.
  affectedGroup('core-relation-predicates', /^nextjs\/lib\/world-read-model-core-v2\.test\.ts$/,
    { unitFiles: ['lib/core-runtime-v2.test.ts', 'lib/world-read-model-core-v2.test.ts', 'lib/world-graph-layout.test.ts', 'lib/collection-patch.test.ts', 'lib/collection-compiler.test.ts', 'lib/compiler-contract.test.ts', 'lib/product-claims-sync.test.ts', 'lib/docs-content.test.ts'] }),
  // 10-K large-world fixes: retrieval-units.ts (unit split) and the world-read-model label clip had no owner for their own suites; every other path of the change is already owned. No route or schema change, so no browser or database lane.
  affectedGroup('retrieval-units-world-read', /^nextjs\/lib\/(?:retrieval-units(?:\.test)?|world-read-model\.test)\.ts$/,
    { unitFiles: ['lib/retrieval-store.test.ts', 'lib/retrieval-units.test.ts', 'lib/world-read-model.test.ts'] }),
  // Mail-order registration row (ops-gaps follow-up): the operator record, its disclosure component and its suite had no owner; company.tsx is owned elsewhere. No route or schema change, so no browser or database lane.
  affectedGroup('legal-operator-disclosure', /^nextjs\/(?:lib\/legal-operator(?:\.test)?\.ts|components\/legal-operator-disclosure\.tsx)$/,
    { unitFiles: ['lib/legal-operator.test.ts', 'lib/legal-terms-consistency.test.ts'] }),
  // File intake (founder ask 2026-10-27): the shared drop reader and the first-screen upload entries' end-to-end spec.
  // Product intake behaviour, so never nativeReuse; the spec runs in 1440 and 390 (run-repair-check).
  // Workspace first use (design C round 3, PR #194): the empty-workspace and first-review spec owns itself, with the onboarding
  // copy suite it asserts against. Product UI, so never nativeReuse; the spec runs in 1440 and 390 (run-repair-check).
  affectedGroup('workspace-first-use', /^nextjs\/e2e\/workspace-first-use\.spec\.ts$/,
    { unitFiles: ['lib/workspace-onboarding.test.ts'], browserFiles: ['e2e/workspace-first-use.spec.ts'] }),
  // UI-D (workspace plain language, audit D-02..D-09 and D-18): the one module that turns engine codes, ids, scopes and events into
  // customer sentences, the document-name fallback, the pinned date formatters and the compile-stage label, with the suites that hold them.
  // Unit-only: no browser, database, worker or build lane. Product UI, so never nativeReuse.
  affectedGroup('workspace-plain-language', /^nextjs\/lib\/(?:compile-stage-view|document-names|format|plain-language)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/plain-language.test.ts', 'lib/document-names.test.ts', 'lib/compile-stage-view.test.ts', 'lib/workspace-onboarding.test.ts', 'lib/review-queue.test.ts'] }),
  // UI-C (the V34 blueprint mark replaced LOCUS) and the 2026-12-12 page seal that replaces the tile: the one geometry file, the component and the two
  // renderers that draw from it (apple icon, share cards), the manifest and every raster the build script derives from it (32/128/192/512/1024 PNG,
  // the ICO and the SVG), including the retired blueprint-v34 and locus-v2 files this change deletes. The suites that hold them: brand-marks pins the
  // geometry, the derived assets, the chrome colours and the single favicon source; og-card-frame renders a real card; retained-shell renders the
  // header and footer that carry the mark. Unit-only: no browser, database, worker or build lane (brand:verify runs in `pnpm check`). Product UI, so
  // never nativeReuse.
  affectedGroup('brand-mark', /^nextjs\/(?:app\/(?:apple-icon\.tsx|manifest\.ts)|components\/logomark\.tsx|lib\/(?:brand-mark\.json|brand-marks\.test\.ts|og-card\.tsx)|public\/(?:favicon\.ico|icon\.svg|brand\/(?:(?:page-seal-v22|blueprint-v34)(?:-(?:32|128|192|512|1024)\.png|\.ico|\.svg)|locus-v2(?:-32\.png|\.ico|\.svg)))|scripts\/build-brand-assets\.mjs)$/,
    { unitFiles: ['lib/brand-marks.test.ts', 'lib/og-card-frame.test.ts', 'lib/v34/retained-shell.test.ts'] }),
  // UI-E (the five V34 blueprint concept photographs): the committed webp files and their manifest, the one component that places them and its
  // stylesheet, and the suite that holds the files to the manifest hashes and each route body to its photograph. Unit-only: no browser,
  // database, worker or build lane. Product UI, so never nativeReuse.
  affectedGroup('blueprint-art', /^nextjs\/(?:public\/art\/(?:MANIFEST\.json|(?:personal|creators|realestate|research|trading)(?:-960)?\.webp)|components\/v34\/ui\/photo-section\.(?:tsx|module\.css)|lib\/v34\/blueprint-art\.test\.ts)$/,
    { unitFiles: ['lib/v34/blueprint-art.test.ts'] }),
  // WO-CN-00 (Connect contracts): the three import-free modules every later Connect work order imports (types and the tool table,
  // error codes with a message and a next action, fixed consent sentences) and the three suites that hold them. Unit-only: no browser,
  // database, worker or build lane. Tier A copy (consent), so never nativeReuse.
  affectedGroup('connect-contracts', /^nextjs\/lib\/connect\/(?:contracts|error-codes|consent|consent-facts)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/connect/contracts.test.ts', 'lib/connect/error-codes.test.ts', 'lib/connect/consent.test.ts'] }),
  // The files a consent sentence is bound to (lib/connect/consent-facts.ts cites each by file and line) and the validator the neutral
  // quote name is checked against. A change to any of them re-runs the guard that reads the cited lines. Unit-only, never nativeReuse.
  affectedGroup('connect-consent-sources', /^(?:docs\/adr\/0013-connect-world-lifecycle\.md|shared\/qualifiedDocumentInputs\.ts|nextjs\/(?:app\/(?:privacy|subprocessors)\/page\.tsx|app\/api\/v1\/uploads\/quote\/route\.ts|lib\/intake-approval\.ts|public\/policy\/TAVONEL_PROCESSING_ADDENDUM_2026-09-30\.md))$/,
    { unitFiles: ['lib/connect/consent.test.ts', 'lib/connect/contracts.test.ts'] }),
  // WO-CN-01 (World Package v1): the pure validator (shape, paths, zip container, signature, status rules), its failure codes, the JSON Schema
  // and the committed golden manifests, with the three suites that hold them. The superset suite runs the published verifiers as child
  // processes on a real compiled export. Unit-only: no browser, database, worker or build lane. Never nativeReuse.
  affectedGroup('world-package', /^nextjs\/lib\/world-package\/(?:(?:failure-codes|manifest|paths|types|validate|zip)(?:\.test)?\.ts|manifest\.v1\.schema\.json|fixtures\/(?:build\.ts|world-package\.(?:full|catalog|local)\.example\.json))$/,
    { unitFiles: ['lib/world-package/failure-codes.test.ts', 'lib/world-package/manifest.test.ts', 'lib/world-package/validate.test.ts'] }),
  affectedGroup('file-intake', /^nextjs\/(?:lib\/workspace-intake(?:\.test)?\.ts|e2e\/upload-entry\.spec\.ts)$/,
    { unitFiles: ['lib/workspace-intake.test.ts'], browserFiles: ['e2e/upload-entry.spec.ts'] }),
  // INTAKE-LIMITS: the pure split planner (what happens to each selected file, with part lineage and original-page offsets). Wired to no screen,
  // route or worker yet, so unit-only. Its test imports operations-p0 and the intake ceiling to hold the client's restated policy to the server's.
  affectedGroup('intake-split-plan', /^nextjs\/lib\/intake\/split-plan(?:\.test)?\.ts$/,
    { unitFiles: ['lib/intake/split-plan.test.ts', 'lib/operations-p0.test.ts', 'lib/intake-ceiling-cross-tree.test.ts'] }),
  // INTAKE-1: the pre-upload inventory view model, the one limits-wording scan, and the inventory e2e. The workspace page, compile-limits and
  // workspace-onboarding are mapped by their own groups; this one owns only the files INTAKE-1 added, and selects the suites that read them.
  affectedGroup('intake-inventory', /^nextjs\/(?:lib\/intake\/(?:inventory|limits-wording|measured-counts)(?:\.test)?\.ts|e2e\/intake-inventory\.spec\.ts)$/,
    { unitFiles: ['lib/intake/inventory.test.ts', 'lib/intake/limits-wording.test.ts', 'lib/intake/measured-counts.test.ts', 'lib/intake/split-plan.test.ts', 'lib/compile-limits.test.ts', 'lib/workspace-onboarding.test.ts'], browserFiles: ['e2e/intake-inventory.spec.ts'] }),
  // WO-LI-1 (large intake, phase 1): server-side page counting, plan, quote and the run skeleton, all behind TAVONEL_LARGE_INTAKE_PLAN_ENABLED
  // (default OFF). Unit-only: the three /api/intake routes are thin wrappers over handlers.ts, which the suites below drive with injected
  // dependencies; route-classification pins each route file; the split-plan and operations-p0 suites hold the shared planner to the policy.
  // lib/r2-presign.ts gained two read-only exports for the ranged reader (additive: no existing export changed), so its own suite runs with the group.
  affectedGroup('large-intake', /^nextjs\/(?:lib\/r2-presign\.ts|lib\/large-intake\/[a-z-]+(?:\.test)?\.ts|app\/api\/intake\/(?:plan|runs|runs\/\[id\])\/route\.ts)$/,
    { unitFiles: ['lib/large-intake/handlers.test.ts', 'lib/large-intake/pdf-probe.test.ts', 'lib/large-intake/pdf-probe-hostile.test.ts', 'lib/large-intake/pdf-probe-differential.test.ts', 'lib/large-intake/plan.test.ts', 'lib/large-intake/quote.test.ts',
      'lib/large-intake/run-state.test.ts', 'lib/large-intake/store-and-reader.test.ts', 'lib/large-intake/sql-files.test.ts', 'lib/large-intake/upload-limits.test.ts',
      'lib/route-classification.test.ts', 'lib/intake/split-plan.test.ts', 'lib/r2-presign.test.ts'] }),
  // WO-LI-6 (large intake, durable corpus run): the batch worker, its HTTP side (pause, resume, advance, the progress block on the two LI-1 run routes),
  // the progress copy and panel, behind TAVONEL_LARGE_INTAKE_RUN_WORKER (default OFF). Unit-only here: the migration's proof is its pgTAP file, run by the
  // hosted DB rehearsal, and no browser spec is added (the panel is not mounted on a page yet). handlers.test.ts and run-state.test.ts hold LI-1's side of the
  // same files; sql-files.test.ts lexes the new SQL; route-classification pins the note on the run route.
  affectedGroup('large-intake-run', /^nextjs\/(?:lib\/large-intake\/(?:run-worker[a-z-]*|run-progress-copy|run-progress-panel)(?:\.test)?\.ts|components\/large-intake\/run-progress-panel\.(?:tsx|module\.css))$/,
    { unitFiles: ['lib/large-intake/run-worker.test.ts', 'lib/large-intake/run-worker-handlers.test.ts', 'lib/large-intake/run-progress-panel.test.ts', 'lib/large-intake/handlers.test.ts',
      'lib/large-intake/run-state.test.ts', 'lib/large-intake/sql-files.test.ts', 'lib/route-classification.test.ts'] }),
  // WO-LI-2 phase A: the splitter service skeleton and parts.ts. The three nextjs paths are also matched by the wide `large-intake` owner above
  // (its [a-z-]+ pattern), so each carries both groups; this owner adds the suites that hold the service's constants to the TypeScript trees.
  affectedGroup('large-intake-split', new RegExp(`^(?:${exactPathAlternation([...LARGE_INTAKE_SPLIT_SERVICE_PATHS, ...LARGE_INTAKE_SPLIT_NEXTJS_PATHS])})$`),
    { unitFiles: [...LARGE_INTAKE_SPLIT_UNIT_FILES] }),
  // Ordinary Home landing: the thirty exact paths above select ten direct suites and one browser suite, which runs only in
  // projects 1440, 390, 360 and reduced-motion of the shared map.
  affectedGroup('home-landing', new RegExp(`^nextjs/(?:${HOME_AFFECTED_PATHS.map(path => path.replaceAll('.', '\\.')).join('|')})$`),
    { unitFiles: HOME_AFFECTED_UNIT_FILES, browserFiles: [HOME_AFFECTED_BROWSER_FILE] }),
  affectedGroup('home-reader-heading-css', new RegExp(`^nextjs/(?:${exactPathAlternation(HOME_READER_HEADING_CSS_AFFECTED_PATHS)})$`),
    { unitFiles: HOME_READER_HEADING_CSS_AFFECTED_UNIT_FILES }),
  // Recipe continuation: the seven exact paths above select seven direct suites and two browser suites; the continuation spec
  // runs in 1440, 390, 360 and reduced-motion and login-capability only in 1440 of the shared map.
  affectedGroup('recipe-continuation', new RegExp(`^nextjs/(?:${exactPathAlternation(RECIPE_CONTINUATION_AFFECTED_PATHS)})$`),
    { unitFiles: RECIPE_CONTINUATION_AFFECTED_UNIT_FILES, browserFiles: RECIPE_CONTINUATION_AFFECTED_BROWSER_FILES }),
  // The email door on /login (TAVONEL_EMAIL_SIGN_IN, default off): the switch and the three sentences the form can say, with the
  // one suite that holds both. Unit-only -- the sign-in capability spec that asserts the control is absent while the switch is
  // closed belongs to the recipe-continuation owner, which owns the page the control renders on; this owner adds no browser lane.
  affectedGroup('email-sign-in', /^nextjs\/lib\/email-sign-in(?:\.test)?\.ts$/, { unitFiles: ['lib/email-sign-in.test.ts'] }),
  // S56 G1 (PR1a): the canonical selection of answered ontology questions and its direct suite. Pure, unwired product code:
  // unit-only, no browser, database, worker or build lane. Never nativeReuse.
  affectedGroup('compile-user-assertions', /^nextjs\/lib\/compile-user-assertions(?:\.test)?\.ts$/, { unitFiles: ['lib/compile-user-assertions.test.ts'] }),
  // Source agent: the six exact paths above select two direct suites only; no browser, database, worker or build lane.
  affectedGroup('source-agent', new RegExp(`^nextjs/(?:${exactPathAlternation(SOURCE_AGENT_AFFECTED_PATHS)})$`),
    { unitFiles: SOURCE_AGENT_AFFECTED_UNIT_FILES }),
  // Connect bridge local engine (WO-CN-03) and bridge-lite (WO-CN-24: quote.py and transfer.py, pinned by sha256 inside tavonel-bridge.py): the
  // Python files and their Python suites. No Vitest, browser, database, worker or build lane;
  // the suite is stdlib unittest (py -3.13 -m unittest discover -s nextjs/bridge/tests). Product code, so never nativeReuse.
  affectedGroup('connect-bridge', /^nextjs\/bridge\/(?:tavonel-bridge\.py|quote\.py|transfer\.py|tests\/test_bridge\.py|tests\/test_bridge_lite\.py|tests\/test_bridge_cancel\.py|tests\/test_bridge_hardening\.py|RELEASE_NOTES\.md)$/, { unitFiles: [] }),
  // WO-CN-17 (catalog entitlements and read-only mounts, flag TAVONEL_CATALOG_MOUNTS_ENABLED off by default): the two libraries, the shared
  // route helper, the three routes, the race harness and the two suites. The SQL (migration, reset extension, rollback drafts, pgTAP) is the
  // database-contract owner's. Unit-only: no browser, worker or build lane. Tenant and commercial-right code, so never nativeReuse.
  affectedGroup('world-entitlements', /^nextjs\/(?:lib\/(?:world-entitlements|world-mounts)(?:\.test)?\.ts|lib\/world-entitlements-(?:http\.ts|routes\.test\.ts)|app\/api\/v1\/entitlements\/(?:mounts\/(?:\[id\]\/)?)?route\.ts|scripts\/db\/world-entitlement-race\.mjs)$/,
    { unitFiles: ['lib/world-entitlements-routes.test.ts', 'lib/world-entitlements.test.ts', 'lib/world-mounts.test.ts'] }),
  // WO-CN-11 local World MCP server (surface L): serve.py, its Python suite and the one committed signed fixture (and the node script that made it).
  // Python only: stdlib unittest, no Vitest, browser, database, worker or build lane. Not part of the bridge's pinned modules; the bridge does not load it.
  affectedGroup('connect-bridge-serve', /^nextjs\/bridge\/(?:serve\.py|tests\/test_serve\.py|tests\/fixtures\/serve\/(?:\.gitattributes|generate\.mjs|local-signed\/(?:AGENTS\.md|README\.md|[a-z]+\/[A-Za-z0-9._-]+)))$/, { unitFiles: [] }),
  // WO-CN-05 / WO-CN-06 (source grant, Bridge credential, device login, ingest plan, quote, single-use approval): the libraries, the proposal
  // executor (built to the registry contract, not registered), the in-memory store the suites run against, the thirteen routes and the
  // suites that hold them. The route-surface suites read every app/api route, so they run with it. The SQL is the database-contract
  // owner's. Unit-only: no browser, worker or build lane. Money, auth and consent code, so never nativeReuse.
  affectedGroup('connect-source-ingest', /^(?:nextjs\/(?:lib\/(?:source-grants|bridge-auth|ingest-plans|connect-ingest-routes|sql-static-gate)(?:\.test)?\.ts|lib\/ingest-plans-(?:fake-store\.ts|allowance\.test\.ts|consume-once\.test\.ts)|lib\/connect\/(?:connect-flags|connect-http|consent-versions)\.ts|lib\/connect\/consent-versions\.test\.ts|lib\/connect\/executors\/source-ingest-plan(?:\.test)?\.ts|app\/api\/(?:v1\/ingest\/(?:device\/(?:start|poll|approve)|plans|plans\/\[id\]|quote)|source-grants|source-grants\/\[id\]|internal\/source-grants\/revoke-all|ingest-plans|ingest-plans\/\[id\]|ingest-plans\/\[id\]\/(?:quote|approve))\/route\.ts)|supabase\/(?:migrations\/20261201000(?:000_source_grants|100_ingest_plans)\.sql|drafts\/rollback-20261201000(?:000-source-grants|100-ingest-plans)\.sql|tests\/(?:source_grants|ingest_plans)\.sql))$/,
    { unitFiles: ['lib/bridge-auth.test.ts', 'lib/connect-ingest-routes.test.ts', 'lib/connect/consent-versions.test.ts', 'lib/connect/executors/source-ingest-plan.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/ingest-plans-allowance.test.ts', 'lib/ingest-plans-consume-once.test.ts', 'lib/ingest-plans.test.ts', 'lib/route-classification.test.ts', 'lib/source-grants.test.ts', 'lib/sql-static-gate.test.ts'] }),
  // WO-CN-07 (server half: what a Bridge calls to send the files a person approved and to ask whether it may go on): the library, the four
  // routes and the suites that hold them. The route-surface suites read every app/api route, so they run with it. No migration, no browser,
  // worker or build lane. Money, auth and consent code, so never nativeReuse.
  affectedGroup('connect-ingest-upload', /^nextjs\/(?:lib\/(?:ingest-upload|connect-ingest-upload-routes)(?:\.test)?\.ts|app\/api\/v1\/ingest\/(?:upload\/(?:capability|confirm|release)|sync)\/route\.ts)$/,
    { unitFiles: ['lib/connect-ingest-upload-routes.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/ingest-upload.test.ts', 'lib/route-classification.test.ts'] }),
  // Connector sync progress: the four exact paths above select two direct suites only; no browser, database, worker or build lane.
  affectedGroup('connector-progress', new RegExp(`^nextjs/(?:${exactPathAlternation(CONNECTOR_PROGRESS_AFFECTED_PATHS)})$`),
    { unitFiles: CONNECTOR_PROGRESS_AFFECTED_UNIT_FILES }),
  // Review queue: the four exact paths above select the one direct suite only; no browser, database, worker or build lane of its own.
  affectedGroup('review-queue', new RegExp(`^nextjs/(?:${exactPathAlternation(REVIEW_QUEUE_AFFECTED_PATHS)})$`),
    { unitFiles: REVIEW_QUEUE_AFFECTED_UNIT_FILES }),
  // Sample analytics admission: the four exact paths above select the two direct suites only; no browser, database, worker or build lane.
  affectedGroup('sample-analytics-admission', new RegExp(`^nextjs/(?:${exactPathAlternation(SAMPLE_ANALYTICS_AFFECTED_PATHS)})$`),
    { unitFiles: SAMPLE_ANALYTICS_AFFECTED_UNIT_FILES }),
  // WO-CATL-2 (free first-party catalog registry): the registry module, the release builder script and the suites that hold them. Pure
  // library and offline script: no route, browser, database, worker or build lane. Rights and signing code, so never nativeReuse.
  affectedGroup('catalog-registry', /^nextjs\/(?:lib\/(?:catalog-listings|catalog-release-script)\.test\.ts|lib\/catalog-listings\.ts|scripts\/build-catalog-release\.mjs)$/,
    { unitFiles: ['lib/catalog-listings.test.ts', 'lib/catalog-release-script.test.ts'] }),
  // Consumer verification: the four exact paths above select the one direct suite only; no browser, database, worker or build lane.
  affectedGroup('consumer-verification', new RegExp(`^nextjs/(?:${exactPathAlternation(CONSUMER_VERIFICATION_AFFECTED_PATHS)})$`),
    { unitFiles: CONSUMER_VERIFICATION_AFFECTED_UNIT_FILES }),
  // Compile observations and explorer navigation are finite owners, with no browser, database, worker or build lane of their own.
  affectedGroup('compile-source-observations', new RegExp(`^nextjs/(?:${exactPathAlternation(COMPILE_SOURCE_OBSERVATIONS_AFFECTED_PATHS)})$`),
    { unitFiles: COMPILE_SOURCE_OBSERVATIONS_AFFECTED_UNIT_FILES }),
  affectedGroup('ocr-v3-contract', new RegExp(`^nextjs/(?:${exactPathAlternation(OCR_V3_CONTRACT_AFFECTED_PATHS)})$`),
    { unitFiles: OCR_V3_CONTRACT_AFFECTED_UNIT_FILES }),
  affectedGroup('world-explorer-navigation', new RegExp(`^nextjs/(?:${exactPathAlternation(WORLD_EXPLORER_NAVIGATION_AFFECTED_PATHS)})$`),
    { unitFiles: WORLD_EXPLORER_NAVIGATION_AFFECTED_UNIT_FILES }),
  // World version diff: the seven exact paths above select three direct suites only; no browser, database, worker or build lane.
  affectedGroup('world-version-diff', new RegExp(`^nextjs/(?:${exactPathAlternation(WORLD_VERSION_DIFF_AFFECTED_PATHS)})$`),
    { unitFiles: WORLD_VERSION_DIFF_AFFECTED_UNIT_FILES }),
  // Customer source lifecycle: the two exact paths above select the one direct suite only; no browser, database, worker or build lane.
  affectedGroup('customer-source-lifecycle', new RegExp(`^nextjs/(?:${exactPathAlternation(CUSTOMER_SOURCE_LIFECYCLE_AFFECTED_PATHS)})$`),
    { unitFiles: CUSTOMER_SOURCE_LIFECYCLE_AFFECTED_UNIT_FILES }),
  // Connect host setup: the two exact paths above select the one direct suite only; no browser, database, worker or build lane.
  affectedGroup('connect-host-setup', new RegExp(`^nextjs/(?:${exactPathAlternation(CONNECT_HOST_SETUP_AFFECTED_PATHS)})$`),
    { unitFiles: CONNECT_HOST_SETUP_AFFECTED_UNIT_FILES }),
  // WO-LI-3 (deletion of a source split into many parts): the paged R2 lister, the batched runner and its store calls, the worker, the sweep
  // burst, the three routes that carry the batched flag and the owner's "deleting N of M", with the two suites written for them. They select
  // the eight deletion and lifecycle suites that read them; unit-only here because the migration's pgTAP file is selected by the database
  // change itself (supabase/tests/source_deletion_inventory_batches.sql) and there is no browser, worker or build lane. Never nativeReuse:
  // customer deletion is a stop-the-line surface.
  affectedGroup('source-deletion-batched', /^nextjs\/(?:app\/api\/(?:documents\/\[id\]\/lifecycle|internal\/deletions\/(?:attest|run))\/route\.ts|lib\/source-deletion-(?:inventory(?:-batched|-batches-store|-pages-r2|-r2|-store)?|sweeper)(?:\.test)?\.ts|lib\/customer-source-lifecycle-route\.test\.ts)$/,
    { unitFiles: ['lib/source-deletion-inventory-batched.test.ts', 'lib/source-deletion-inventory-batches-store.test.ts', 'lib/source-deletion-inventory.test.ts', 'lib/source-deletion-sweeper.test.ts', 'lib/source-deletion-store.test.ts', 'lib/source-deletion-route.test.ts', 'lib/customer-source-lifecycle-route.test.ts', 'lib/customer-source-lifecycle.test.ts'] }),
  // Preflight report: the two exact paths above select the one direct suite only; no browser, database, worker or build lane.
  affectedGroup('preflight-report', new RegExp(`^nextjs/(?:${exactPathAlternation(PREFLIGHT_REPORT_AFFECTED_PATHS)})$`),
    { unitFiles: PREFLIGHT_REPORT_AFFECTED_UNIT_FILES }),
  // Workspace membership: the two exact paths above select the one direct suite only; no browser, database, worker or build lane.
  affectedGroup('workspace-membership', new RegExp(`^nextjs/(?:${exactPathAlternation(WORKSPACE_MEMBERSHIP_AFFECTED_PATHS)})$`),
    { unitFiles: WORKSPACE_MEMBERSHIP_AFFECTED_UNIT_FILES }),
  // Invitation acceptance (PR #628): the invitee's link/token helper, its suite and the admin panel that builds the link, by exact path.
  // app/workspace/invite/ is already owned by workspace-lifecycle. Auth and membership behavior, so never nativeReuse.
  affectedGroup('invite-acceptance', /^nextjs\/(?:lib\/invite-acceptance(?:\.test)?\.ts|app\/enterprise\/workspace-membership-panel\.tsx)$/,
    { unitFiles: ['lib/invite-acceptance.test.ts'] }),
  // P1 Workspace/IDE polish (2026-12-21, PR #529): the enterprise admin console's component and
  // stylesheet (V34 token scope and light semantic tokens), the Change Inbox component, and the
  // Operations instrument stylesheet. Four exact paths, no glob; they select the four direct suites
  // that import or read them (brand-copy reads the Change Inbox copy list, change-inbox reads its
  // component, workspace-mobile-layout reads the stylesheets, and preflight-report renders
  // OperationsUltimate). components/change-inbox.module.css is deliberately absent: PR #527's
  // p0-dark-unify owns it, and a second owner would make the path ambiguous. No browser, database,
  // worker or build lane. Product UI, so never nativeReuse.
  // lib/workspace-mobile-layout.test.ts also joins by exact path (PR #565): it is already one of this group's unitFiles, so a change to
  // the suite itself selects and runs it instead of failing the affected map closed as an unmapped endpoint.
  affectedGroup('p1-workspace-ide',
    /^nextjs\/(?:app\/enterprise\/(?:enterprise-console\.tsx|enterprise\.css)|components\/(?:change-inbox\.tsx|operations-ultimate\.module\.css)|lib\/workspace-mobile-layout\.test\.ts)$/,
    { unitFiles: ['lib/brand-copy.test.ts', 'lib/change-inbox.test.ts', 'lib/preflight-report.test.ts', 'lib/workspace-mobile-layout.test.ts'] }),
  // Workspace "Tools and settings" panel vs the Ask World picker notice (2026-12-21, PR #556): the CSS fix itself is
  // app/tavonel-workspace.css, already owned by tavonel-css-scope. These two exact paths are the tests that came with it:
  // lib/workspace-notice-stacking.test.ts reads that stylesheet (the unit suite this owner selects) and
  // e2e/workspace-more-panel-overlap.spec.ts is the browser check, which the Launch QA width projects run on their own.
  // Two exact paths, no glob; no Repair browser, database, worker or build lane. Product UI, so never nativeReuse.
  affectedGroup('workspace-notice-stacking',
    /^nextjs\/(?:e2e\/workspace-more-panel-overlap\.spec\.ts|lib\/workspace-notice-stacking\.test\.ts)$/,
    { unitFiles: ['lib/workspace-notice-stacking.test.ts'] }),
  // Workspace IA contract baseline (WSR PR1): the four exact paths above select the two direct suites only;
  // no browser, database, worker or build lane.
  affectedGroup('workspace-ia', new RegExp(`^nextjs/(?:${exactPathAlternation(WORKSPACE_IA_AFFECTED_PATHS)})$`),
    { unitFiles: WORKSPACE_IA_AFFECTED_UNIT_FILES }),
  // Workspace world proof UI (WSR PR2): the five exact paths above select the proof UI and dependent showcase/tour suites.
  affectedGroup('workspace-world-proof-ui', new RegExp(`^nextjs/(?:${exactPathAlternation(WORKSPACE_WORLD_PROOF_UI_AFFECTED_PATHS)})$`),
    { unitFiles: WORKSPACE_WORLD_PROOF_UI_AFFECTED_UNIT_FILES }),
  // World showcase & O-8 demo tour (WSR PR3): the four exact paths above select the two direct suites only.
  affectedGroup('world-showcase-demo', new RegExp(`^nextjs/(?:${exactPathAlternation(WORLD_SHOWCASE_DEMO_AFFECTED_PATHS)})$`),
    { unitFiles: WORLD_SHOWCASE_DEMO_AFFECTED_UNIT_FILES }),
  // Ontology class rename preview: the five exact paths above select the one direct suite only; no browser, database, worker or build
  // lane of its own. The viewer and its stylesheet keep workspace-lifecycle, whose selection joins this one in the union.
  affectedGroup('ontology-class-rename-preview', new RegExp(`^nextjs/(?:${exactPathAlternation(ONTOLOGY_CLASS_RENAME_PREVIEW_AFFECTED_PATHS)})$`),
    { unitFiles: ONTOLOGY_CLASS_RENAME_PREVIEW_AFFECTED_UNIT_FILES }),
  // Pilot evaluation worksheet: the four exact paths above select the two direct suites only; no browser, database, worker or build lane.
  affectedGroup('pilot-evaluation-worksheet', new RegExp(`^nextjs/(?:${exactPathAlternation(PILOT_EVALUATION_WORKSHEET_AFFECTED_PATHS)})$`),
    { unitFiles: PILOT_EVALUATION_WORKSHEET_AFFECTED_UNIT_FILES }),
  // Intake approval rollout: the ten exact paths above select ten direct suites; no browser, database, worker or build lane.
  affectedGroup('intake-approval-rollout', new RegExp(`^nextjs/(?:${exactPathAlternation(INTAKE_APPROVAL_ROLLOUT_AFFECTED_PATHS)})$`),
    { unitFiles: INTAKE_APPROVAL_ROLLOUT_AFFECTED_UNIT_FILES }),
  // Solutions proof: the four exact paths above select three direct suites and the 1440 solutions browser suite.
  affectedGroup('solutions-proof', new RegExp(`^nextjs/(?:${exactPathAlternation(SOLUTIONS_PROOF_AFFECTED_PATHS)})$`),
    { unitFiles: SOLUTIONS_PROOF_AFFECTED_UNIT_FILES, browserFiles: SOLUTIONS_PROOF_AFFECTED_BROWSER_FILES }),
  // /demo's signed path: the component and its suite select the two suites that render or read it. Its stylesheet and page stay with
  // public-marketing-surface, which runs the browser suites.
  affectedGroup('signed-product-demo', /^nextjs\/(?:components\/signed-product-demo\.tsx|lib\/demo-source-page\.ts|lib\/signed-product-demo\.test\.ts)$/,
    { unitFiles: ['lib/demo-version-diff.test.ts', 'lib/signed-product-demo.test.ts'] }),
  affectedGroup('conversion-public', new RegExp(`^nextjs/(?:${exactPathAlternation(CONVERSION_PUBLIC_AFFECTED_PATHS)})$`),
    { unitFiles: CONVERSION_PUBLIC_AFFECTED_UNIT_FILES }),
  // Evidence viewer overlay: the one exact stylesheet above selects its direct suite and the world-lifecycle browser suite.
  affectedGroup('evidence-viewer-overlay', new RegExp(`^nextjs/(?:${exactPathAlternation(EVIDENCE_VIEWER_OVERLAY_AFFECTED_PATHS)})$`),
    { unitFiles: EVIDENCE_VIEWER_OVERLAY_AFFECTED_UNIT_FILES, browserFiles: EVIDENCE_VIEWER_OVERLAY_AFFECTED_BROWSER_FILES }),
  // Launch QA Product QA repins: the six exact paths above select the compile-stage suite and two mapped browser suites.
  affectedGroup('launch-qa-product-repins', new RegExp(`^nextjs/(?:${exactPathAlternation(LAUNCH_QA_PRODUCT_REPINS_AFFECTED_PATHS)})$`),
    { unitFiles: LAUNCH_QA_PRODUCT_REPINS_AFFECTED_UNIT_FILES, browserFiles: LAUNCH_QA_PRODUCT_REPINS_AFFECTED_BROWSER_FILES }),
  // paper-product.css route ownership: the two exact components above select three direct suites and the Explore and Pricing suites.
  affectedGroup('paper-product-route-css', new RegExp(`^nextjs/(?:${exactPathAlternation(PAPER_PRODUCT_ROUTE_CSS_AFFECTED_PATHS)})$`),
    { unitFiles: PAPER_PRODUCT_ROUTE_CSS_AFFECTED_UNIT_FILES, browserFiles: PAPER_PRODUCT_ROUTE_CSS_AFFECTED_BROWSER_FILES }),
  // Enablement batch: the fifty-five exact paths above select nineteen direct suites and four browser suites (Phase 4, N-3).
  // The /benchmarks path mask left this owner when PR #157 brought the same change to main under benchmarks-path-mask.
  affectedGroup('enablement-20261017', new RegExp(`^nextjs/(?:${exactPathAlternation(ENABLEMENT_AFFECTED_PATHS)})$`),
    { unitFiles: ENABLEMENT_AFFECTED_UNIT_FILES, browserFiles: ENABLEMENT_AFFECTED_BROWSER_FILES }),
  // Phase 4 follow-ups: the four exact paths above select four direct suites and two browser suites.
  affectedGroup('p4-followups-20261019', new RegExp(`^nextjs/(?:${exactPathAlternation(P4_FOLLOWUPS_AFFECTED_PATHS)})$`),
    { unitFiles: P4_FOLLOWUPS_AFFECTED_UNIT_FILES, browserFiles: P4_FOLLOWUPS_AFFECTED_BROWSER_FILES }),
  // PR #141 fix round 3: the fourteen exact paths above select their direct suites and the site chrome browser suite.
  affectedGroup('pr141-fix-round-3', new RegExp(`^nextjs/(?:${exactPathAlternation(FIX_ROUND_3_AFFECTED_PATHS)})$`),
    { unitFiles: FIX_ROUND_3_AFFECTED_UNIT_FILES, browserFiles: FIX_ROUND_3_AFFECTED_BROWSER_FILES }),
  // PR #141's merge of main bcba7173: the thirty exact repository paths above select their direct suites and six browser suites.
  affectedGroup('pr141-main-merge-bcba7173', new RegExp(`^(?:${exactPathAlternation(PR141_MAIN_MERGE_BCBA_AFFECTED_PATHS)})$`),
    { unitFiles: PR141_MAIN_MERGE_BCBA_AFFECTED_UNIT_FILES, browserFiles: PR141_MAIN_MERGE_BCBA_AFFECTED_BROWSER_FILES }),
  // PR #141 fix round 4: the seven exact OpenAPI suites above select themselves.
  affectedGroup('pr141-fix-round-4', new RegExp(`^nextjs/(?:${exactPathAlternation(FIX_ROUND_4_AFFECTED_PATHS)})$`),
    { unitFiles: FIX_ROUND_4_AFFECTED_UNIT_FILES }),
  // PR #151 service truth: the nine exact paths above select six direct suites and no browser suite.
  affectedGroup('pr151-service-truth', new RegExp(`^nextjs/(?:${exactPathAlternation(PR151_SERVICE_TRUTH_AFFECTED_PATHS)})$`),
    { unitFiles: PR151_SERVICE_TRUTH_AFFECTED_UNIT_FILES }),
  // OCR_PAGES_INCOMPLETE: the four exact paths above select three direct suites and no browser suite.
  affectedGroup('ocr-pages-incomplete-code', new RegExp(`^nextjs/(?:${exactPathAlternation(OCR_PAGES_INCOMPLETE_AFFECTED_PATHS)})$`),
    { unitFiles: OCR_PAGES_INCOMPLETE_AFFECTED_UNIT_FILES }),
  // ask-quality-eval: the fourteen exact paths above select one direct suite and no browser suite.
  affectedGroup('ask-quality-eval', new RegExp(`^nextjs/(?:${exactPathAlternation(ASK_QUALITY_EVAL_AFFECTED_PATHS)})$`),
    { unitFiles: ASK_QUALITY_EVAL_AFFECTED_UNIT_FILES }),
  // gold-qa-eval: the four exact paths above select one direct suite and no browser suite.
  affectedGroup('gold-qa-eval', new RegExp(`^nextjs/(?:${exactPathAlternation(GOLD_QA_EVAL_AFFECTED_PATHS)})$`),
    { unitFiles: GOLD_QA_EVAL_AFFECTED_UNIT_FILES }),
  // edgar-public-eval: the six exact repo-root paths above select the Gold QA harness suite and no browser suite.
  affectedGroup('edgar-public-eval', new RegExp(`^(?:${exactPathAlternation(EDGAR_PUBLIC_EVAL_AFFECTED_PATHS)})$`),
    { unitFiles: EDGAR_PUBLIC_EVAL_AFFECTED_UNIT_FILES }),
  // derived-data-gate: the seven exact paths above select the gate's consumer suites and no browser suite.
  affectedGroup('derived-data-gate', new RegExp(`^nextjs/(?:${exactPathAlternation(DERIVED_DATA_GATE_AFFECTED_PATHS)})$`),
    { unitFiles: DERIVED_DATA_GATE_AFFECTED_UNIT_FILES }),
  // OCR JSON read bound: the seven exact paths above select fifteen direct suites and no browser suite.
  affectedGroup('ocr-json-bound', new RegExp(`^nextjs/(?:${exactPathAlternation(OCR_JSON_BOUND_AFFECTED_PATHS)})$`),
    { unitFiles: OCR_JSON_BOUND_AFFECTED_UNIT_FILES }),
  // Compile-job stall: the ten exact paths above select nine direct suites and no browser suite.
  affectedGroup('compile-job-stall', new RegExp(`^nextjs/(?:${exactPathAlternation(COMPILE_JOB_STALL_AFFECTED_PATHS)})$`),
    { unitFiles: COMPILE_JOB_STALL_AFFECTED_UNIT_FILES }),
  // Switch-on and billing integrity: the nineteen exact paths above select twenty-nine direct suites and no browser suite.
  affectedGroup('switch-on-billing-integrity', new RegExp(`^nextjs/(?:${exactPathAlternation(SWITCH_ON_BILLING_INTEGRITY_AFFECTED_PATHS)})$`),
    { unitFiles: SWITCH_ON_BILLING_INTEGRITY_AFFECTED_UNIT_FILES }),
  // Page meter: the two exact paths above select twenty-eight direct suites and no browser suite.
  affectedGroup('page-meter', new RegExp(`^nextjs/(?:${exactPathAlternation(PAGE_METER_AFFECTED_PATHS)})$`),
    { unitFiles: PAGE_METER_AFFECTED_UNIT_FILES }),
  // EN-0c benchmarks path mask: the four exact paths above select seven direct suites and no browser suite.
  affectedGroup('benchmarks-path-mask', new RegExp(`^nextjs/(?:${exactPathAlternation(BENCHMARKS_PATH_MASK_AFFECTED_PATHS)})$`),
    { unitFiles: BENCHMARKS_PATH_MASK_AFFECTED_UNIT_FILES }),
  // ux-billing-checkout: the 29 exact paths above select 27 direct suites and 2 browser suites. WO-TRIAL-P0 added
  // lib/self-service-trial-compile-capacity.test.ts, the guard of the trial compile bound in lib/self-service-trial.ts, and
  // the compile-jobs route and its suite, which answer that bound's typed 402 and had no affected-map owner.
  affectedGroup('ux-billing-checkout', new RegExp(`^nextjs/(?:${exactPathAlternation(UX_BILLING_CHECKOUT_AFFECTED_PATHS)})$`),
    { unitFiles: UX_BILLING_CHECKOUT_AFFECTED_UNIT_FILES, browserFiles: UX_BILLING_CHECKOUT_AFFECTED_BROWSER_FILES }),
  // table-read-intake-ceiling: the 6 exact paths above select 8 direct suites and no browser suite.
  affectedGroup('table-read-intake-ceiling', new RegExp(`^(?:${exactPathAlternation(TABLE_READ_INTAKE_CEILING_AFFECTED_PATHS)})$`),
    { unitFiles: TABLE_READ_INTAKE_CEILING_AFFECTED_UNIT_FILES }),
  // specimen-strip: the 23 exact paths above select 2 direct suites and 1 browser suite.
  affectedGroup('specimen-strip', new RegExp(`^nextjs/(?:${exactPathAlternation(SPECIMEN_STRIP_AFFECTED_PATHS)})$`),
    { unitFiles: SPECIMEN_STRIP_AFFECTED_UNIT_FILES, browserFiles: SPECIMEN_STRIP_AFFECTED_BROWSER_FILES }),
  // gdp-pdf-runs: the 3 exact paths above select 2 direct suites and 2 browser suites.
  affectedGroup('gdp-pdf-runs', new RegExp(`^nextjs/(?:${exactPathAlternation(GDP_PDF_RUNS_AFFECTED_PATHS)})$`),
    { unitFiles: GDP_PDF_RUNS_AFFECTED_UNIT_FILES, browserFiles: GDP_PDF_RUNS_AFFECTED_BROWSER_FILES }),
  // compiler-release: 2 exact paths select 3 direct suites and 2 browser suites.
  affectedGroup('compiler-release', new RegExp(`^nextjs/(?:${exactPathAlternation(COMPILER_RELEASE_AFFECTED_PATHS)})$`),
    { unitFiles: COMPILER_RELEASE_AFFECTED_UNIT_FILES, browserFiles: COMPILER_RELEASE_AFFECTED_BROWSER_FILES }),
  // site-polish-20261109: 5 exact paths select 4 direct suites and 3 browser suites.
  affectedGroup('site-polish-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(SITE_POLISH_AFFECTED_PATHS)})$`),
    { unitFiles: SITE_POLISH_AFFECTED_UNIT_FILES, browserFiles: SITE_POLISH_AFFECTED_BROWSER_FILES }),
  // legal-semicolons-status-20261109: 1 exact path selects no direct suite and 1 browser suite.
  affectedGroup('legal-semicolons-status-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(LEGAL_SEMICOLONS_STATUS_AFFECTED_PATHS)})$`),
    { unitFiles: [], browserFiles: LEGAL_SEMICOLONS_STATUS_AFFECTED_BROWSER_FILES }),
  // overlap-audit-20261110: 2 exact paths select no direct suite and 1 browser suite.
  affectedGroup('overlap-audit-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(OVERLAP_AUDIT_AFFECTED_PATHS)})$`),
    { unitFiles: [], browserFiles: OVERLAP_AUDIT_AFFECTED_BROWSER_FILES }),
  // library-dedup-b1: the 2 exact paths above select 2 direct suites and no browser suite.
  affectedGroup('library-dedup-b1', new RegExp(`^nextjs/(?:${exactPathAlternation(LIBRARY_DEDUP_AFFECTED_PATHS)})$`),
    { unitFiles: LIBRARY_DEDUP_AFFECTED_UNIT_FILES }),
  // packet-delivery-20261102: the 9 exact paths above select 12 direct suites and no browser suite.
  affectedGroup('packet-delivery-20261102', new RegExp(`^nextjs/(?:${exactPathAlternation(PACKET_DELIVERY_AFFECTED_PATHS)})$`),
    { unitFiles: PACKET_DELIVERY_AFFECTED_UNIT_FILES }),
  // launch-qa-release-scripts: the 5 exact paths above select 3 direct suites and no browser suite.
  affectedGroup('launch-qa-release-scripts', new RegExp(`^nextjs/(?:${exactPathAlternation(LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_PATHS)})$`),
    { unitFiles: LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_UNIT_FILES }),
  // gate-release-continuity (D-05): the 9 exact repo-relative paths above select 10 direct suites and no browser suite.
  affectedGroup('gate-release-continuity', new RegExp(`^(?:${exactPathAlternation(GATE_RELEASE_CONTINUITY_AFFECTED_PATHS)})$`),
    { unitFiles: GATE_RELEASE_CONTINUITY_AFFECTED_UNIT_FILES }),
  // marketing-tag-csp-20261210: the 3 exact paths above select 2 direct suites and no browser suite.
  affectedGroup('marketing-tag-csp-20261210', new RegExp(`^nextjs/(?:${exactPathAlternation(MARKETING_TAG_CSP_AFFECTED_PATHS)})$`),
    { unitFiles: MARKETING_TAG_CSP_AFFECTED_UNIT_FILES }),
  // global-exposure: the 15 exact paths above select 10 direct suites and 1 browser suite.
  affectedGroup('global-exposure', new RegExp(`^nextjs/(?:${exactPathAlternation(GLOBAL_EXPOSURE_AFFECTED_PATHS)})$`),
    { unitFiles: GLOBAL_EXPOSURE_AFFECTED_UNIT_FILES, browserFiles: GLOBAL_EXPOSURE_AFFECTED_BROWSER_FILES }),
  // g1-copy-truth: the 6 exact paths above select 17 direct suites and 2 browser suites.
  affectedGroup('g1-copy-truth', new RegExp(`^nextjs/(?:${exactPathAlternation(G1_COPY_TRUTH_AFFECTED_PATHS)})$`),
    { unitFiles: G1_COPY_TRUTH_AFFECTED_UNIT_FILES, browserFiles: G1_COPY_TRUTH_AFFECTED_BROWSER_FILES }),
  // change-notify: the 6 exact paths above select 10 direct suites and 1 browser suite.
  affectedGroup('change-notify', new RegExp(`^nextjs/(?:${exactPathAlternation(CHANGE_NOTIFY_AFFECTED_PATHS)})$`),
    { unitFiles: CHANGE_NOTIFY_AFFECTED_UNIT_FILES, browserFiles: CHANGE_NOTIFY_AFFECTED_BROWSER_FILES }),
  // remote-mcp: the 12 exact paths above select 16 direct suites and 1 browser suite.
  affectedGroup('remote-mcp', new RegExp(`^nextjs/(?:${exactPathAlternation(REMOTE_MCP_AFFECTED_PATHS)})$`),
    { unitFiles: REMOTE_MCP_AFFECTED_UNIT_FILES, browserFiles: REMOTE_MCP_AFFECTED_BROWSER_FILES }),
  // consent-poster: the 16 exact paths above select 5 direct suites and 2 browser suites.
  // operational-sli-alert-delivery: the 4 exact paths above select 8 direct suites and no browser suite.
  // w1-trial-ops: the 10 exact paths above select 17 direct suites and no browser suite.
  affectedGroup('w1-trial-ops', new RegExp(`^nextjs/(?:${exactPathAlternation(W1_TRIAL_OPS_AFFECTED_PATHS)})$`),
    { unitFiles: W1_TRIAL_OPS_AFFECTED_UNIT_FILES }),
  // w1-remote-mcp-a1-a5: the 25 exact paths above select 21 direct suites and no browser suite (W2-E2 added the shadow's suite).
  affectedGroup('w1-remote-mcp-a1-a5', new RegExp(`^nextjs/(?:${exactPathAlternation(W1_REMOTE_MCP_A1_A5_AFFECTED_PATHS)})$`),
    { unitFiles: W1_REMOTE_MCP_A1_A5_AFFECTED_UNIT_FILES }),
  affectedGroup('operational-sli-alert-delivery', new RegExp(`^nextjs/(?:${exactPathAlternation(OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_PATHS)})$`),
    { unitFiles: OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_UNIT_FILES }),
  // film-rerecord-20261105: the 66 exact paths above select 3 direct suites and 3 browser suites.
  affectedGroup('film-rerecord-20261105', new RegExp(`^nextjs/(?:${exactPathAlternation(HOME_FILM_RERECORD_AFFECTED_PATHS)})$`),
    { unitFiles: HOME_FILM_RERECORD_AFFECTED_UNIT_FILES, browserFiles: HOME_FILM_RERECORD_AFFECTED_BROWSER_FILES }),
  affectedGroup('consent-poster', new RegExp(`^nextjs/(?:${exactPathAlternation(CONSENT_POSTER_AFFECTED_PATHS)})$`),
    { unitFiles: CONSENT_POSTER_AFFECTED_UNIT_FILES, browserFiles: CONSENT_POSTER_AFFECTED_BROWSER_FILES }),
  // visuals: the 21 exact paths above select 2 direct suites and no browser suite.
  affectedGroup('visuals', new RegExp(`^nextjs/(?:${exactPathAlternation(VISUALS_AFFECTED_PATHS)})$`),
    { unitFiles: VISUALS_AFFECTED_UNIT_FILES, browserFiles: VISUALS_AFFECTED_BROWSER_FILES }),
  // README.md states the consumer's concurrency contract with wrangler.jsonc (ops capacity 2026-11-10), so it runs the same suite.
  affectedGroup('ocr-worker', /^quarantine-sidecar\/foundation-cdr-worker\/(?:src\/[A-Za-z0-9_.-]+\.ts|package\.json|package-lock\.json|tsconfig\.json|wrangler\.jsonc|README\.md)$/, { worker: true }),
  // CPU OCR has its own exact-head pytest workflow. Admit only the four reviewed synthetic-binding paths;
  // Repair must not substitute the unrelated CDR worker check or claim the external CPU result.
  affectedGroup('ocr-cpu-worker', /^workers\/foundation-ocr-cpu-raster\/(?:app\.py|SYNTHETIC_TABLE_BINDING\.md|tests\/fixtures\/synthetic-grid-profile\.json|tests\/(?:test_synthetic_table_caller|test_cpu_ocr_v3_contract|test_cpu_raster_app)\.py)$/),
  // GPU OCR worker: only its application, jev gate shadow module, Dockerfile and reviewed test paths. No worker flag (never the CDR/CPU checks) and not nativeReuse; its
  // qualification is the external foundation-ocr-gpu-image candidate job, which affectedPlan defers as pending debt.
  affectedGroup('ocr-gpu-worker', /^workers\/foundation-ocr-gpu\/(?:app\.py|jev_gate\.py|jev_decision_gateway\.py|jev_pageflags(?:_gateway|_shadow)?\.py|jev_postocr(?:_shadow)?\.py|jev_docstruct(?:_shadow)?\.py|jev_pagedup(?:_shadow)?\.py|Dockerfile|tests\/(?:test_app|test_gpu_ocr_v3_contract|test_jev_gate_shadow|test_jev_decision_gateway|test_jev_gateway_response|test_jev_gateway_wiring|test_jev_pageflags|test_jev_pageflags_wiring|test_jev_postocr|test_jev_postocr_failup|test_jev_postocr_shadow|test_jev_docstruct|test_jev_pagedup|test_jev_j01_j04_wiring|test_jev_active_routing)\.py)$/),
  // PaddleOCR-VL shadow table worker (D-25/T8a): only its Dockerfile and weights manifest. No worker flag and not nativeReuse, like
  // ocr-gpu-worker; no workflow builds or pushes this image, so affectedPlan defers it as pending qualification debt.
  affectedGroup('table-gpu-worker', /^workers\/foundation-table-gpu\/(?:Dockerfile|weights\.manifest)$/),
  // CDR Cloud Run service (PR #152): only its app and wiring suite. No worker flag (the CDR worker check is the TypeScript worker,
  // not this service) and not nativeReuse; its qualification is the external malware-scan-qualification workflow, which runs this
  // suite against the digest-pinned clamd and inside the service image built from the checkout, and which affectedPlan defers as pending debt.
  // ADR-2026-11-02 (text-layer-first CDR) adds the text-layer module and its suite, the request boundary that now also gates
  // /v1/text-layer, and the Dockerfile, service.yaml and README that ship and describe them; malware-scan-qualification runs them all.
  affectedGroup('cdr-cloudrun-service', new RegExp(`^(?:quarantine-sidecar/cdr-cloudrun/(?:app\\.py|request_boundary\\.py|text_layer\\.py|text_source\\.py|measure_limits\\.py|Dockerfile|service\\.yaml|README\\.md|tests/test_(?:app|text_layer|measurement_limits|measure_limits|page_ranges|service_definition|text_source)\\.py)|${exactPathAlternation(CDR_NATIVE_READER_AFFECTED_PATHS)})$`)),
  affectedGroup('dropbox-connector', /^nextjs\/lib\/(?:dropbox-[a-z-]+|connector-(?:oauth-adapters|page-integrity|provider-isolation|source-identity|sync-page|replay-world-currency-migration)|sync-worker|source-import|source-version-guard)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/dropbox-source-reconciliation.test.ts', 'lib/connector-oauth-adapters.test.ts', 'lib/sync-worker.test.ts', 'lib/source-import.test.ts',
      'lib/connector-page-integrity.test.ts', 'lib/connector-sync-page.test.ts', 'lib/connector-provider-isolation.test.ts', 'lib/connector-source-identity.test.ts',
      'lib/source-version-guard.test.ts', 'lib/connector-replay-world-currency-migration.test.ts'], databaseDependencies: DROPBOX_DATABASE_DEPENDENCIES }),
  affectedGroup('dropbox-connector', /^supabase\/(?:migrations|tests|drafts)\/(?:.*\/)?(?:[0-9]{14}_)?(?:dropbox_source_path_reconciliation|dropbox_source_reconciliation)\.sql$/,
    { unitFiles: ['lib/dropbox-source-reconciliation.test.ts', 'lib/connector-oauth-adapters.test.ts', 'lib/sync-worker.test.ts', 'lib/source-import.test.ts',
      'lib/connector-page-integrity.test.ts', 'lib/connector-sync-page.test.ts', 'lib/connector-provider-isolation.test.ts', 'lib/connector-source-identity.test.ts',
      'lib/source-version-guard.test.ts', 'lib/connector-replay-world-currency-migration.test.ts'], database: true, databaseTests: ['supabase/tests/dropbox_source_reconciliation.sql'],
      databaseDependencies: DROPBOX_DATABASE_DEPENDENCIES }),
  // WO-LF-2: the connection batch contract and the local-folder upload gate select their route suites.
  affectedGroup('local-folder-lf2', /^nextjs\/lib\/(?:developer-contracts|local-folder-connection-gate)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/local-folder-connection-gate.test.ts', 'lib/developer-contracts.test.ts', 'lib/intake-approval-rollout-off.test.ts',
      'lib/connection-source-inventory.test.ts'] }),
  // ops-backlog-sli-20261110: 2 exact paths select 3 direct suites and no browser suite.
  affectedGroup('ops-backlog-sli-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(OPS_BACKLOG_SLI_AFFECTED_PATHS)})$`),
    { unitFiles: OPS_BACKLOG_SLI_AFFECTED_UNIT_FILES }),
  // legal-semicolons-20261109: 5 exact paths select 10 direct suites and no browser suite.
  affectedGroup('legal-semicolons-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(LEGAL_SEMICOLONS_AFFECTED_PATHS)})$`),
    { unitFiles: LEGAL_SEMICOLONS_AFFECTED_UNIT_FILES }),
  // processing-ga-20261109: 1 exact path selects 2 direct suites and no browser suite.
  affectedGroup('processing-ga-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(PROCESSING_GA_AFFECTED_PATHS)})$`),
    { unitFiles: PROCESSING_GA_AFFECTED_UNIT_FILES }),
  // trial-to-paid-20261109: 7 exact paths select 27 direct suites and the one browser suite it edits.
  affectedGroup('trial-to-paid-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(TRIAL_TO_PAID_AFFECTED_PATHS)})$`),
    { unitFiles: TRIAL_TO_PAID_AFFECTED_UNIT_FILES, browserFiles: TRIAL_TO_PAID_AFFECTED_BROWSER_FILES }),
  // connectors-developer-20261110: 4 exact paths select 9 direct suites and one browser suite.
  affectedGroup('connectors-developer-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(CONNECTORS_DEVELOPER_AFFECTED_PATHS)})$`),
    { unitFiles: CONNECTORS_DEVELOPER_AFFECTED_UNIT_FILES, browserFiles: CONNECTORS_DEVELOPER_AFFECTED_BROWSER_FILES }),
  // world-read-cap-20261110: 10 exact paths select 14 direct suites and no browser suite.
  affectedGroup('world-read-cap-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(WORLD_READ_CAP_AFFECTED_PATHS)})$`),
    { unitFiles: WORLD_READ_CAP_AFFECTED_UNIT_FILES }),
  // source-origin-unproven-20261111: 3 exact paths select 12 direct suites and no browser suite.
  affectedGroup('source-origin-unproven-20261111', new RegExp(`^nextjs/(?:${exactPathAlternation(SOURCE_ORIGIN_UNPROVEN_AFFECTED_PATHS)})$`),
    { unitFiles: SOURCE_ORIGIN_UNPROVEN_AFFECTED_UNIT_FILES }),
  // revoke-not-plan-gated-20261110: 3 exact paths select 6 direct suites and no browser suite.
  affectedGroup('revoke-not-plan-gated-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(REVOKE_NOT_PLAN_GATED_AFFECTED_PATHS)})$`),
    { unitFiles: REVOKE_NOT_PLAN_GATED_AFFECTED_UNIT_FILES }),
  // trust-copy-20261110: 2 exact paths select 2 direct suites and no browser suite.
  affectedGroup('trust-copy-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(TRUST_COPY_AFFECTED_PATHS)})$`),
    { unitFiles: TRUST_COPY_AFFECTED_UNIT_FILES }),
  affectedGroup('security-claims', /^nextjs\/lib\/security-claims\.ts$/,
    { unitFiles: SECURITY_CLAIMS_UNIT_FILES }),
  // sli-alert-noise-20261109: 3 exact paths select 10 direct suites and no browser suite.
  affectedGroup('sli-alert-noise-20261109', new RegExp(`^nextjs/(?:${exactPathAlternation(SLI_ALERT_NOISE_AFFECTED_PATHS)})$`),
    { unitFiles: SLI_ALERT_NOISE_AFFECTED_UNIT_FILES }),
  // pricing-one-step-buy-20261110: 16 exact paths select 15 direct suites and no browser suite.
  affectedGroup('pricing-one-step-buy-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(ONE_STEP_BUY_AFFECTED_PATHS)})$`),
    { unitFiles: ONE_STEP_BUY_AFFECTED_UNIT_FILES }),
  // hero-compile-tabs-20261110: 29 exact paths select 5 direct suites and 4 browser suites.
  affectedGroup('hero-compile-tabs-20261110', new RegExp(`^nextjs/(?:${exactPathAlternation(HERO_COMPILE_TABS_AFFECTED_PATHS)})$`),
    { unitFiles: HERO_COMPILE_TABS_AFFECTED_UNIT_FILES, browserFiles: HERO_COMPILE_TABS_AFFECTED_BROWSER_FILES }),
  // PR #581: the written root cause of the marketing cache behaviour. A document only; the SEO surface suite runs with it.
  affectedGroup('marketing-caching-note', /^nextjs\/docs\/marketing-page-caching\.md$/,
    { unitFiles: ['lib/seo-surface.test.ts'], nativeReuse: true }),
  // The edge-cache guard for the four public marketing pages. next.config.mjs keeps its own owner.
  affectedGroup('marketing-edge-cache', /^nextjs\/lib\/marketing-edge-cache\.test\.ts$/,
    { unitFiles: ['lib/marketing-edge-cache.test.ts'], nativeReuse: true }),
  // s59: the guard for the /mcp and /signup redirects. next.config.mjs keeps its own owner.
  affectedGroup('entry-redirects', /^nextjs\/lib\/entry-redirects\.test\.ts$/,
    { unitFiles: ['lib/entry-redirects.test.ts'], nativeReuse: true }),
  // Public claims sync (2026-12-23): the trust disclosure rows and the published recipe smoke script, whose digest channel.json pins.
  affectedGroup('public-claims-sync-20261223', /^nextjs\/(?:lib\/public-trust-contract\.ts|public\/developer\/tavonel-recipe-smoke\.mjs)$/,
    { unitFiles: ['lib/developer-distribution.test.ts', 'lib/public-trust-contract.test.ts', 'lib/trust-provisions.test.ts'] }),
  // SEO P3: only the reviewed OG cards; preserve the fail-closed boundary for adjacent routes.
  affectedGroup('seo-p3-og-cards', /^nextjs\/app\/(?:opengraph-image\.tsx|(?:api|benchmarks|benchmarks\/gdp-pdf|changelog|demo|enterprise|evidence|privacy|refunds|security|solutions\/\[slug\]|sources|status|subprocessors|terms|trust)\/opengraph-image\.tsx)$/,
    { unitFiles: ['lib/og-card-frame.test.ts', 'lib/seo-surface.test.ts'] }),
  affectedGroup('ci-selector', /^(?:\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml|nextjs\/scripts\/(?:repair-[a-z-]+(?:\.test)?\.mjs|run-repair-check\.mjs|verify-repair-workflows\.mjs|launch-qa\/shard-count\.mjs|db\/(?:native-world-race(?:-ci)?|dropbox-source-stream-race)(?:\.test)?\.mjs|fixtures\/[A-Za-z0-9_.-]+\.json)|nextjs\/vitest\.repair-scope(?:\.async)?\.config\.ts)$/,
    { selector: true, unitFiles: [REPAIR_NODE_EVIDENCE_CONTRACT_FILE, REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE] }),
  affectedGroup('ci-selector', /^nextjs\/lib\/repair-node-evidence\.test\.mjs$/, { selector: true, unitFiles: [REPAIR_NODE_EVIDENCE_CONTRACT_FILE, REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE] }),
  affectedGroup('ci-selector', /^nextjs\/lib\/repair-node-gate-receipt\.test\.ts$/, { selector: true, unitFiles: [REPAIR_NODE_EVIDENCE_CONTRACT_FILE, REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE] }),
  // The exact global Vitest config only: selector/static checks, distinct from the Home owner; its content must pass
  // vitestDiscoveryConfigFailures at head or the map fails closed.
  affectedGroup('shared-test-discovery', /^nextjs\/vitest\.config\.ts$/, { selector: true }),
  affectedGroup('v2-world-router', new RegExp(`^(?:${exactPathAlternation(V2_WORLD_ROUTER_AFFECTED_PATHS)})$`),
    { unitFiles: V2_WORLD_ROUTER_AFFECTED_UNIT_FILES, database: true, databaseTests: ['supabase/tests/v2_world_catalog.sql'] }),
  affectedGroup('database-contract', /^supabase\/(?:migrations|tests|drafts)\/[A-Za-z0-9_./-]+\.sql$/, { unitFiles: ['lib/pgtap-fixtures.test.ts'], database: true, databaseTests: DATABASE_CONTRACT_DATABASE_TESTS }),
  // WO-CN-04 (Connect route table and plan quote): two pure modules and their suites. route-table is pinned to the capability manifest
  // by its own test; plan-quote reuses the existing intake quote functions and computes no price. Unit-only: no browser, database, worker or
  // build lane. Tier A copy (the quote's plain-language lines are a price statement), so never nativeReuse.
  affectedGroup('connect-route-quote', /^nextjs\/lib\/connect\/(?:route-table|plan-quote)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/connect/route-table.test.ts', 'lib/connect/plan-quote.test.ts'] }),
  // WO-CN-12A / WO-CN-08 (the Connect screens): /connect/agent and /connect/device (each behind its own exact-true flag, default off),
  // the components they mount (read-access cards, bridge install card, This computer, limits, plans, approval, device sign-in), the pure
  // logic under them (envelope, approval gating, bridge release reader, page flags, the port seam and its sample adapter) and the Korean
  // consent sentences with their locale lookup. Tier A for copy and consent, B for layout, so never nativeReuse. The unit suites render the
  // markup and hold the wording, the parity of the two languages and the failure paths; the browser spec drives the sample-data build on the
  // fixture server (phone widths, keyboard, reduced motion).
  affectedGroup('connect-ui', /^nextjs\/(?:app\/connect\/(?:agent|device)\/page\.tsx|components\/connect(?:-agent)?\/[A-Za-z0-9.-]+|lib\/connect\/(?:agent-page-flag|approval|bridge-release|cn-int-contract\.test|envelope|ui-fixture|ui-port|ui-logic\.test|consent-ko|consent-locale(?:\.test)?|ui\/(?:agent-page|connect-ui)\.test)\.ts|e2e\/connect-agent\.spec\.ts)$/,
    { unitFiles: ['lib/connect/cn-int-contract.test.ts', 'lib/connect/consent-locale.test.ts', 'lib/connect/ui-logic.test.ts', 'lib/connect/consent.test.ts', 'lib/connect/host-setup.test.ts', 'lib/connect/ui/agent-page.test.ts', 'lib/connect/ui/connect-ui.test.ts'],
      browserFiles: ['e2e/connect-agent.spec.ts'] }),
  // Always-on World Rules: the user-side rule files /connect and /docs/mcp print. The suite holds their wording and the two pages that show them.
  affectedGroup('connect-world-rules', /^nextjs\/lib\/connect\/world-rules(?:\.test)?\.ts$/,
    { unitFiles: ['lib/connect/world-rules.test.ts', 'lib/docs-content.test.ts', 'lib/v34/routes-connect.test.ts'], nativeReuse: false }),
  affectedGroup('native-harness-docs', /^docs\/integration\/NATIVE_WORLD_[A-Z_]+\.md$/),
  affectedGroup('repository-docs', /^(?:docs\/(?!integration\/NATIVE_WORLD_)[A-Za-z0-9_./-]+\.md|[A-Za-z0-9_.-]+\.md)$/, { nativeReuse: true }),
  // ask-answerability-e2: the 10 exact paths above select 2 direct suites and no browser suite.
  affectedGroup('ask-answerability-e2', new RegExp(`^nextjs/(?:${exactPathAlternation(ASK_ANSWERABILITY_E2_AFFECTED_PATHS)})$`),
    { unitFiles: ASK_ANSWERABILITY_E2_AFFECTED_UNIT_FILES }),
  // jev-ops-triage-j13: the 2 exact paths above select 1 direct suite and no browser suite.
  affectedGroup('jev-ops-triage-j13', new RegExp(`^nextjs/(?:${exactPathAlternation(JEV_OPS_TRIAGE_J13_AFFECTED_PATHS)})$`),
    { unitFiles: JEV_OPS_TRIAGE_J13_AFFECTED_UNIT_FILES }),
  // ask-claim-grounding-j10: the 7 exact paths above select 4 direct suites and no browser suite.
  affectedGroup('ask-claim-grounding-j10', new RegExp(`^nextjs/(?:${exactPathAlternation(ASK_CLAIM_GROUNDING_J10_AFFECTED_PATHS)})$`),
    { unitFiles: ASK_CLAIM_GROUNDING_J10_AFFECTED_UNIT_FILES }),
  affectedGroup('onboarding-recommend-j12', new RegExp(`^nextjs/(?:${exactPathAlternation(ONBOARDING_RECOMMEND_J12_AFFECTED_PATHS)})$`),
    { unitFiles: ONBOARDING_RECOMMEND_J12_AFFECTED_UNIT_FILES }),
  // s56 Ask relevance floor: the gate and its suite; the route suite pins the abstention it serves. Product code, so never nativeReuse.
  affectedGroup('ask-relevance-floor-s56', /^nextjs\/lib\/ask-relevance-gate(?:\.test)?\.ts$/,
    { unitFiles: ['lib/ask-relevance-gate.test.ts', 'lib/ask-route-limits.test.ts'] }),
  // jev-j07-pair-s56: the 2 exact paths above select 1 direct suite and no browser suite.
  affectedGroup('jev-j07-pair-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(JEV_J07_PAIR_S56_AFFECTED_PATHS)})$`),
    { unitFiles: JEV_J07_PAIR_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('ask-vision-route-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(ASK_VISION_ROUTE_S56_AFFECTED_PATHS)})$`),
    { unitFiles: ASK_VISION_ROUTE_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('mcp-apps-cards-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(MCP_APPS_CARDS_S56_AFFECTED_PATHS)})$`),
    { unitFiles: MCP_APPS_CARDS_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('hardest-cases-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(HARDEST_CASES_S56_AFFECTED_PATHS)})$`),
    { unitFiles: HARDEST_CASES_S56_AFFECTED_UNIT_FILES }),
  affectedGroup('v34-home-proof-stage-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(HOME_PROOF_STAGE_S56_AFFECTED_PATHS)})$`),
    { unitFiles: HOME_PROOF_STAGE_S56_AFFECTED_UNIT_FILES, browserFiles: HOME_LAUNCH_S56_AFFECTED_BROWSER_FILES }),
  affectedGroup('v34-home-launch-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(HOME_LAUNCH_S56_AFFECTED_PATHS)})$`),
    { unitFiles: HOME_LAUNCH_S56_AFFECTED_UNIT_FILES, browserFiles: HOME_LAUNCH_S56_AFFECTED_BROWSER_FILES }),
  affectedGroup('v34-home-memory-chart-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(HOME_MEMORY_CHART_S56_AFFECTED_PATHS)})$`),
    { unitFiles: HOME_MEMORY_CHART_S56_AFFECTED_UNIT_FILES, browserFiles: HOME_LAUNCH_S56_AFFECTED_BROWSER_FILES }),
  affectedGroup('compare-visuals-s56', new RegExp(`^nextjs/(?:${exactPathAlternation(COMPARE_VISUALS_S56_AFFECTED_PATHS)})$`),
    { unitFiles: COMPARE_VISUALS_S56_AFFECTED_UNIT_FILES }),
  // library-organize-b2 (W2-B2): the 3 exact paths above select 2 direct suites and no browser suite.
  affectedGroup('library-organize-b2', new RegExp(`^nextjs/(?:${exactPathAlternation(LIBRARY_ORGANIZE_B2_AFFECTED_PATHS)})$`),
    { unitFiles: LIBRARY_ORGANIZE_B2_AFFECTED_UNIT_FILES }),
  // w2-d-intake-stage1 (W2-D): the 3 exact repo-relative paths above select 2 direct suites and no browser suite.
  affectedGroup('w2-d-intake-stage1', new RegExp(`^(?:${exactPathAlternation(W2_D_INTAKE_STAGE1_AFFECTED_PATHS)})$`),
    { unitFiles: W2_D_INTAKE_STAGE1_AFFECTED_UNIT_FILES }),
  affectedGroup('ceiling-stage-1b', new RegExp(`^(?:${exactPathAlternation(CEILING_STAGE_1B_AFFECTED_PATHS)})$`),
    { unitFiles: CEILING_STAGE_1B_AFFECTED_UNIT_FILES }),
  // Intake UX (feat/ux-intake-improvements, 2026-12-08): the two client modules that retry one broken transfer and hand the files
  // that did not arrive back to the uploader, with their two suites. lib/upload-transfer.ts keeps its ceiling-stage-1b owner by exact
  // path; lib/workspace-failure-copy.ts, app/workspace/page.tsx and components/pipeline-board.tsx keep their existing owners. Unit-only:
  // the workspace browser suite these screens sit in is already selected by workspace-lifecycle, and pipeline-board has no reviewed
  // Repair project row. Product intake behaviour, so never nativeReuse.
  affectedGroup('ux-intake', /^nextjs\/lib\/upload-(?:retry(?:\.test)?|transfer\.test)\.ts$/,
    { unitFiles: ['lib/upload-retry.test.ts', 'lib/upload-transfer.test.ts'] }),
  // large-source-intake-copy (ADR-0006): the 4 exact paths above select 4 direct suites and no browser suite.
  affectedGroup('large-source-intake-copy', new RegExp(`^(?:${exactPathAlternation(LARGE_SOURCE_INTAKE_COPY_AFFECTED_PATHS)})$`),
    { unitFiles: LARGE_SOURCE_INTAKE_COPY_AFFECTED_UNIT_FILES }),
  // MCP npm package (2026-12-10, PR #319): the draft tavonel-mcp package
  // (server copy, bin wrapper, sync/smoke scripts, package manifest, README
  // and LICENSE) and the suites that hold the server it ships. A new public
  // distribution, so never nativeReuse.
  affectedGroup('mcp-npm-package',
    /^packages\/tavonel-mcp\/.+$/,
    { unitFiles: ['lib/developer-distribution.test.ts', 'lib/mcp-server.test.ts'] }),
  // MCP Registry domain auth (2026-12-10, PR #318): the HTTP proof file, the
  // generator/validator scripts, the registry entry and the suite that holds
  // them. A new public endpoint, so never nativeReuse.
  affectedGroup('mcp-registry-auth',
    /^(?:nextjs\/(?:lib\/mcp-registry-auth\.test\.ts|public\/\.well-known\/mcp-registry-auth|scripts\/mcp-registry\/(?:generate|validate)-mcp-registry-auth\.mjs)|server\.json)$/,
    { unitFiles: ['lib/mcp-registry-auth.test.ts'] }),
  // Ops gaps (2026-12-10): server-only Sentry wiring (off without SENTRY_DSN), the shared Resend sender the contact route now
  // calls, and the global error boundary that hands an error to Sentry behind the same gate. Their suites, plus the contact
  // route's, which sends through the helper. A runtime/instrumentation change, so never nativeReuse.
  affectedGroup('ops-gaps-20261210',
    /^nextjs\/(?:instrumentation\.ts|app\/global-error\.tsx|lib\/(?:send-mail|sentry-server)(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/contact-route.test.ts', 'lib/send-mail.test.ts', 'lib/sentry-server.test.ts'] }),
  // PR #580: the inline SVG diagrams on /compiler and /platform, their shared frame and the suites that read them. Product UI, so never nativeReuse.
  affectedGroup('route-diagrams', /^nextjs\/(?:components\/v34\/(?:routes\/(?:compiler\/compiler|platform\/platform)-diagrams-art\.tsx|ui\/diagram(?:\.module\.css|\.tsx))|lib\/v34\/route-diagrams\.test\.ts)$/,
    { unitFiles: ['lib/v34/proof-surface-crawl.test.ts', 'lib/v34/route-diagrams.test.ts', 'lib/v34/routes-compiler.test.ts', 'lib/v34/routes-platform.test.ts'] }),
  // UI/UX overhaul PR-0 (2026-12-11): every raster the marketing surfaces may serve, addressed by directory and
  // extension rather than by name, because the World poster and the evidence crops are content-addressed files a build
  // script writes. The suite fails on a file over the 60 KB budget, on a format outside AVIF/WebP, or on a file the
  // licence manifest does not name. Product visuals, so never nativeReuse.
  affectedGroup('v34-visual-assets',
    /^nextjs\/public\/(?:v34|evidence)\/[^/]+\.(?:avif|webp)$/,
    { unitFiles: ['lib/v34/visual-assets.test.ts'] }),
  // SOTAWIRE measurement route and default-OFF switchboard (PR #460, 2026-12-18): the measurement-only
  // route is closed unless its env gate is set, and every SOTA module is inert without an explicit input.sota.
  // Runtime gate (2026-12-22): sota-rollout.ts, the only fail-closed env path from Ask/Search to input.sota (docs-v1 / memory-v1).
  // Its own suites (including the flag-off golden) run here; retrieval-pipeline, retrieval-profile and
  // route-classification already have owners of their own.
  affectedGroup('sotawire-measurement',
    /^nextjs\/(?:app\/api\/internal\/sota-measurement\/search\/route\.ts|docs\/research\/SOTA1_MEMORY_DESIGN_2026-12-13\.md|lib\/__fixtures__\/sota-wiring\/[A-Za-z0-9_.-]+\.(?:json|ts)|lib\/(?:conversation-turns|exact-terms|multihop-planning|relative-date|temporal-validity|sota-measurement|sota-wiring|sota-rollout|sota-reader|sota-reader-wiring)(?:\.test)?\.ts|lib\/ask-sota-reader\.test\.ts|lib\/(?:retrieval-sota-flag-matrix|retrieval-sota-flag-off|retrieval-sota-wiring|sota-measurement-route|sota-rollout-routes|sota-wiring)\.test\.ts)$/,
    { unitFiles: ['lib/conversation-turns.test.ts', 'lib/exact-terms.test.ts', 'lib/multihop-planning.test.ts', 'lib/relative-date.test.ts', 'lib/retrieval-sota-flag-matrix.test.ts', 'lib/retrieval-sota-flag-off.test.ts', 'lib/retrieval-sota-wiring.test.ts', 'lib/sota-measurement-route.test.ts', 'lib/sota-reader.test.ts', 'lib/sota-reader-wiring.test.ts', 'lib/ask-sota-reader.test.ts', 'lib/sota-rollout.test.ts', 'lib/sota-rollout-routes.test.ts', 'lib/sota-wiring.test.ts', 'lib/temporal-validity.test.ts'] }),
  // Retrieval SOTA (2026-12-19, PR #461): sota-fusion source/test, the ablation
  // dry test and the shared lexical tokenizer added in PR #466 (its own suite plus
  // every suite that imports it directly). PR #474 adds Anchor-3 packing: its own
  // suite and the SOTA wiring integration suite that drives the real pipeline.
  // Patch 3 (2026-12-19): local-ppr and link-expansion source/test.
  // Session channels (2026-12-21): session-channels source/test (opt-in sota.sessionChannels; R2 aggregation, R3 hop, R4/R5 evidence selection).
  // Source 1 shaping (2026-12-21): lexical-source-one source/test (opt-in sota.sourceOne; role-aware re-order and frame-phrase strip).
  // A1c (2026-12-21): query-hygiene source/test (opt-in sota.queryHygiene; query-side tokens for Source 1).
  // One unit per session (2026-12-21): session-unit-selection source/test (opt-in sota.oneUnitPerSession; final top-K selection rule).
  // Reranker fusion (2026-12-22): reranker-fusion source/test (opt-in sota.rerankerFusion, policy rrf1; needs oneUnitPerSession).
  // Retrieval-only logic, no route/DB/browser lane needed. Never nativeReuse.
  affectedGroup('retrieval-sota',
    /^nextjs\/lib\/(?:(?:local-ppr|link-expansion|sota-fusion|anchor-packing|lexical-source-one|query-hygiene|session-channels|session-unit-selection|reranker-fusion)(?:\.test)?|retrieval-sota-ablation-dry\.test|lexical-tokens(?:\.test)?)\.ts$/,
    { unitFiles: ['lib/anchor-packing.test.ts', 'lib/ask-evidence-window.test.ts', 'lib/lexical-source-one.test.ts', 'lib/lexical-tokens.test.ts', 'lib/link-expansion.test.ts', 'lib/local-ppr.test.ts', 'lib/multihop-planning.test.ts', 'lib/query-hygiene.test.ts', 'lib/reranker-fusion.test.ts', 'lib/retrieval-cd-characterisation.test.ts', 'lib/retrieval-pipeline-korean-smoke.test.ts', 'lib/retrieval-sota-ablation-dry.test.ts', 'lib/retrieval-sota-wiring.test.ts', 'lib/session-channels.test.ts', 'lib/session-unit-selection.test.ts', 'lib/sota-fusion.test.ts', 'lib/sota-wiring.test.ts'] }),
  // R1 user-turn dense (2026-12-21, s55 real-dense design 3.1): the pure text projection, and the three suites that
  // drive the opt-in companion profile through the REAL compile orchestrator, the profile builder/compatibility check and
  // the pipeline's dense channel (retrieval-compile.ts, retrieval-profile.ts, retrieval-store.ts and retrieval-pipeline.ts keep
  // their own owners). Retrieval-only logic with the network boundary stubbed; no route, DB or browser lane, and no migration:
  // the companion is a profile row plus embedding rows under the existing schema. Never nativeReuse.
  affectedGroup('retrieval-user-turn-dense',
    /^nextjs\/lib\/retrieval-(?:text-projection|profile-user-turn|compile-user-turn|pipeline-user-turn)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/retrieval-compile-user-turn.test.ts', 'lib/retrieval-pipeline-user-turn.test.ts', 'lib/retrieval-profile-user-turn.test.ts', 'lib/retrieval-text-projection.test.ts'] }),
  // s62 plan PR-5 (2027-01-03): the off and unwired profile-vector backfill and its suite, which also holds the
  // unit_id collision reproduction and drives the real compiler and store. No route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-vector-backfill',
    /^nextjs\/lib\/retrieval-vector-backfill(?:\.test)?\.ts$/,
    { unitFiles: ['lib/retrieval-vector-backfill.test.ts'] }),
  // C1 compile late-filtering (2026-12-19, Top 4 P1 of the deep research): pure compile-stage
  // contract for dual-role narrative preservation, retrieval key expansion and defensive JSON
  // unwrap. No route, DB, browser or worker lane; its own suite only. Never nativeReuse.
  affectedGroup('c1-compile-late-filter',
    /^nextjs\/lib\/compile-late-filter(?:\.test)?\.ts$/,
    { unitFiles: ['lib/compile-late-filter.test.ts'] }),
  // Retrieval temporal validity (2026-12-19, Patch 2): the ISO-day guard, the date-prefixed
  // rerank with its bounded temporal boost and chronological packing, and the suites that
  // hold them including the migration text check. Retrieval-only logic; no route, browser or
  // worker lane. The migration SQL keeps its database-contract owner. Never nativeReuse.
  // temporal-anchor (2026-12-21): question/session date anchoring and vague-window expansion, same logic family.
  affectedGroup('retrieval-temporal',
    /^nextjs\/lib\/(?:iso-day|temporal-anchor|temporal-rerank|retrieval-(?:pipeline-temporal|temporal-migration|temporal-units))(?:\.test)?\.ts$/,
    { unitFiles: ['lib/retrieval-pipeline-temporal.test.ts', 'lib/retrieval-temporal-migration.test.ts', 'lib/retrieval-temporal-units.test.ts', 'lib/temporal-anchor.test.ts', 'lib/temporal-rerank.test.ts'] }),
  // Retrieval session channels (2026-12-21, s55 R2/R3): the two text-level suites for the additive
  // session-search / session-hop RPC migration and its pgTAP fixture. SQL only, no application code
  // calls the RPCs yet, so there is no route, browser or worker lane. The migration, rollback draft and
  // fixture SQL keep their database-contract owner, whose rehearsal executes the fixture. Never nativeReuse.
  // v2 PR-A (2026-12-29): workspace entity registry, document tags and the period model, off and unwired. Pure modules,
  // one additive migration with its rollback draft and pgTAP fixture. No route or browser lane. Never nativeReuse.
  affectedGroup('v2-entity-registry',
    /^(?:nextjs\/lib\/v2-(?:entity-registry-config|entity-registry-migration\.test|(?:entity-resolution|period-model)(?:\.test)?)\.ts|supabase\/(?:migrations\/20261229041000_v2_entity_registry|tests\/v2_entity_registry|drafts\/rollback-20261229041000-v2-entity-registry)\.sql)$/,
    { unitFiles: ['lib/v2-entity-registry-migration.test.ts', 'lib/v2-entity-resolution.test.ts', 'lib/v2-period-model.test.ts'],
      database: true, databaseTests: ['supabase/tests/v2_entity_registry.sql'] }),
  // P0 (2026-12-28): the trial workspace's billing account placeholder (migration 20261227210000). It replaces the trial
  // bootstrap and both plan meters, so the rehearsal runs its own fixture and the meter fixture it must not change.
  affectedGroup('trial-billing-account-s56',
    /^(?:nextjs\/lib\/trial-billing-account-migration\.test\.ts|supabase\/(?:migrations\/20261227210000_trial_billing_account_placeholder|tests\/trial_billing_account_placeholder|drafts\/rollback-20261227210000-trial-billing-account-placeholder)\.sql)$/,
    { unitFiles: ['lib/trial-billing-account-migration.test.ts'], database: true,
      databaseTests: ['supabase/tests/trial_billing_account_placeholder.sql', 'supabase/tests/meter_unplanned_billing_row.sql',
        'supabase/tests/intake_admission_rearm.sql', 'supabase/tests/intake_admission_rearm_checks.sql'] }),
  // Warmup bug 6.2 (2026-12-31): reserve_foundation_compute_v3 arms a lapsed, unconfirmed hold again. The migration, its
  // rollback draft and the PGlite suite; the rehearsal runs the pgTAP fixtures that call the function. Never nativeReuse.
  affectedGroup('compute-reservation-rearm',
    /^(?:nextjs\/lib\/compute-reservation-rearm-sql\.test\.ts|supabase\/(?:migrations\/20261231020000_compute_reservation_rearm|drafts\/rollback-20261231020000-compute-reservation-rearm)\.sql)$/,
    { unitFiles: ['lib/billing-ledger-replay.test.ts', 'lib/compute-reservation-fit.test.ts', 'lib/compute-reservation-rearm-sql.test.ts', 'lib/compute-reservation.test.ts', 'lib/tenant-key-contract.test.ts'],
      database: true, databaseTests: ['supabase/tests/billing_reconciliation.sql', 'supabase/tests/foundation_included_page_expiry.sql',
        'supabase/tests/foundation_intake_approval.sql', 'supabase/tests/foundation_page_meter.sql',
        'supabase/tests/trial_billing_account_placeholder.sql', 'supabase/tests/workspace_payer_for_members.sql'] }),
  affectedGroup('retrieval-session-channels',
    /^nextjs\/lib\/retrieval-session-channels-(?:migration|fixture)\.test\.ts$/,
    { unitFiles: ['lib/retrieval-session-channels-fixture.test.ts', 'lib/retrieval-session-channels-migration.test.ts'] }),
  // Retrieval compile-time temporal annotation (2026-12-20, PR #496): the compile orchestrator passes
  // annotateText to compileRetrievalUnits so relative dates resolve against session headings. Its own
  // suite plus the wiring and consumer suites that drive or mock the compile path. No route, DB or
  // browser lane needed. Never nativeReuse.
  affectedGroup('retrieval-compile-temporal',
    /^nextjs\/lib\/retrieval-compile(?:\.test)?\.ts$/,
    { unitFiles: ['lib/derived-data-admission.test.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/retrieval-compile.test.ts', 'lib/retrieval-index-status.test.ts'] }),
  // Retrieval index status (PR #760): the module that reads a World's index state and rebuilds it for the active
  // World. It selects the suites that run the real module, directly or through a route; a suite that only mocks it is
  // not listed. No route, DB or browser lane of its own. Never nativeReuse.
  affectedGroup('retrieval-index-status',
    /^nextjs\/lib\/retrieval-index-status\.ts$/,
    { unitFiles: ['lib/derived-data-admission.test.ts', 'lib/kqu-meter.test.ts', 'lib/member-projection-routes.test.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/retrieval-index-status.test.ts', 'lib/sota-measurement-route.test.ts', 'lib/sota-rollout-routes.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-activation-plan-gate.test.ts', 'lib/world-temporal-routes.test.ts'] }),
  // Large-World index batch planner (PR #762): the off, unwired config and planner plus their one suite. No runtime
  // importer yet, so no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-index-batch-plan',
    /^nextjs\/lib\/(?:large-world-config|retrieval-index-batch-plan(?:\.test)?)\.ts$/,
    { unitFiles: ['lib/retrieval-index-batch-plan.test.ts'] }),
  // Large-World PR2: the chunked-build resumer, its database ports (no route starts a build yet), its build-state
  // table and fixture, the unit_id collision regression and the structure-candidate order suite. The migration is checked by the database lane. Never nativeReuse.
  affectedGroup('retrieval-index-build-state',
    /^(?:nextjs\/lib\/(?:v2-retrieval-index-(?:ports|resumer)(?:\.test)?|retrieval-unit-id-collision\.test|retrieval-structure-order\.test)\.ts|supabase\/(?:migrations\/20261229050000_retrieval_index_build_state|tests\/retrieval_index_build_state|drafts\/rollback-20261229050000-retrieval-index-build-state)\.sql)$/,
    { unitFiles: ['lib/retrieval-structure-order.test.ts', 'lib/retrieval-unit-id-collision.test.ts', 'lib/tenant-key-contract.test.ts', 'lib/v2-retrieval-index-ports.test.ts', 'lib/v2-retrieval-index-resumer.test.ts'], database: true,
      databaseTests: ['supabase/tests/retrieval_index_build_state.sql', 'supabase/tests/service_role_grant_matrix.sql'] }),
  // World list naming and ordering (PR #764): two suite-only edits that had no owner. Each runs with the other; the
  // modules they cover keep their own owners. No route, DB or browser lane. Never nativeReuse.
  affectedGroup('world-list-suites',
    /^nextjs\/lib\/(?:world-discovery-freshness|world-store)\.test\.ts$/,
    { unitFiles: ['lib/world-discovery-freshness.test.ts', 'lib/world-store.test.ts'] }),
  // Compile job discovery and adaptive polling helpers (v2): a pure, unwired module plus its one suite, which pins
  // them to the store's states and the remote get_compile_status limit. No runtime importer, so no route, DB or
  // browser lane. Never nativeReuse.
  affectedGroup('v2-compile-jobs-ux',
    /^nextjs\/lib\/v2-compile-jobs-ux(?:\.test)?\.ts$/,
    { unitFiles: ['lib/v2-compile-jobs-ux.test.ts'] }),
// v2 MCP wiring: find_worlds, ask_across_worlds and list_compile_jobs (each behind its own flag, default off) with the
  // route suite that proves flag off, scope, workspace isolation and the member scope of GET /api/compile-jobs. Never nativeReuse.
  affectedGroup('v2-mcp-tools',
    /^nextjs\/lib\/(?:remote-mcp-v2-tools|v2-evidence-metadata)(?:\.test)?\.ts$/,
    { unitFiles: ['app/api/compile-jobs/route.test.ts', 'lib/remote-mcp-limits.test.ts', 'lib/remote-mcp-v2-tools.test.ts', 'lib/v2-compile-jobs-ux.test.ts', 'lib/v2-cross-world-verdict.test.ts', 'lib/v2-evidence-metadata.test.ts', 'lib/v2-world-router.test.ts'] }),
// Discovery counts (s57): GET /api/v1/discovery and the read-only MCP tool discover_sources (flag, default off), with the
  // suite that drives both through the real source list route and the limits pin. No browser or DB lane. Never nativeReuse.
  affectedGroup('s57-discovery',
    /^nextjs\/(?:app\/api\/v1\/discovery\/route\.ts|lib\/discovery-summary\.ts|lib\/remote-mcp-discover(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/remote-mcp-discover.test.ts', 'lib/remote-mcp-limits.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-classification.test.ts', 'lib/tenant-isolation-negative.test.ts'] }),
  // World proposal approval (s57 PR4): the MCP tool propose_worlds (flag, default off), the session-only approval route, its
  // page and the shared proposal-over-sources module, with the suite that drives the tool and the route. No DB
  // lane and no browser suite of its own. Never nativeReuse.
  affectedGroup('s57-propose-approval',
    /^nextjs\/(?:app\/api\/approvals\/proposal\/route\.ts|app\/workspace\/approvals\/proposal\/page\.tsx|components\/proposal-approval\.tsx|lib\/world-proposal-sources\.ts|lib\/remote-mcp-propose(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/remote-mcp-limits.test.ts', 'lib/remote-mcp-propose.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-classification.test.ts', 'lib/tenant-isolation-negative.test.ts', 'lib/world-proposal.test.ts'] }),
  // get_review (remote MCP, default off): the read shared with the agent MCP's get_review_status, the remote facade and its suite.
  // The agent suite pins the shared verdict. No DB or browser lane. Never nativeReuse.
  affectedGroup('remote-mcp-review',
    /^nextjs\/lib\/(?:remote-mcp-review|review-status)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/agent-mcp-tools-guidance.test.ts', 'lib/remote-mcp-review.test.ts'] }),
// /api/v1/collections/compile delegation contract (2026-12-20, PR #500): one exact test path that pins the
  // v1 alias forwarding to the canonical compile route. Selects itself; no browser or DB lane. Never nativeReuse.
  affectedGroup('v1-compile-delegation', /^nextjs\/lib\/v1-compile-delegation\.test\.ts$/,
    { unitFiles: ['lib/v1-compile-delegation.test.ts'] }),
  // Figure-label shaping for the SOTA BM25 channel (PR #583): figure-reference source/test, wired through the
  // retrieval pipeline. Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-figure-reference',
    /^nextjs\/lib\/figure-reference(?:\.test)?\.ts$/,
    { unitFiles: ['lib/figure-reference.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/sota-wiring.test.ts'] }),
  // Statement-title boost for the SOTA BM25 channel (s56): statement-title source/test, wired through sota-wiring and
  // the retrieval pipeline. Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-statement-title',
    /^nextjs\/lib\/statement-title(?:\.test)?\.ts$/,
    { unitFiles: ['lib/retrieval-pipeline.test.ts', 'lib/sota-wiring.test.ts', 'lib/statement-title.test.ts'] }),
  // Phrase-triggered financial concept expansion (2026-12-20, PR #526): query-side gross-margin aliases
  // wired into the retrieval pipeline. Its own suite plus the pipeline suite that covers the ON/OFF paths.
  // Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-financial-concept', /^nextjs\/lib\/financial-concept-expansion(?:\.test)?\.ts$/,
    { unitFiles: ['lib/financial-concept-expansion.test.ts', 'lib/retrieval-pipeline.test.ts'] }),
  // Trailing metric-fallback stripping (2026-12-20, PR #526): query-conditional clause removal on the search
  // query only. Its own suite plus the pipeline suite that exercises the rewritten queries. Never nativeReuse.
  affectedGroup('retrieval-query-conditional-clause', /^nextjs\/lib\/query-conditional-clause(?:\.test)?\.ts$/,
    { unitFiles: ['lib/query-conditional-clause.test.ts', 'lib/retrieval-pipeline.test.ts'] }),
  // OCR merged table label normalization (2026-12-20, PR #526): pure table-label alignment wired into
  // compileSectionViewUnits. Its own suite plus the retrieval-units suite that drives the compile path.
  // Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-table-normalization', /^nextjs\/lib\/table-normalization(?:\.test)?\.ts$/,
    { unitFiles: ['lib/table-normalization.test.ts', 'lib/retrieval-units.test.ts'] }),
  // Retrieval model registry contract (2026-12-20, PR #526): the legacy node:test file pins the production
  // selector/adapters and route wiring against the runtime config. The Repair Node runner does not register it,
  // so the registry and runtime suites it exercises are the executed checks here. Never nativeReuse.
  affectedGroup('retrieval-model-registry-contract', /^nextjs\/lib\/retrieval-model-registry\.test\.mjs$/,
    { unitFiles: ['lib/retrieval-registry-cutover.test.ts', 'lib/retrieval-runtime-config.test.ts'] }),
  // Route-level 404 metadata and the /trust jump index (2026-12-21, PR #530): the shared not-found head
  // (lib/not-found-metadata.ts) and the retired-URL stubs that carry it (/customers, /film-2/3/4,
  // /research/experiments), plus the explicit index entries PolicyJumpIndex now accepts for /trust.
  // Their two direct suites render the heads and the jump nav; unit-only, no browser, DB or worker lane.
  // Product UI and head output, so never nativeReuse.
  affectedGroup('routes-meta-404-cleanup',
    /^nextjs\/(?:app\/(?:customers|film-[234]|research\/experiments)\/page\.tsx|components\/policy-jump-index\.tsx|lib\/(?:not-found-metadata(?:\.test)?|trust-jump-index\.test)\.ts)$/,
    { unitFiles: ['lib/not-found-metadata.test.ts', 'lib/trust-jump-index.test.ts'] }),
  // Section list-continuation stitching (2026-12-21, Wave 2 R4 q-d02): query-time stitch of a
  // colon-terminated list lead-in fragment to its same-page reading-order continuation, wired
  // into the retrieval pipeline and store. Its own suite plus the pipeline/store suites that
  // drive it. Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-section-continuation', /^nextjs\/lib\/section-continuation(?:\.test)?\.ts$/,
    { unitFiles: ['lib/retrieval-pipeline.test.ts', 'lib/retrieval-store.test.ts', 'lib/section-continuation.test.ts'] }),
  // Wave 2 R4 reader/forensics bundle (2026-12-21): the q-b08 stale-table fixture, LoCoMo chunk
  // provenance recovery, reader-context stub filtering and their pipeline-level forensic suite.
  // Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-reader-forensics-r4',
    /^nextjs\/lib\/(?:__fixtures__\/qb08-table-unit\.ts|locomo-chunk-context(?:\.test)?\.ts|reader-context-stubs(?:\.test)?\.ts|retrieval-r4-abstain\.test\.ts)$/,
    { unitFiles: ['lib/financial-concept-expansion.test.ts', 'lib/locomo-chunk-context.test.ts', 'lib/reader-context-stubs.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/retrieval-r4-abstain.test.ts', 'lib/table-normalization.test.ts'] }),
  // Wave 2 R5 abstain forensics (2026-12-21): per-aspect winner selection and query-focused unit compaction
  // used by anchor packing, with the decomposition (PP&E / compound-name / stated-formula) and packing suites
  // they compose with. Retrieval-only logic; no route, DB or browser lane. Never nativeReuse.
  affectedGroup('retrieval-aspect-packing-r5',
    /^nextjs\/lib\/(?:aspect-winners|unit-compaction)(?:\.test)?\.ts$/,
    { unitFiles: ['lib/anchor-packing.test.ts', 'lib/aspect-winners.test.ts', 'lib/multihop-planning.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/retrieval-r4-abstain.test.ts', 'lib/unit-compaction.test.ts'] }),
  // Wave 2 R5 claim-sentence splitting (2026-12-21): the abbreviation-aware sentence splitter the
  // compiler's claim extractor uses ("FIG. 1" no longer splits at the full stop). Its own suite plus
  // the compiler and retrieval-unit suites that drive claim extraction. Retrieval-only logic; no
  // route, DB or browser lane. Never nativeReuse.
  // 40Q audit F5 (2026-12-21) adds the claim length policy beside it (claim-length.ts: an over-500-character
  // sentence is cut at clause boundaries instead of dropped), and the compiler suite that pins it end to end.
  affectedGroup('retrieval-claim-sentences', /^nextjs\/lib\/(?:claim-(?:sentences|length)(?:\.test)?|collection-compiler\.test)\.ts$/,
    { unitFiles: ['lib/claim-length.test.ts', 'lib/claim-sentences.test.ts', 'lib/collection-compiler.test.ts', 'lib/retrieval-units.test.ts'] }),
  // World-graph field counts (2026-12-21): the per-filing claim counts the opening films' field splits its
  // clusters by are read off the compiled Explore sample, so they move with the claim splitter. The graph
  // suite pins the proportions; the sample and solution-proof suites pin the counts they are quoted from.
  // Pure data over the sample, no route, DB or browser lane. Never nativeReuse.
  affectedGroup('world-graph-field-counts', /^nextjs\/lib\/world-graph(?:\.test)?\.ts$/,
    { unitFiles: ['lib/explore-sample.test.ts', 'lib/solution-proof-sample.test.ts', 'lib/world-graph.test.ts'] }),
  // Home proof-trace locator crop (PR #587): the snippet record and the committed source-page crop it names.
  // Product UI, so never nativeReuse; the home route suites render it. The retired NACA name stays so its removal is owned.
  affectedGroup('v34-home-locator-snippet',
    /^nextjs\/(?:lib\/v34\/proof-locator-snippet\.ts|public\/proof-collection\/snippets\/(?:nist-sp800-53-r520-changes-p001-sa24|naca-rm-l50c03-p001-title)\.webp)$/,
    { unitFiles: ['lib/v34/home-bands.test.ts', 'lib/v34/home-page.test.ts', 'lib/v34/proof-surface-crawl.test.ts', 'lib/v34/route-bodies.test.ts'] }),
  // P0 dark unification (2026-12-21, PR #527): the two endpoints that move onto the one dark ground
  // (#0b1012) and had no owner. app/auth/callback/layout.tsx declares the callback's viewport themeColor
  // and is read by the page-metadata suite; components/change-inbox.module.css is the inbox panel's
  // module sheet, read by the workspace mobile layout suite and the change-inbox suite. The v34 token
  // suites pin the deep ground and theme-color literal those two files now agree with. Product UI, so
  // never nativeReuse; no browser, database or worker lane.
  affectedGroup('p0-dark-unify',
    /^nextjs\/(?:app\/auth\/callback\/layout\.tsx|components\/change-inbox\.module\.css)$/,
    { unitFiles: ['lib/page-metadata.test.ts', 'lib/workspace-mobile-layout.test.ts', 'lib/change-inbox.test.ts', 'lib/v34/tokens.test.ts', 'lib/v34/route-metadata.test.ts'] }),
  // v2 PR-C (2026-12-29): the cross-World verdict engine, off and unwired, its answer and citation tables with their
  // rollback draft and pgTAP fixture. No route or browser lane. Never nativeReuse.
  affectedGroup('v2-cross-world-ask',
    /^(?:nextjs\/lib\/v2-cross-world-(?:config|migration\.test|verdict(?:\.test)?)\.ts|supabase\/(?:migrations\/20261229070000_v2_cross_world_answers|tests\/v2_cross_world_answers|drafts\/rollback-20261229070000-v2-cross-world-answers)\.sql)$/,
    { unitFiles: ['lib/tenant-key-contract.test.ts', 'lib/v2-cross-world-migration.test.ts', 'lib/v2-cross-world-verdict.test.ts'],
      database: true, databaseTests: ['supabase/tests/v2_cross_world_answers.sql'] }),
  // v2 wiring track 3 (2026-12-29): source and workspace deletion for the ten v2 tables, its rollback draft, fixtures and
  // the grant matrix rows. SQL and one suite, no application code. No route or browser lane. Never nativeReuse.
  affectedGroup('v2-deletion-sweep',
    /^(?:nextjs\/lib\/v2-deletion-sweep-migration\.test\.ts|supabase\/(?:migrations\/20261229080000_v2_deletion_sweep|tests\/v2_deletion_sweep|drafts\/rollback-20261229080000-v2-deletion-sweep)\.sql)$/,
    { unitFiles: ['lib/remote-mcp-audit-migration.test.ts', 'lib/tenant-key-contract.test.ts', 'lib/v2-deletion-sweep-migration.test.ts'],
      database: true, databaseTests: ['supabase/tests/service_role_grant_matrix.sql', 'supabase/tests/v2_deletion_sweep.sql'] }),
  // v2 wiring track 4 (2026-12-29): the PostgREST repositories for the World catalog and entity registry, behind
  // their flags and imported by no route. One suite covers both and checks their requests against the migrations.
  affectedGroup('v2-store-adapters',
    /^nextjs\/lib\/v2-(?:postgrest|entity-registry-store|world-catalog-store|store-adapters\.test)\.ts$/,
    { unitFiles: ['lib/tenant-key-contract.test.ts', 'lib/v2-store-adapters.test.ts'] }),
  // s56 PR4 (2026-12-30): the sharded-corpus planner, shard enqueue dispatcher, turn runner, plan sync, port bindings and tick behind TAVONEL_CORPUS_REDUCE, and the
  // runtime supplies and cron route that call them; compile-job-store reads only the flag, and its buildKey identity is covered by the two compile suites.
  affectedGroup('v2-corpus-reduce', /^nextjs\/(?:lib\/v2-corpus-reduce(?:-(?:discovery|dispatch|job|parts|planner-sync|ports|refusals|retrieval|runner|runtime|tick-route))?(?:\.test)?\.ts|lib\/compile-job-store\.test\.ts|app\/api\/internal\/corpus-reduce-tick\/route\.ts)$/,
    { unitFiles: ['lib/compile-job-idempotency.test.ts', 'lib/compile-job-store.test.ts', 'lib/v2-corpus-reduce-activate.test.ts', 'lib/v2-corpus-reduce-discovery.test.ts', 'lib/v2-corpus-reduce-dispatch.test.ts', 'lib/v2-corpus-reduce-job.test.ts', 'lib/v2-corpus-reduce-parts.test.ts', 'lib/v2-corpus-reduce-planner-sync.test.ts', 'lib/v2-corpus-reduce-ports.test.ts', 'lib/v2-corpus-reduce-refusals.test.ts', 'lib/v2-corpus-reduce-retrieval.test.ts', 'lib/v2-corpus-reduce-runner.test.ts', 'lib/v2-corpus-reduce-runtime.test.ts', 'lib/v2-corpus-reduce-tick-route.test.ts', 'lib/v2-corpus-reduce.test.ts'] }),
  // s56 (2026-12-30): the stored corpus_reduce plan (repository, migration, rollback draft, fixtures and grant matrix row),
  // behind TAVONEL_CORPUS_REDUCE and imported by no route. No browser lane. Never nativeReuse.
  affectedGroup('v2-corpus-reduce-store',
    /^(?:nextjs\/lib\/v2-corpus-reduce-store(?:\.test)?\.ts|supabase\/(?:migrations\/20261230020000_v2_corpus_reduce_plans|migrations\/20261231010000_v2_corpus_reduce_review_blocked|tests\/v2_corpus_reduce_plans|drafts\/rollback-20261230020000-v2-corpus-reduce-plans|drafts\/rollback-20261231010000-v2-corpus-reduce-review-blocked)\.sql)$/,
    { unitFiles: ['lib/remote-mcp-audit-migration.test.ts', 'lib/tenant-key-contract.test.ts', 'lib/v2-corpus-reduce-store.test.ts'],
      database: true, databaseTests: ['supabase/tests/service_role_grant_matrix.sql', 'supabase/tests/v2_corpus_reduce_plans.sql'] }),
  // s56 (2026-12-30): the atomic activation RPC for a corpus_reduce revision, its wrapper, rollback draft and suite, behind
  // TAVONEL_CORPUS_REDUCE and imported by no route. No browser lane. Never nativeReuse.
  affectedGroup('v2-corpus-reduce-activate',
    /^(?:nextjs\/lib\/v2-corpus-reduce-activate(?:\.test)?\.ts|supabase\/(?:migrations\/20261230030000_v2_corpus_reduce_activate_rpc|drafts\/rollback-20261230030000-v2-corpus-reduce-activate-rpc)\.sql)$/,
    { unitFiles: ['lib/remote-mcp-audit-migration.test.ts', 'lib/tenant-key-contract.test.ts', 'lib/v2-corpus-reduce-activate.test.ts', 'lib/v2-corpus-reduce-ports.test.ts'],
      database: true, databaseTests: ['supabase/tests/service_role_grant_matrix.sql'] }),
  // s59 P0-1 (2027-01-01): direct-upload succession and the superseded warning on list and ask. The migration, its
  // rollback draft, both libraries and their suite; the confirm, list and ask routes are endpoints owned elsewhere
  // and their suites run here too. Never nativeReuse.
  affectedGroup('source-replacement-s59',
    /^(?:nextjs\/lib\/source-replacement(?:-notice|\.test)?\.ts|supabase\/(?:migrations\/20270101080000_source_replacements|drafts\/rollback-20270101080000-source-replacements)\.sql)$/,
    { unitFiles: ['lib/source-replacement.test.ts', 'lib/tenant-key-contract.test.ts'],
      database: true, databaseTests: ['supabase/tests/service_role_grant_matrix.sql'] }),
  // s62 P0-2 (2027-01-02): the superseded-source banner on the workspace World and Ask screens, and its render suite.
  affectedGroup('source-superseded-banner-s62',
    /^nextjs\/(?:components\/workspace\/source-superseded-banner\.tsx|lib\/source-superseded-banner\.test\.ts)$/,
    { unitFiles: ['lib/source-superseded-banner.test.ts', 'lib/source-replacement.test.ts'] }),
  // s59 P1-3b (2027-01-02): the optional upload file name and its MCP display. The draft migration, its rollback, the
  // store, the facade and their suite; the confirm and MCP routes are endpoints owned elsewhere. s62: plus the web send switch. Never nativeReuse.
  affectedGroup('source-display-name-s59',
    /^(?:nextjs\/lib\/(?:source-display-name(?:\.test)?|display-filename-rollout(?:\.test)?|remote-mcp-source-names)\.ts|supabase\/(?:migrations\/20270101100000_source_display_names|drafts\/rollback-20270101100000-source-display-names)\.sql)$/,
    { unitFiles: ['lib/display-filename-rollout.test.ts', 'lib/source-display-name.test.ts', 'lib/remote-mcp.test.ts', 'lib/tenant-key-contract.test.ts'],
      database: true, databaseTests: ['supabase/tests/service_role_grant_matrix.sql'] }),
  // s59 (2027-01-01): the /api/mcp timeout watchdog, armed by the limiter check. No route, browser or database lane. Never nativeReuse.
  affectedGroup('s59-mcp-call-watchdog', /^nextjs\/lib\/remote-mcp-call-watchdog(?:\.test)?\.ts$/,
    { unitFiles: ['lib/remote-mcp-audit-store.test.ts', 'lib/remote-mcp-call-watchdog.test.ts', 'lib/remote-mcp-limits.test.ts', 'lib/remote-mcp-observability.test.ts'] }),
  // s57 PR3 (2027-01-01): the deterministic World proposal library, imported by no route yet; usage-pricing prices its cost range.
  // No browser or database lane. Never nativeReuse.
  affectedGroup('mcp-world-proposal', /^nextjs\/lib\/world-proposal(?:\.test)?\.ts$/,
    { unitFiles: ['lib/usage-pricing.test.ts', 'lib/world-proposal.test.ts'] }),
  // v35-library-eval: the 15 exact paths above select 7 direct suites and no browser suite.
  affectedGroup('v35-library-eval', new RegExp(`^(?:${exactPathAlternation(V35_LIBRARY_EVAL_AFFECTED_PATHS)})$`),
    { unitFiles: V35_LIBRARY_EVAL_AFFECTED_UNIT_FILES }),
  // v35-compile-job-ledger: the 15 exact paths above select 8 direct suites and no browser suite.
  affectedGroup('v35-compile-job-ledger', new RegExp(`^(?:${exactPathAlternation(V35_COMPILE_JOB_LEDGER_AFFECTED_PATHS)})$`),
    { unitFiles: V35_COMPILE_JOB_LEDGER_AFFECTED_UNIT_FILES }),
  // v35-compile-job-ledger-sql: the 17 exact paths above select 9 direct suites and no browser suite.
  affectedGroup('v35-compile-job-ledger-sql', new RegExp(`^(?:${exactPathAlternation(V35_COMPILE_JOB_LEDGER_SQL_AFFECTED_PATHS)})$`),
    { unitFiles: V35_COMPILE_JOB_LEDGER_SQL_AFFECTED_UNIT_FILES }),
  // v35-workspace-policy-epoch: the 8 exact paths above select 5 direct suites and no browser suite.
  affectedGroup('v35-workspace-policy-epoch', new RegExp(`^(?:${exactPathAlternation(V35_WORKSPACE_POLICY_EPOCH_AFFECTED_PATHS)})$`),
    { unitFiles: V35_WORKSPACE_POLICY_EPOCH_AFFECTED_UNIT_FILES }),
  // v35-workflow-mcp: the 15 exact paths above select 10 direct suites and no browser suite.
  affectedGroup('v35-workflow-mcp', new RegExp(`^(?:${exactPathAlternation(V35_WORKFLOW_MCP_AFFECTED_PATHS)})$`),
    { unitFiles: V35_WORKFLOW_MCP_AFFECTED_UNIT_FILES }),
  affectedGroup('v37-workflow-mcp-ontology', new RegExp(`^(?:${exactPathAlternation(V37_WORKFLOW_MCP_ONTOLOGY_AFFECTED_PATHS)})$`),
    { unitFiles: V37_WORKFLOW_MCP_ONTOLOGY_AFFECTED_UNIT_FILES }),
  // v35-workflow-mcp-durable: the 30 exact paths above select 12 direct suites and no browser suite.
  affectedGroup('v35-workflow-mcp-durable', new RegExp(`^(?:${exactPathAlternation(V35_WORKFLOW_MCP_DURABLE_AFFECTED_PATHS)})$`),
    { unitFiles: V35_WORKFLOW_MCP_DURABLE_AFFECTED_UNIT_FILES }),
  // v35-workflow-mcp-epoch: the 6 exact paths above select 3 direct suites and no browser suite.
  affectedGroup('v35-workflow-mcp-epoch', new RegExp(`^(?:${exactPathAlternation(V35_WORKFLOW_MCP_EPOCH_AFFECTED_PATHS)})$`),
    { unitFiles: V35_WORKFLOW_MCP_EPOCH_AFFECTED_UNIT_FILES }),
  // v35-workflow-mcp-sources: the 13 exact paths above select 11 direct suites and no browser suite.
  affectedGroup('v35-workflow-mcp-sources', new RegExp(`^(?:${exactPathAlternation(V35_WORKFLOW_MCP_SOURCES_AFFECTED_PATHS)})$`),
    { unitFiles: V35_WORKFLOW_MCP_SOURCES_AFFECTED_UNIT_FILES }),
  // No coloured left-accent bars (2026-12-21, PR #559): the four endpoints the sweep touched that had no owner.
  // lib/no-left-accent-bars.test.ts is the new guard that reads every stylesheet for a coloured single-edge
  // left border; components/compile-stage.module.css, landing-v2/compiler-specimen.module.css and
  // landing-v2/scenes/proof.module.css are module sheets it scans. The compile-stage suite reads its own sheet.
  // Product UI, so never nativeReuse; no browser, database or worker lane.
  affectedGroup('no-left-accent-bars',
    /^nextjs\/(?:lib\/no-left-accent-bars\.test\.ts|components\/(?:compile-stage|landing-v2\/compiler-specimen|landing-v2\/scenes\/proof)\.module\.css)$/,
    { unitFiles: ['lib/no-left-accent-bars.test.ts', 'components/compile-stage.test.tsx'] }),
  // Domain proofs for /engineering and /research (PR #584): the two proof cards, their sheet and data module.
  // Product UI, so never nativeReuse; the route suites and the v34 sheet contracts read them.
  affectedGroup('v34-domain-proofs',
    /^nextjs\/(?:components\/v34\/bands\/(?:claim-trace\.tsx|control-revision-diff\.tsx|domain-proof\.module\.css)|lib\/v34\/domain-proofs(?:\.test)?\.ts)$/,
    { unitFiles: ['lib/v34/domain-proofs.test.ts', 'lib/v34/routes-engineering.test.ts', 'lib/v34/routes-research.test.ts', 'lib/v34/evidence-band.test.ts', 'lib/v34/link-rows.test.ts', 'lib/v34/css-containment.test.ts', 'lib/no-left-accent-bars.test.ts'] }),
  // /benchmarks first screen (s56 U1): the four figures and the sortable table, their model and sheet. Product UI, so never
  // nativeReuse; the page suite, the result-board suite and the route's browser spec read them.
  affectedGroup('benchmarks-overview',
    /^nextjs\/app\/benchmarks\/(?:overview\.tsx|overview\.module\.css|leaderboard\.tsx|leaderboard-model\.ts)$/,
    { unitFiles: ['lib/benchmarks-page.test.ts', 'lib/e2e-results.test.ts', 'lib/no-left-accent-bars.test.ts'], browserFiles: ['e2e/benchmarks.spec.ts'] }),
  ...Object.entries({ ...V34_PROGRAM_AFFECTED_OWNERS, ...V34_PROGRAM_PENDING_OWNERS }).map(([group, { paths, boundPaths = [], unitFiles, browserFiles, externalChecks }]) =>
    affectedGroup(group, new RegExp(`^nextjs/(?:${exactPathAlternation([...paths, ...boundPaths])})$`), { unitFiles, browserFiles, externalChecks, requireExecutedCheck: true })),
]);const regularModes = ['100644', '100755'];

export function parseAffectedRawDiff(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output);
  if (!text) return [];
  if (!text.endsWith('\0')) throw new Error('Affected raw diff was not NUL terminated.');
  const fields = text.slice(0, -1).split('\0');
  const records = [];
  for (let index = 0; index < fields.length;) {
    const record = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z][0-9]{0,3})$/.exec(fields[index++]);
    if (!record) throw new Error('Unreadable affected raw diff record.');
    const count = /^[RC]/.test(record[5]) ? 2 : 1;
    const paths = fields.slice(index, index + count);
    if (paths.length !== count || paths.some(path => !path)) throw new Error('Affected raw diff record is missing a path.');
    index += count;
    records.push({ oldMode: record[1], newMode: record[2], status: record[5], paths });
  }
  return records;
}

// The workflow grammar (WO-CI-7 round 6). Every claim reader goes through readWorkflowYaml, which accepts a closed list of line shapes
// and refuses everything else with its line number.
// One character rule comes first (round 7), before any line is measured or any scalar trimmed: once CRLF is read as LF, the only
// whitespace a workflow may hold is U+0020 and U+000A. Every other code point JavaScript reads as whitespace (whatever trim strips: tab,
// VT, FF, a lone CR, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF), every other C0 control, DEL and
// every C1 control (U+0080-U+009F, NEL included) refuses the file at its line. YAML reads indentation and the edges of a scalar by
// spaces alone, and a libyaml-family parser breaks lines at NEL, LS and PS; with the rule in front, the trim, trimStart and trimEnd
// below can only ever remove U+0020, so they measure and cut exactly what YAML does. Other non-ASCII text (a dash in a name, a word
// in a comment) is content, read as YAML reads it.
// Outside a block scalar, blank, space-only and comment-only lines are skipped at any indent; every other line is one of:
//   key:                    a plain key (a letter or `_`, then letters, digits, `_`, `.`, `-`) opening a mapping or a sequence
//                           indented deeper, or null when nothing deeper follows
//   key: scalar             a plain scalar (no `: `, no ` #`, no leading indicator) or a quoted one that opens and closes on the line
//                           ("..." with no backslash, or '...' with '' for a quote)
//   key: [a, "b"]           a flow sequence of such scalars, on one line
//   key: { k: v, j: "w" }   a flow mapping of plain keys and such scalars, on one line
//   key: |   key: |-        a literal block: the lines after it indented deeper than the key, read exactly as YAML reads them
//   key: >   key: >-        a folded block: the same lines, folded as YAML folds them
//   - key: ...              a sequence entry opening a mapping (one space after the dash; its other keys align with the first)
//   - scalar                a sequence entry holding a plain or quoted scalar
// Anything else is refused: a quoted or complex key, a key repeated in one mapping, an anchor, alias, tag or
// merge key, a document marker or directive, a trailing comment, a quoted scalar left open, a plain scalar continued on the next line, a
// line indented between two levels or another block scalar header (`|+`, `>2`, `| # c`).
// The result is { value, notes }: every scalar a string (null for a `key:` with nothing under it), and notes that list, by path and line,
// the shapes a claim reads with care (block scalars, flow mappings, single-quoted and non-string plain scalars). A file outside the
// grammar is { error: 'line N: why' }. Linear in the text: every line is read once, each with indexOf and anchored, unambiguous patterns.
class WorkflowShapeError extends Error {}
// The character rule: any C0 control but LF, DEL, any C1 control, and any JavaScript whitespace but U+0020 and LF (\s follows the engine).
export const WORKFLOW_UNREAD_CHARACTER = /[\x00-\x09\x0B-\x1F\x7F-\x9F]|[^\S \n]/u;
const WORKFLOW_KEY = /^([A-Za-z_][A-Za-z0-9_.-]*):(?: |$)/;
const WORKFLOW_FLOW_KEY = /([A-Za-z_][A-Za-z0-9_.-]*): +/y;
// A plain scalar YAML (1.2 core, js-yaml's timestamps, 1.1 booleans) reads as something other than a string.
const WORKFLOW_TYPED = /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|[-+]?[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?|[-+]?\.[0-9][0-9_]*(?:[eE][-+]?[0-9]+)?|0b[01_]+|0o[0-7_]+|0x[0-9a-fA-F_]+|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt ].*)?)$/;
export function readWorkflowYaml(text) {
  if (typeof text !== 'string') return { error: 'line 1: not text' };
  const lines = text.replace(/\r\n/g, '\n').split('\n'), notes = [];
  let i = 0;
  const fail = (at, why) => { throw new WorkflowShapeError(`line ${at + 1}: ${why}`); };
  const indentOf = line => line.length - line.trimStart().length;
  const spaces = line => /^ *$/.test(line);
  const nextContent = () => { while (i < lines.length && /^ *(?:#.*)?$/.test(lines[i])) i++; return i < lines.length; };
  const quoted = (s, at, line, path) => {
    if (s[at] === '"') {
      const end = s.indexOf('"', at + 1);
      if (end < 0) fail(line, 'a quoted scalar that does not close on its line');
      if (s.slice(at + 1, end).includes('\\')) fail(line, 'an escape in a double-quoted scalar');
      return { value: s.slice(at + 1, end), end: end + 1 };
    }
    let value = '';
    for (let k = at + 1; ;) {
      const end = s.indexOf("'", k);
      if (end < 0) fail(line, 'a quoted scalar that does not close on its line');
      value += s.slice(k, end);
      if (s[end + 1] === "'") { value += "'"; k = end + 2; continue; }
      notes.push({ kind: 'single-quoted', path, line: line + 1 });
      return { value, end: end + 1 };
    }
  };
  const plain = (s, line, path, flow) => {
    if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(s)) fail(line, 'a scalar that starts with an indicator (an anchor, alias, tag, flow or block marker)');
    if (s.includes(' #')) fail(line, 'a trailing comment');
    if (s.includes(': ') || s.endsWith(':')) fail(line, 'a `: ` inside a plain scalar');
    if (flow && /[[\]{},]/.test(s)) fail(line, 'a flow indicator inside a plain scalar of a flow collection');
    if (WORKFLOW_TYPED.test(s)) notes.push({ kind: 'typed', path, line: line + 1 });
    return s;
  };
  const scalar = (s, line, path) => {
    if (s[0] !== '"' && s[0] !== "'") return plain(s.trimEnd(), line, path, false);
    const q = quoted(s, 0, line, path), after = s.slice(q.end).trim();
    if (after) fail(line, after.startsWith('#') ? 'a trailing comment' : 'text after a quoted scalar');
    return q.value;
  };
  // One flow collection on one line: entries split at commas, each a quoted scalar or a plain one with no flow indicator.
  const flow = (s, line, path, mapping) => {
    const t = s.trimEnd(), close = mapping ? '}' : ']';
    if (!t.endsWith(close)) fail(line, 'a flow collection that does not close at the end of its line');
    const inner = t.slice(1, -1), result = mapping ? {} : [];
    if (mapping) notes.push({ kind: 'flow-map', path, line: line + 1 });
    for (let k = 0; ;) {
      while (inner[k] === ' ') k++;
      if (k >= inner.length) break;
      let key = null;
      if (mapping) {
        WORKFLOW_FLOW_KEY.lastIndex = k;
        const found = WORKFLOW_FLOW_KEY.exec(inner);
        if (!found) fail(line, 'a flow mapping entry that is not `key: value`');
        key = found[1];
        if (key === '__proto__' || Object.hasOwn(result, key)) fail(line, `the key ${key} repeated in one mapping`);
        k = WORKFLOW_FLOW_KEY.lastIndex;
      }
      const here = [...path, mapping ? key : result.length];
      let value;
      if (inner[k] === '"' || inner[k] === "'") { const q = quoted(inner, k, line, here); value = q.value; k = q.end; }
      else {
        const comma = inner.indexOf(',', k), end = comma < 0 ? inner.length : comma, token = inner.slice(k, end).trimEnd();
        if (!token) fail(line, 'an empty flow entry');
        value = plain(token, line, here, true);
        k = end;
      }
      if (mapping) result[key] = value; else result.push(value);
      while (inner[k] === ' ') k++;
      if (k >= inner.length) break;
      if (inner[k] !== ',') fail(line, 'text after a quoted flow entry');
      k++;
    }
    return result;
  };
  // A block scalar after `key: <header>` on line `line`, the key at column `col`: its lines are those after it that are blank or indented at
  // least as deep as its first non-blank line, which must be deeper than the key.
  const block = (header, line, col, path) => {
    if (!['|', '|-', '>', '>-'].includes(header)) fail(line, 'a block scalar header this check does not read (only |, |-, > and >-, with nothing after them)');
    notes.push({ kind: 'block', path, line: line + 1 });
    const body = [];
    let m = -1;
    while (i < lines.length) {
      const text = lines[i];
      if (spaces(text)) { body.push(text); i++; continue; }
      const at = indentOf(text);
      if (m < 0) { if (at <= col) break; m = at; }
      if (at < m) break;
      body.push(text); i++;
    }
    const first = body.findIndex(text => !spaces(text));
    if (first < 0) { if (body.some(text => text.length > col)) fail(line, 'a block scalar holding only whitespace'); return ''; }
    if (i < lines.length && indentOf(lines[i]) > col && !/^ *#/.test(lines[i])) fail(i, 'a line inside a block scalar indented less than its first line');
    for (let k = 0; k < first; k++) if (body[k].length > m) fail(line + 1 + k, 'a whitespace-only line before a block scalar\'s first line, longer than its indent');
    // null is an empty line (YAML keeps its break); a whitespace-only line longer than the indent is content (its extra spaces).
    const texts = body.map(text => spaces(text) && text.length <= m ? null : text.slice(m));
    let last = texts.length;
    while (last > 0 && texts[last - 1] === null) last--;
    const kept = texts.slice(0, last), clip = header === '|' || header === '>' ? '\n' : '';
    if (header.startsWith('|')) return kept.map(text => text ?? '').join('\n') + clip;
    // Folding (YAML 1.2 8.1.3): a break between two lines at the block's indent is a space; empty lines between them are kept as breaks
    // (the first break dropped); a more-indented line keeps the breaks around it.
    let folded = '', read = false, more = false, empty = 0;
    for (const text of kept) {
      if (text === null) { empty++; continue; }
      if (text.startsWith(' ')) { more = true; folded += '\n'.repeat(read ? 1 + empty : empty); }
      else if (more) { more = false; folded += '\n'.repeat(empty + 1); }
      else folded += empty ? '\n'.repeat(empty) : read ? ' ' : '';
      folded += text; read = true; empty = 0;
    }
    return folded + clip;
  };
  const inline = (rest, line, col, path) => /^[|>]/.test(rest) ? block(rest, line, col, path) : rest[0] === '[' || rest[0] === '{' ? flow(rest, line, path, rest[0] === '{') : scalar(rest, line, path);
  // One `key: ...` line at column `col` (the text from the key on), into `map`.
  const entry = (content, col, map, path) => {
    const key = WORKFLOW_KEY.exec(content);
    if (!key) fail(i, /^-(?: |$)/.test(content) ? 'a sequence entry where a key is expected' : 'a line that is not a plain `key:` (a quoted or complex key, an anchor, a tag, a document marker or another shape)');
    const name = key[1], here = [...path, name], rest = content.slice(key[0].length).trim(), line = i++;
    if (name === '__proto__' || Object.hasOwn(map, name)) fail(line, `the key ${name} repeated in one mapping`);
    map[name] = rest ? inline(rest, line, col, here) : nextContent() && indentOf(lines[i]) > col ? node(indentOf(lines[i]), here) : null;
  };
  const mapping = (indent, map, path) => {
    while (nextContent()) {
      const at = indentOf(lines[i]);
      if (at < indent) break;
      if (at > indent) fail(i, 'a line indented deeper than the mapping it is in (a continued scalar or a misplaced key)');
      entry(lines[i].slice(indent), indent, map, path);
    }
    return map;
  };
  const sequence = (indent, path) => {
    const items = [];
    while (nextContent()) {
      const at = indentOf(lines[i]);
      if (at < indent) break;
      if (at > indent) fail(i, 'a line indented deeper than the sequence it is in (a continued scalar or a misplaced entry)');
      const content = lines[i].slice(indent), after = content.slice(2), here = [...path, items.length];
      if (!content.startsWith('- ')) fail(i, content === '-' ? 'an empty sequence entry' : 'a key where a sequence entry is expected');
      if (!after || after.startsWith(' ')) fail(i, 'a sequence entry that is not `- ` and then its content');
      if (WORKFLOW_KEY.test(after)) { const map = {}; entry(after, indent + 2, map, here); items.push(mapping(indent + 2, map, here)); continue; }
      const line = i++;
      if (/^[|>[{]/.test(after)) fail(line, 'a sequence entry holding a block scalar or a flow collection');
      items.push(scalar(after, line, here));
    }
    return items;
  };
  const node = (indent, path) => /^-(?: |$)/.test(lines[i].slice(indent)) ? sequence(indent, path) : mapping(indent, {}, path);
  try {
    for (const [at, line] of lines.entries()) { const bad = WORKFLOW_UNREAD_CHARACTER.exec(line); if (bad) fail(at, bad[0] === '\t' ? 'a tab' : `whitespace other than a space or a line feed, or a control character (U+${bad[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`); }
    if (!nextContent()) fail(0, 'no content');
    if (indentOf(lines[i]) !== 0) fail(i, 'a document that does not start at column 0');
    return { value: mapping(0, {}, []), notes };
  } catch (error) {
    if (error instanceof WorkflowShapeError) return { error: error.message };
    throw error;
  }
}
const isYamlMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const underPath = (path, prefix) => prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
const pathText = path => path.map((part, index) => typeof part === 'number' ? `[${part}]` : index ? `.${part}` : part).join('');
// The env a mapping declares: undefined when it has none, null unless a block mapping of upper-case keys to plain or double-quoted string
// scalars (a flow map, a nested, empty, single-quoted, block or non-string value is an environment this check does not read).
function readEnvLevel(container, path, notes) {
  if (!Object.hasOwn(container, 'env')) return undefined;
  const env = container.env, at = [...path, 'env'];
  if (!isYamlMap(env) || notes.some(note => underPath(note.path, at))) return null;
  return Object.entries(env).every(([key, value]) => /^[A-Z][A-Z0-9_]*$/.test(key) && typeof value === 'string') ? { ...env } : null;
}
// Keys this reader has reviewed: anything else at the workflow, the job or the claimed step's level refuses the claim.
const REVIEWED_WORKFLOW_KEYS = new Set(['name', 'run-name', 'on', 'permissions', 'concurrency', 'env', 'defaults', 'jobs']);
const REVIEWED_JOB_KEYS = new Set(['name', 'needs', 'runs-on', 'timeout-minutes', 'defaults', 'env', 'steps', 'if', 'continue-on-error', 'strategy']);
// The one strategy this reader has reviewed (WO-CI-PAR): `fail-fast: false` and a matrix of one key, `shard`, listing 1..N in order, so a
// job claimed through it runs every leg and every leg reports. The shard count N, or 0 for any other strategy.
function readShardStrategy(strategy) {
  if (!isYamlMap(strategy) || Object.keys(strategy).sort().join() !== 'fail-fast,matrix' || strategy['fail-fast'] !== 'false') return 0;
  const matrix = strategy.matrix;
  if (!isYamlMap(matrix) || Object.keys(matrix).join() !== 'shard' || !Array.isArray(matrix.shard)) return 0;
  return matrix.shard.length >= 2 && matrix.shard.length <= 64 && matrix.shard.every((leg, index) => leg === String(index + 1)) ? matrix.shard.length : 0;
}
const REVIEWED_STEP_KEYS = new Set(['name', 'id', 'run', 'env', 'timeout-minutes', 'if', 'continue-on-error', 'working-directory', 'shell']);
// Where a claim reads (the workflow head and the claimed job) a block scalar is read only as a step's run or one of its with inputs, and a
// flow mapping only as a step's with: the line and path of the first other one, or null.
function claimedShapeFailure(notes, job) {
  for (const note of notes) {
    if (note.kind !== 'block' && note.kind !== 'flow-map') continue;
    const [top, name, steps, index, key, input] = note.path;
    if (top === 'jobs' && name !== job) continue;
    const step = top === 'jobs' && steps === 'steps' && typeof index === 'number';
    const allowed = step && (note.kind === 'block' ? (note.path.length === 5 && key === 'run') || (note.path.length === 6 && key === 'with' && input !== undefined) : note.path.length === 5 && key === 'with');
    if (!allowed) return `line ${note.line}: a ${note.kind === 'block' ? 'block scalar' : 'flow mapping'} at ${pathText(note.path)}, a shape this check has not reviewed there`;
  }
  return null;
}
// One job of a read workflow: { steps: [{ run, conditional, rebound, env, unreviewed }], conditional, nextjsDefault, needs, env,
// unreviewed, writesEnvironment }, or null when the job is absent. A run is the string YAML reads (null for any other value); needs is
// null unless a job name or a list of job names; a step list that is not a list of mappings is unreviewed.
function workflowJob(workflow, name) {
  const jobs = workflow.value.jobs, job = isYamlMap(jobs) && Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!isYamlMap(job)) return null;
  const path = ['jobs', name], stepList = Array.isArray(job.steps) && job.steps.every(isYamlMap) ? job.steps : [];
  const steps = stepList.map((step, index) => ({ run: typeof step.run === 'string' ? step.run : null, conditional: Object.hasOwn(step, 'if') || Object.hasOwn(step, 'continue-on-error'),
    rebound: Object.hasOwn(step, 'working-directory') || Object.hasOwn(step, 'shell'), env: readEnvLevel(step, [...path, 'steps', index], workflow.notes),
    unreviewed: Object.keys(step).some(key => !REVIEWED_STEP_KEYS.has(key)) }));
  const jobName = value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
  const needs = job.needs === undefined ? [] : jobName(job.needs) ? [job.needs] : Array.isArray(job.needs) && job.needs.every(jobName) ? [...job.needs] : null;
  // defaults is exactly `run: working-directory: nextjs`, nothing more (a shell under it is another environment).
  const defaults = job.defaults, nextjsDefault = isYamlMap(defaults) && Object.keys(defaults).join() === 'run' && isYamlMap(defaults.run)
    && Object.keys(defaults.run).join() === 'working-directory' && defaults.run['working-directory'] === 'nextjs';
  return { steps, conditional: Object.hasOwn(job, 'if') || Object.hasOwn(job, 'continue-on-error'), nextjsDefault, needs, env: readEnvLevel(job, path, workflow.notes),
    unreviewed: Object.keys(job).some(key => !REVIEWED_JOB_KEYS.has(key)) || stepList.length !== (Array.isArray(job.steps) ? job.steps.length : -1),
    shards: Object.hasOwn(job, 'strategy') ? readShardStrategy(job.strategy) : null,
    writesEnvironment: /GITHUB_(?:ENV|PATH)\b/.test(JSON.stringify(job)) };
}
const globSource = glob => '^' + glob.split('**/').map(part => part.split('*').map(text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('(?:[^/]+/)*') + '$';
// Two claims are one claim when they hold the same keys and values, in any key order.
const canonicalValue = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])) : Array.isArray(value) ? value.map(canonicalValue) : value;
const canonicalClaim = claim => JSON.stringify(canonicalValue(claim));
// The projects a spec runs nothing in, read from its source: shared by the external claim reader and the Repair browser rows
// (verify-repair-workflows.mjs and the `affected` selector tests read every row through it).
// Two skip conditions are read, with the project name spelled `<identifier>.project.name` or `test.info().project.name`:
//   test.skip(!["a", "b"].includes(<name>), ...)        allowed: a, b
//   test.skip(<name> !== "a" && <name> !== "b", ...)   allowed: a, b
// A skip belongs to the nearest test(...) or test.beforeEach(...) declared above it (line-start declarations only; test.slow(),
// test.fail(cond), test.fixme(cond) and test.setTimeout(...) inside a test are not declarations, and a test.fixme or test.skip with a
// title declares a test that never runs, so it is never counted as running something); a hook at
// column 0 applies to every test in the file, an indented one to the tests below it up to the next declaration indented less.
// A project runs nothing when every test declared in the file has a read skip that leaves it out. Not detected, so never a
// refusal: any other condition (a variable list, ===, ||, a helper such as phoneShowsStill), skips in helpers above the first
// test, and tests declared off the line start. The reader is linear: each skip is read from a bounded window, and a spec above
// SPEC_SKIP_READ_LIMIT bytes is not read at all (the caller refuses it).
export const SPEC_SKIP_READ_LIMIT = 256 * 1024;
const SKIP_STRING = String.raw`(?:"([^"\\\n]{0,64})"|'([^'\\\n]{0,64})')`;
const SKIP_PROJECT_NAME = String.raw`(?:test\.info\(\)|[A-Za-z_$][\w$]{0,40})\.project\.name`;
const SKIP_LIST_FORM = new RegExp(String.raw`^\s*!\s*\[((?:\s*${SKIP_STRING}\s*,){0,32}\s*${SKIP_STRING}\s*,?\s*)\]\.includes\(\s*${SKIP_PROJECT_NAME}\s*\)\s*[,)]`);
const SKIP_CHAIN_FORM = new RegExp(String.raw`^\s*(${SKIP_PROJECT_NAME}\s*!==\s*${SKIP_STRING}(?:\s*&&\s*${SKIP_PROJECT_NAME}\s*!==\s*${SKIP_STRING}){0,32})\s*[,)]`);
const SKIP_WINDOW = 2048;
const skipStrings = text => [...text.matchAll(new RegExp(SKIP_STRING, 'g'))].map(match => match[1] ?? match[2]);
// { tests, allowed } where allowed[i] is the project list test i is limited to, or null when nothing read limits it;
// null for a non-string or a source above the read limit.
export function specSkipAllowance(source) {
  if (typeof source !== 'string' || source.length > SPEC_SKIP_READ_LIMIT) return null;
  const text = source.replace(/\r\n/g, '\n'), declarations = [];
  // test.fail / test.fixme / test.skip declare a test only with a title (a string or template literal first argument); called with a
  // condition or nothing, as test.slow and test.setTimeout always are, they modify the test they are in and declare nothing.
  // A chain is read whole (test.fail.only, test.describe.serial.only): only, fail, fixme and skip in any order declare a test (fixme or
  // skip one that never runs), and need a title unless the chain is only `only`.
  for (const match of text.matchAll(/^([ \t]*)test((?:\.[A-Za-z]+){0,4})\(/gm)) {
    const chain = match[2].split('.').slice(1), end = match.index + match[0].length, titled = /^\s{0,64}["'`]/.test(text.slice(end, end + 65));
    const kind = chain.join() === 'beforeEach' ? 'hook' : chain[0] === 'describe' ? 'describe'
      : !chain.every(part => ['only', 'fail', 'fixme', 'skip'].includes(part)) || !(titled || chain.every(part => part === 'only')) ? null
        : chain.includes('fixme') || chain.includes('skip') ? 'never' : 'test';
    if (kind) declarations.push({ at: match.index, indent: match[1].length, kind, allowed: null });
  }
  const narrow = (declaration, allowed) => { declaration.allowed = declaration.allowed ? declaration.allowed.filter(project => allowed.includes(project)) : [...allowed]; };
  let owner = null, next = 0;
  for (let at = text.indexOf('test.skip('); at >= 0; at = text.indexOf('test.skip(', at + 1)) {
    const window = text.slice(at + 'test.skip('.length, at + 'test.skip('.length + SKIP_WINDOW);
    const form = SKIP_LIST_FORM.exec(window) ?? SKIP_CHAIN_FORM.exec(window);
    if (!form) continue;
    while (next < declarations.length && declarations[next].at < at) { if (declarations[next].kind !== 'describe') owner = declarations[next]; next++; }
    if (owner) narrow(owner, skipStrings(form[1]));
  }
  const tests = declarations.filter(declaration => declaration.kind === 'test');
  for (const [index, hook] of declarations.entries()) {
    if (hook.kind !== 'hook' || !hook.allowed) continue;
    if (hook.indent === 0) { for (const test of tests) narrow(test, hook.allowed); continue; }
    const end = declarations.find((declaration, at) => at > index && declaration.indent < hook.indent)?.at ?? Infinity;
    for (const test of tests) if (test.at > hook.at && test.at < end && test.indent >= hook.indent) narrow(test, hook.allowed);
  }
  return { tests: tests.length, allowed: tests.map(test => test.allowed) };
}
// Why `project` runs nothing of the spec, or null when it runs something (or nothing read proves otherwise).
export function specSelfSkipReason(source, project) {
  if (typeof source === 'string' && source.length > SPEC_SKIP_READ_LIMIT) return `the spec is above ${SPEC_SKIP_READ_LIMIT} bytes, so its skips are not read`;
  const read = specSkipAllowance(source);
  if (!read) return 'the spec could not be read';
  if (!read.tests || !read.allowed.every(allowed => allowed && !allowed.includes(project))) return null;
  return `the spec skips itself outside projects ${[...new Set(read.allowed.flat())].join(', ')}, so project ${project} runs none of it`;
}
// A reviewed Playwright project's testMatch, read from playwright.config.ts: the audit project, the v34-<engine> projects and v34-selftest.
const PROJECT_TEST_MATCH = Object.freeze({
  audit: /name: "audit",\n\s+testMatch: auditSpecs,/,
  'v34-chromium': /\.\.\.\(\["chromium"(?:, "[a-z]+")*\] as const\)\.map\(browserName => \(\{\n\s+name: `v34-\$\{browserName\}`,\n\s+testMatch: \/v34-matrix\\\.spec\\\.ts\/,\n/,
  'v34-selftest': /\{\n\s+name: "v34-selftest",\n\s+testMatch: \/v34-support\\\.selftest\\\.spec\\\.ts\/,\n/,
});
// Why a claim that another workflow runs `file` (a path under nextjs/) is refused at head; [] when the named job and its exact,
// unconditional step do run it. `read` returns a repository-root path's head text, or null when it is absent. Every shape this reader
// has not reviewed is refused, and whatever the head text holds, the answer is a refusal with this prefix, never an exception.
export function externalCheckClaimFailures(file, claim, read) {
  try { return claimFailures(file, claim, read); }
  catch (error) { return [`external check claim refused for ${file}: the claim could not be read at head (${error instanceof Error ? error.message : String(error)})`]; }
}
function claimFailures(file, claim, read) {
  const failures = [], refuse = reason => { failures.push(`external check claim refused for ${file}: ${reason}`); return failures; };
  if (!claim || typeof claim !== 'object' || !['playwright', 'vitest'].includes(claim.kind) || !/^\.github\/workflows\/[A-Za-z0-9_.-]+\.yml$/.test(claim.workflow ?? '')
    || typeof claim.job !== 'string' || typeof claim.run !== 'string' || !claim.run) return refuse('not a structured workflow claim');
  const workflow = read(claim.workflow);
  if (typeof workflow !== 'string') return refuse(`${claim.workflow} is absent or unreadable at head`);
  // The whole file is read through the workflow grammar (readWorkflowYaml) before anything is looked up in it.
  const parsed = readWorkflowYaml(workflow);
  if (parsed.error) return refuse(`${claim.workflow} is not a workflow this check can read (${parsed.error})`);
  const shape = claimedShapeFailure(parsed.notes, claim.job);
  if (shape) return refuse(`${claim.workflow} ${shape}`);
  const top = parsed.value;
  if (!isYamlMap(top.on) || !Object.hasOwn(top.on, 'pull_request')) return refuse(`${claim.workflow} does not run on pull_request`);
  // A bare `pull_request:` with nothing under it: a paths, branches or types filter can keep the job from running on a PR.
  if (top.on.pull_request !== null) return refuse(`${claim.workflow} narrows its pull_request trigger`);
  if (Object.keys(top).some(key => !REVIEWED_WORKFLOW_KEYS.has(key))) return refuse(`${claim.workflow} has a top-level key this check has not reviewed`);
  if (Object.hasOwn(top, 'defaults')) return refuse(`${claim.workflow} sets workflow defaults, so every step's directory, shell or environment is rebound`);
  const workflowEnv = readEnvLevel(top, [], parsed.notes);
  const job = workflowJob(parsed, claim.job);
  if (!job) return refuse(`${claim.workflow} has no job ${claim.job}`);
  if (job.conditional || !job.nextjsDefault) return refuse(`job ${claim.job} is conditional or does not run in nextjs/`);
  // A strategy is reviewed only as fail-fast: false over a matrix of shard: 1..N (readShardStrategy); any other matrix is refused here.
  if (job.unreviewed || job.shards === 0) return refuse(`job ${claim.job} has a key this check has not reviewed (a container, a matrix other than fail-fast: false over shard: 1..N, a step that is not a mapping or another shape)`);
  if (job.needs === null) return refuse(`job ${claim.job} has a needs list this check cannot read`);
  // ponytail: one level of needs is read; a needed job's own needs are not followed.
  for (const need of job.needs) { const needed = workflowJob(parsed, need); if (!needed || needed.conditional || needed.unreviewed) return refuse(`job ${claim.job} needs ${need}, which is absent or conditional, or has a key this check has not reviewed`); }
  // The run YAML reads, with the one line break a `|` block keeps (the shell runs the same command).
  const steps = job.steps.filter(step => step.run === claim.run || step.run === `${claim.run}\n`);
  if (steps.length !== 1 || steps[0].conditional) return refuse(`job ${claim.job} has no single unconditional step running: ${claim.run}`);
  if (steps[0].rebound) return refuse(`the step running ${claim.run} sets its own directory, shell or environment (a directory or shell)`);
  if (steps[0].unreviewed) return refuse(`the step running ${claim.run} has a key this check has not reviewed (a quoted key or another shape)`);
  // The environment a step runs with is the workflow's, the job's and its own env, merged (the nearer level wins): part of what the step
  // runs, so the claim holds only when it names exactly that environment. Not read, so never claimed: what an action exports.
  if (job.writesEnvironment) return refuse(`job ${claim.job} writes GITHUB_ENV or GITHUB_PATH, so a step's environment is not the one written in the file`);
  if ([workflowEnv, job.env, steps[0].env].includes(null)) return refuse(`the step running ${claim.run} sets its own directory, shell or environment (an environment this check cannot read)`);
  if (claim.env !== undefined && (!claim.env || typeof claim.env !== 'object' || Array.isArray(claim.env))) return refuse('the claim names an environment that is not a flat map');
  const environment = { ...workflowEnv, ...job.env, ...steps[0].env };
  if (canonicalClaim(environment) !== canonicalClaim(claim.env ?? {})) return refuse(`the step running ${claim.run} sets its own directory, shell or environment (an environment the claim does not name exactly)`);
  const tokens = claim.run.split(/\s+/);
  // A shard token is read only as the reviewed `--shard=${{matrix.shard}}/N`, and only when the job's matrix is exactly legs 1..N; a job with a
  // strategy this reader has not reviewed, a token without the matrix and a matrix whose count differs from the token's are each refused.
  const shardTokens = tokens.filter(token => /^--shard(?:=|$)/.test(token)), shardRead = shardTokens.length === 1 ? /^--shard=\$\{\{matrix\.shard\}\}\/([0-9]{1,2})$/.exec(shardTokens[0]) : null;
  if (shardTokens.length && (!shardRead || claim.kind !== 'playwright')) return refuse('the step filters its specs');
  if ((shardRead ? Number(shardRead[1]) : null) !== job.shards) return refuse(`the step's shard count (${shardRead ? shardRead[1] : 'none'}) is not the job's matrix of ${job.shards ?? 'no'} legs`);
  if (claim.kind === 'playwright') {
    // One project (`project`) or several (`projects`), never both; each is read below.
    const projects = claim.projects === undefined ? [claim.project] : claim.projects;
    if ((claim.projects !== undefined && claim.project !== undefined) || !Array.isArray(projects) || !projects.length || projects.some(project => typeof project !== 'string' || !project) || new Set(projects).size !== projects.length)
      return refuse('the claim must name one project or a list of distinct projects');
    for (const project of projects) if (tokens.slice(0, 4).join(' ') !== 'pnpm exec playwright test' || !tokens.includes(`--project=${project}`)) return refuse(`the step does not run Playwright project ${project}`);
    if (tokens.some(token => /^(?:-g|--grep|--grep-invert|--last-failed|--only-changed|--list|--test-list|--test-list-invert)(?:=|$)/.test(token) || (/\.spec\.ts$/.test(token) && token !== file))) return refuse('the step filters its specs');
    const source = read('nextjs/playwright.config.ts');
    if (typeof source !== 'string') return refuse('nextjs/playwright.config.ts is absent or unreadable at head');
    const config = source.replace(/\r\n/g, '\n'), name = file.split('/').at(-1);
    if ((config.match(/\btestDir\s*:/g) ?? []).length !== 1 || !/^ {2}testDir: "\.\/e2e",$/m.test(config)) return refuse('playwright.config.ts no longer reads its specs from ./e2e alone');
    if (/\b(?:grep|grepInvert|shard)\s*:/.test(config)) return refuse('playwright.config.ts filters tests by grep or shard');
    // undefined: declared, but not a valid regex literal; null: not declared in the reviewed form.
    const literal = constant => { const found = new RegExp(`^const ${constant} = /(.+)/;$`, 'm').exec(config); if (!found) return null; try { return new RegExp(found[1]); } catch { return undefined; } };
    const auditSpecs = literal('auditSpecs'), v34Specs = literal('v34Specs');
    const widths = /^const widths = \[([0-9, ]+)\] as const;$/m.exec(config)?.[1].split(',').map(width => width.trim()) ?? [];
    if (auditSpecs === undefined || v34Specs === undefined) return refuse('playwright.config.ts declares auditSpecs or v34Specs as a regex literal that is not a valid regex literal');
    if (!auditSpecs || !v34Specs) return refuse('playwright.config.ts no longer declares auditSpecs and v34Specs as regex literals');
    const spec = read(`nextjs/${file}`);
    if (typeof spec !== 'string') return refuse(`nextjs/${file} is absent or unreadable at head`);
    for (const project of projects) {
      const skipped = specSelfSkipReason(spec, project);
      if (skipped) return refuse(skipped);
      if ([...widths, 'reduced-motion'].includes(project)) {
        if ((config.match(/testIgnore: \[\/launch-qa\.\*\\\.spec\\\.ts\/, auditSpecs, v34Specs\],/g) ?? []).length !== 2) return refuse('the width and reduced-motion projects no longer share the reviewed testIgnore');
        if (/launch-qa.*\.spec\.ts/.test(name) || auditSpecs.test(name) || v34Specs.test(name)) return refuse(`project ${project} ignores it`);
      } else if (Object.hasOwn(PROJECT_TEST_MATCH, project)) {
        const matches = project === 'audit' ? auditSpecs : project === 'v34-chromium' ? /v34-matrix\.spec\.ts/ : /v34-support\.selftest\.spec\.ts/;
        if (!PROJECT_TEST_MATCH[project].test(config) || !matches.test(name)) return refuse(`project ${project} does not match it`);
      } else return refuse(`project ${project} is not a reviewed Playwright project`);
    }
  } else {
    if (claim.run !== 'pnpm test') return refuse('a Vitest claim must name the step `pnpm test`');
    let test;
    try { test = JSON.parse(read('nextjs/package.json') ?? 'null')?.scripts?.test; } catch { test = undefined; }
    if (typeof test !== 'string' || !/^vitest run(?: &&|$)/.test(test)) return refuse('nextjs/package.json test no longer starts with a bare `vitest run`');
    const vitest = read('nextjs/vitest.config.ts');
    if (typeof vitest === 'string' && /\bexclude\s*:/.test(vitest)) return refuse('nextjs/vitest.config.ts excludes files from the shared include');
    // The include directly under `test: {`, never an earlier or nested one (a coverage include admits nothing to the run).
    const testBlock = typeof vitest === 'string' ? vitest.replace(/\r\n/g, '\n').split('\n  test: {\n')[1] : undefined;
    const include = typeof testBlock === 'string' ? /^ {4}include: \[([^\]]*)\]/m.exec(testBlock)?.[1] : null;
    const globs = include ? [...include.matchAll(/"([^"]+)"/g)].map(match => match[1]) : [];
    if (!globs.some(glob => new RegExp(globSource(glob)).test(file))) return refuse('the shared Vitest include does not admit it');
  }
  return failures;
}

// A Vitest suite under lib/ that no owner lists takes the owners of the module it tests: the same-directory module of the same
// name, else the longest `-` prefix of that name (two words or more). The closest module present at head decides, so an unmapped
// one is never skipped for a shorter, mapped one, and no owner means the map still fails closed. Test files only.
const UNLISTED_LIB_SUITE = /^nextjs\/(lib\/(?:[A-Za-z0-9_\[\]-]+\/)*)([A-Za-z0-9_-]+)\.test\.ts$/;
function testedModuleOwners(path, affectedGroups, headHasFile) {
  const suite = UNLISTED_LIB_SUITE.exec(path);
  if (!suite) return [];
  const [, directory, name] = suite, words = name.split('-');
  for (let length = words.length; length === words.length || length >= 2; length--) {
    const stem = `nextjs/${directory}${words.slice(0, length).join('-')}`;
    const modules = [`${stem}.ts`, `${stem}.tsx`].filter(headHasFile);
    if (modules.length) return affectedGroups.filter(owner => modules.some(module => owner.match.test(module)));
  }
  return [];
}

export function buildAffectedMap({ headSha, records, headHasFile = () => true, readHeadFile = () => null, affectedGroups = AFFECTED_GROUPS }) {
  if (!sha(headSha)) throw new Error('Affected map requires an exact head SHA.');
  const failures = [], entries = [], unmappedPaths = [];
  const groups = new Set(), unitFiles = new Set(), browserFiles = new Set(), databaseTests = new Set(), invalidatingPaths = new Set();
  const dependencyReasons = new Map(), externalChecks = new Map(), externalConflicts = new Set(), unexecuted = new Set();
  let worker = false, selector = false, database = false, discoveryConfig = false;
  for (const { oldMode, newMode, status, paths } of records) {
    const label = paths.join(' -> ');
    if (!/^(?:[AMD]|R[0-9]{3})$/.test(status)) { failures.push(`unsupported change status ${status}: ${label}`); continue; }
    const modes = status === 'A' ? oldMode === '000000' && regularModes.includes(newMode)
      : status === 'D' ? regularModes.includes(oldMode) && newMode === '000000'
        : regularModes.includes(oldMode) && regularModes.includes(newMode);
    if (!modes) { failures.push(`unsupported file mode ${oldMode} -> ${newMode}: ${label}`); continue; }
    const entryGroups = new Set();
    for (const path of paths) {
      if (!/^[A-Za-z0-9_./\[\]-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
        failures.push(`unsupported path spelling: ${JSON.stringify(path)}`);
        continue;
      }
      let owners = affectedGroups.filter(owner => owner.match.test(path));
      // Only the surviving side of a change inherits: a deleted or renamed-away suite that nothing lists still fails closed.
      if (!owners.length && status !== 'D' && path === paths.at(-1) && headHasFile(path)) {
        owners = testedModuleOwners(path, affectedGroups, headHasFile);
        // The inherited owners' lists predate this suite, so the suite itself is selected to run.
        if (owners.length) unitFiles.add(path.slice('nextjs/'.length));
      }
      if (!owners.length) { failures.push(`unmapped changed endpoint: ${path}`); unmappedPaths.push(path); continue; }
      if (!owners.every(owner => owner.nativeReuse)) invalidatingPaths.add(path);
      discoveryConfig ||= path === VITEST_DISCOVERY_CONFIG_PATH;
      for (const owner of owners) {
        entryGroups.add(owner.group);
        for (const file of owner.unitFiles) unitFiles.add(file);
        for (const file of owner.browserFiles) browserFiles.add(file);
        for (const file of owner.databaseTests ?? []) databaseTests.add(file);
        for (const [file, reason] of Object.entries(owner.databaseDependencies ?? {})) dependencyReasons.set(file, new Set([...(dependencyReasons.get(file) ?? []), reason]));
        for (const [file, claim] of Object.entries(owner.externalChecks ?? {})) {
          const known = externalChecks.get(file);
          if (known && canonicalClaim(known.claim) !== canonicalClaim(claim)) externalConflicts.add(`owners ${known.group} and ${owner.group} name different runners for one external check: ${file}`);
          else if (!known) externalChecks.set(file, { group: owner.group, claim });
        }
        // An owner that must execute something and selects nothing executable fails closed; an external check never counts.
        if (owner.requireExecutedCheck && !owner.unitFiles.length && !owner.browserFiles.length && !(owner.databaseTests ?? []).length)
          unexecuted.add(`owner ${owner.group} selects no check the Repair job executes: ${path}`);
        worker ||= Boolean(owner.worker);
        selector ||= Boolean(owner.selector);
        database ||= Boolean(owner.database);
      }
    }
    for (const group of entryGroups) groups.add(group);
    entries.push({ status, paths: [...paths], groups: [...entryGroups].sort() });
  }
  // Dependencies ride only on an already required DB lane; a non-SQL owner change never starts one by itself.
  const databaseDependencyReasons = database ? Object.fromEntries([...dependencyReasons.keys()].sort().map(file => [file, [...dependencyReasons.get(file)].sort()])) : {};
  for (const file of Object.keys(databaseDependencyReasons)) databaseTests.add(file);
  for (const file of [...unitFiles, ...browserFiles].sort()) {
    if (!headHasFile(`nextjs/${file}`)) failures.push(`selected owner check is absent at head: ${file}`);
  }
  for (const file of [...databaseTests].sort()) {
    if (!headHasFile(file)) failures.push(`selected database fixture is absent at head: ${file}`);
  }
  failures.push(...[...unexecuted].sort(), ...[...externalConflicts].sort());
  // A suite only another workflow runs is still named and required at head, and its claim is read against the head's workflow,
  // Playwright and Vitest config; a claim that does not hold is refused. It is recorded, never executed, inherited or counted.
  const headText = new Map(), readClaimSource = path => { if (!headText.has(path)) headText.set(path, headHasFile(path) ? readHeadFile(path) : null); return headText.get(path); };
  for (const file of [...externalChecks.keys()].sort()) {
    if (!headHasFile(`nextjs/${file}`)) failures.push(`named external owner check is absent at head: ${file}`);
    else failures.push(...externalCheckClaimFailures(file, externalChecks.get(file).claim, readClaimSource));
  }
  // Either rename endpoint or a deletion of the shared discovery config still requires its admitted content at head.
  if (discoveryConfig) {
    const source = headHasFile(VITEST_DISCOVERY_CONFIG_PATH) ? readHeadFile(VITEST_DISCOVERY_CONFIG_PATH) : null;
    if (typeof source !== 'string') failures.push(`shared test-discovery config is absent or unreadable at head: ${VITEST_DISCOVERY_CONFIG_PATH}`);
    else for (const failure of vitestDiscoveryConfigFailures(source)) failures.push(`unsupported shared test-discovery config change: ${failure}`);
  }
  for (const path of Object.keys(MARKETING_TOOLING_POSTIMAGES)) {
    if (!entries.some(entry => entry.paths.includes(path))) continue;
    const source = headHasFile(path) ? readHeadFile(path) : null;
    if (typeof source !== 'string' || createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex') !== MARKETING_TOOLING_POSTIMAGES[path])
      failures.push(`unreviewed marketing tooling postimage: ${path}`);
  }
  const fresh = invalidatingPaths.size > 0;
  return {
    profile: AFFECTED_PROFILE,
    baseline: { ...AFFECTED_BASELINE },
    headSha,
    entries,
    changedPaths: [...new Set(entries.flatMap(entry => entry.paths))].sort(),
    groups: [...groups].sort(),
    unitFiles: [...unitFiles].sort(),
    browserFiles: [...browserFiles].sort(),
    runCdrWorkerChecks: worker,
    runSelectorContracts: selector,
    databaseChanged: database,
    databaseTests: [...databaseTests].sort(),
    databaseDependencyReasons,
    externalChecks: [...externalChecks.keys()].sort().map(file => ({ file, runner: externalChecks.get(file).claim, status: 'claim read at head: the named job and step run it; neither executed, inherited nor counted by this map' })),
    fixtureContracts: affectedGroups.filter((owner, index, owners) => groups.has(owner.group) && owner.fixtureContract && owners.findIndex(candidate => candidate.group === owner.group && candidate.fixtureContract?.suite === owner.fixtureContract.suite) === index)
      .map(owner => ({ group: owner.group, ...owner.fixtureContract, enforcement: 'selected as a required executed-passing suite; the declared case count is recorded, not asserted' })),
    nativeEvidence: {
      disposition: fresh ? NATIVE_FRESH_RUN_REQUIRED : NATIVE_HISTORICAL_INPUT_REUSE,
      invalidatingPaths: [...invalidatingPaths].sort(),
      historical: { ...AFFECTED_HISTORICAL_EVIDENCE },
      freshRunClaimed: false,
      status: fresh
        ? 'historical native evidence is invalidated; only the dedicated native-world-race workflow can supply the fresh seven-case run, which is neither executed nor claimed here'
        : 'docs/UI-only delta: historical native inputs are reused as historical-input-reuse only; no fresh native run is claimed',
    },
    unmappedPaths: [...new Set(unmappedPaths)].sort(),
    failures,
  };
}

export function collectAffectedChanges({ headSha, repoRoot, exec = execFileSync }) {
  if (!sha(headSha) || headSha === AFFECTED_BASELINE.commit) throw new Error('Affected map requires a head newer than the verified baseline.');
  const git = (args, encoding = 'utf8') => exec('git', ['-C', repoRoot, ...args], { encoding, stdio: 'pipe', shell: false });
  if (String(git(['rev-parse', `${AFFECTED_BASELINE.commit}^{tree}`])).trim() !== AFFECTED_BASELINE.tree) throw new Error('Verified affected baseline tree changed.');
  git(['merge-base', '--is-ancestor', AFFECTED_BASELINE.commit, headSha]);
  const records = parseAffectedRawDiff(git(['diff', '--raw', '-z', '--no-abbrev', '-M', '--no-relative', '--no-ext-diff', AFFECTED_BASELINE.commit, headSha], 'buffer'));
  const headHasFile = path => { try { git(['cat-file', '-e', `${headSha}:${path}`]); return true; } catch { return false; } };
  // Read only when the shared discovery config is a changed endpoint.
  const readHeadFile = path => { try { return String(git(['show', `${headSha}:${path}`])); } catch { return null; } };
  return buildAffectedMap({ headSha, records, headHasFile, readHeadFile });
}

// Collector and gate import the exports above; only a direct selector run plans.
if (process.env.RUN_REPAIR_SCOPE === '1' && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const pullRequestBaseSha = process.env.PR_BASE_SHA;
  const repairAnchorSha = process.env.REPAIR_ANCHOR_SHA;
  const headSha = process.env.REPAIR_HEAD_SHA;
  if (!sha(pullRequestBaseSha) || !sha(headSha)) throw new Error('Repair scope requires exact 40-character PR-base/head SHAs.');
  if (repairAnchorSha !== AUDITED_REPAIR_ANCHOR_SHA) throw new Error('Repair scope must use the authenticated 6401 full-pass anchor.');
  const checkoutHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (checkoutHead !== headSha) throw new Error(`checkout SHA ${checkoutHead} does not equal PR head ${headSha}`);
  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const changedPaths = collectChangedPaths({ repairAnchorSha, headSha, repoRoot });
  const googleDriveAclRefreshRelevant = changedPaths.map(normalizePath).some(path => GOOGLE_DRIVE_ACL_REFRESH_TRIGGER_PATHS.includes(path));
  const googleDriveAclRefreshVerification = googleDriveAclRefreshRelevant
    ? verifyGoogleDriveAclRefreshScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot })
    : null;
  const googleViewerAclRelevant = changedPaths.map(normalizePath).some(path =>
    GOOGLE_VIEWER_ACL_FEATURE_PATHS.includes(path) &&
    !(googleDriveAclRefreshVerification?.eligible && GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path)));
  const googleViewerAclVerification = googleViewerAclRelevant
    ? verifyGoogleViewerAclScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, googleDriveAclRefreshVerification })
    : null;
  const asyncCompileJobAuthorityRelevant = changedPaths.map(normalizePath).some(path => ASYNC_COMPILE_JOB_AUTHORITY_PATHS.includes(path));
  const asyncCompileJobAuthorityVerification = asyncCompileJobAuthorityRelevant
    ? verifyAsyncCompileJobAuthorityScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot })
    : null;
  const completedReadProducerVerification = changedPaths.map(normalizePath).some(path => COMPLETED_READ_PRODUCER_TRIGGER_PATHS.includes(path))
    ? verifyCompletedReadProducerScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot }) : null;
  const workspaceIntakeLayoutVerification = changedPaths.map(normalizePath).some(path => WORKSPACE_INTAKE_LAYOUT_TRIGGER_PATHS.includes(path))
    ? verifyWorkspaceIntakeLayoutScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot }) : null;
  const intakeTriageRelevant = changedPaths.map(normalizePath).some(path => INTAKE_TRIAGE_TRIGGER_PATHS.includes(path));
  const intakeTriageVerification = intakeTriageRelevant
    ? verifyIntakeTriageScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, workspaceIntakeLayoutVerification })
    : null;
  const workspaceSourceVerification = verifyWorkspaceSourceScopeEvidence({
    repairAnchorSha, headSha, changedPaths, repoRoot, googleViewerAclVerification, intakeTriageVerification,
  });
  const publicUiRepairVerification = verifyPublicUiRepairScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot });
  const publicEditorialRelevant = changedPaths.map(normalizePath).some(path => PUBLIC_EDITORIAL_TRIGGER_PATHS.includes(path));
  const publicEditorialVerification = publicEditorialRelevant
    ? verifyPublicEditorialScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicUiRepairVerification })
    : null;
  const docsPricingChanged = changedPaths.map(normalizePath).some(path => DOCS_PRICING_TRIGGER_PATHS.includes(path));
  const docsPricingVerification = docsPricingChanged
    ? verifyDocsPricingScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicEditorialVerification, publicUiRepairVerification })
    : null;
  const mobileNavContrastChanged = changedPaths.map(normalizePath).some(path => MOBILE_NAV_CONTRAST_PATHS.includes(path));
  const mobileNavVerification = mobileNavContrastChanged
    ? verifyMobileNavContrastEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, publicEditorialVerification, publicUiRepairVerification })
    : null;
  const legacyPublicBrowserRelevant = changedPaths.map(normalizePath).some(path => LEGACY_PUBLIC_BROWSER_PATHS.includes(path));
  const legacyPublicBrowserVerification = legacyPublicBrowserRelevant
    ? verifyLegacyPublicBrowserScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot })
    : null;
  const persistedOcrSafetyRelevant = changedPaths.map(normalizePath).some(path => PERSISTED_OCR_SAFETY_PATHS.includes(path));
  const persistedOcrSafetyVerification = persistedOcrSafetyRelevant
    ? verifyPersistedOcrSafetyScopeEvidence({ repairAnchorSha, headSha, changedPaths, repoRoot, completedReadProducerVerification })
    : null;
  const plan = buildRepairPlan({ pullRequestBaseSha, repairAnchorSha, headSha, pullRequest: process.env.PR_NUMBER, changedPaths, workspaceSourceVerification, docsPricingVerification, mobileNavVerification, googleViewerAclVerification, googleDriveAclRefreshVerification, asyncCompileJobAuthorityVerification, intakeTriageVerification, publicEditorialVerification, legacyPublicBrowserVerification, persistedOcrSafetyVerification, workspaceIntakeLayoutVerification, completedReadProducerVerification, publicUiRepairVerification });
  writeFileSync('repair-plan.json', `${JSON.stringify(plan, null, 2)}\n`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    const values = {
      broader: String(plan.runFullHermeticVitest),
      unit: String(plan.unitFiles.length > 0),
      cdr_worker: String(plan.runCdrWorkerChecks),
      browser: String(plan.runDetailIntegrity || plan.browserFiles.length > 0),
      shardable: String(isShardablePlan(plan)),
      public_ui_capture: String(plan.requirePublicUiScreenshots),
      workspace_intake_capture: String(plan.requireWorkspaceIntakeCapture),
      workflow_static: String(plan.runWorkflowStaticGate),
      selector_tests: String(plan.groups.includes('selector-config')),
      head: headSha,
      groups: plan.groups.join(', '),
    };
    for (const [key, value] of Object.entries(values)) writeFileSync(output, `${key}=${value}\n`, { flag: 'a' });
  }
  console.log(`Repair scope: ${plan.source}`);
  console.log(`Exact head ${headSha}; repair anchor ${repairAnchorSha}; PR base ${pullRequestBaseSha}; PR ${plan.pullRequest}`);
  console.log(`Groups: ${plan.groups.join(', ')}`);
  console.log(`Changed paths (${changedPaths.length}):\n${plan.changedPaths.map(p => `  ${p}`).join('\n')}`);
  console.log(`Broader suite: ${plan.runFullHermeticVitest}; full qualification: ${plan.fullQualification}`);
}
