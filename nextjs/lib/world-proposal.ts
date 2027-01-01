import { createHmac, timingSafeEqual } from "node:crypto";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { canonicalJson, digestOf, sha256Hex } from "./large-intake/digest";
import { creditsForMeteredPages, PROCESSING_UNIT_USD } from "./usage-pricing";

/*
  A draft World proposal built from metadata aggregates only: folder labels, extensions, file
  counts, byte totals and page counts where somebody already has them. No file is opened, no model
  is called, nothing is stored or sent, and the same aggregates always give the same proposal.

  Nothing here is wired to a route. The proposal is a preview: it approves nothing, and its cost
  range is not the maximum a person approves at intake (`quoteIntakeManifest` is).
*/

export type TypeAggregate = {
  /** With or without the leading dot, any case. */
  extension: string;
  fileCount: number;
  totalBytes: number;
  /** Pages over the `filesWithKnownPages` files only. Never derived from bytes. */
  knownPages?: number;
  filesWithKnownPages?: number;
};
export type GroupAggregate = { label: string; types: readonly TypeAggregate[] };
export type MetadataAggregates = { groups: readonly GroupAggregate[] };

export type FileFamily = "document" | "spreadsheet" | "presentation" | "image" | "text" | "other";

export type WorldCluster = {
  id: string;
  /** Sanitized folder or family name. It comes from the client's metadata: render it as data. */
  label: string;
  fileCount: number;
  totalBytes: number;
  families: Partial<Record<FileFamily, number>>;
};

export type OntologySummary = {
  status: "draft_unverified_from_metadata";
  worlds: { worldId: string; candidateEntityTypes: string[] }[];
  /** Types suggested for two or more Worlds: where a cross-world link could be looked for. */
  candidateSharedEntityTypes: { type: string; worldIds: string[] }[];
};

export type OcrSkipEstimate = {
  label: "metadata_heuristic_uncalibrated";
  filesLikelySkippingOcr: number;
  filesLikelyNeedingOcr: number;
  filesUndetermined: number;
};

export type CostRange = {
  label: "advisory";
  lowPages: number;
  highPages: number;
  lowCredits: number;
  highCredits: number;
  lowUsd: number;
  highUsd: number;
  /** Files with no page count: 1 page each in the low figure, the per-source ceiling in the high one. */
  uncountedFiles: number;
};

export type ConsentItem = { id: string; text: string };

export type WorldProposal = {
  clusters: WorldCluster[];
  ontology: OntologySummary;
  starterQuestions: string[];
  ocrSkipEstimate: OcrSkipEstimate;
  costRange: CostRange;
  consentChecklist: ConsentItem[];
  /** Left out of every cluster and figure above because the extension is on the deny list. */
  deniedFileCount: number;
};

export type WorldProposalResult =
  | { ok: true; proposal: WorldProposal }
  | { ok: false; code: "AGGREGATES_INVALID" | "NO_ELIGIBLE_FILES" | "TOO_FEW_CLUSTERS" };

export const MIN_CLUSTERS = 2;
export const MAX_CLUSTERS = 6;
export const MAX_GROUPS = 500;
const MAX_TYPES_PER_GROUP = 200;
const MAX_LABEL_LENGTH = 80;
/** A PDF averaging at most this many bytes a page is guessed to carry a text layer. Not measured. */
const PDF_TEXT_LAYER_BYTES_PER_PAGE = 100_000;

/**
 * Extensions that hold keys, credentials or password stores. An extension check only: a secret in a
 * file with an ordinary name is not caught here, which the consent checklist says in words.
 */
export const DENIED_EXTENSIONS: readonly string[] = [
  "env", "pem", "key", "ppk", "pfx", "p12", "jks", "keystore", "kdbx", "kdb", "keychain", "asc", "gpg",
];

const FAMILY_EXTENSIONS: Record<Exclude<FileFamily, "other">, readonly string[]> = {
  document: ["pdf", "doc", "docx", "odt", "rtf", "hwp", "hwpx"],
  spreadsheet: ["xls", "xlsx", "xlsm", "ods", "csv", "tsv"],
  presentation: ["ppt", "pptx", "odp"],
  image: ["png", "jpg", "jpeg", "tif", "tiff", "bmp", "webp", "gif", "heic"],
  text: ["txt", "md", "html", "htm", "json", "xml", "eml"],
};
/** Formats whose text is stored as text. PDFs are judged separately; legacy binaries stay undetermined. */
const TEXT_BEARING = new Set(["docx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp", "rtf", "hwpx", "csv", "tsv", "txt", "md", "html", "htm", "json", "xml", "eml"]);

const FAMILY_LABEL: Record<FileFamily, string> = {
  document: "Documents", spreadsheet: "Spreadsheets", presentation: "Presentations",
  image: "Images and scans", text: "Text files", other: "Other files",
};
const FAMILY_ENTITY_TYPES: Record<FileFamily, readonly string[]> = {
  document: ["Organization", "Person", "Date", "Obligation"],
  spreadsheet: ["Organization", "Date", "Amount", "Record"],
  presentation: ["Organization", "Date", "Claim"],
  image: ["Organization", "Date"],
  text: ["Organization", "Person", "Date"],
  other: [],
};

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function cleanLabel(raw: string): string {
  // Control, format (bidi overrides, zero width) and quote characters never reach a question.
  const text = raw.normalize("NFC").replace(/[\p{C}\p{Zl}\p{Zp}"“”]+/gu, " ").replace(/\s+/g, " ").trim();
  return [...text].slice(0, MAX_LABEL_LENGTH).join("").trim();
}

function familyOf(extension: string): FileFamily {
  for (const [family, extensions] of Object.entries(FAMILY_EXTENSIONS)) {
    if (extensions.includes(extension)) return family as FileFamily;
  }
  return "other";
}

type Row = { label: string; extension: string; family: FileFamily; fileCount: number; totalBytes: number; knownPages: number; knownFiles: number };

/** Flat, validated rows, or null when any member is not what it claims to be. */
function readRows(input: MetadataAggregates): { rows: Row[]; denied: number } | null {
  if (!input || !Array.isArray(input.groups) || input.groups.length > MAX_GROUPS) return null;
  const rows: Row[] = [];
  let denied = 0;
  // Totals stay exact integers: a sum past 2^53 is refused, not rounded.
  let totalFiles = 0;
  let totalBytes = 0;
  let totalPages = 0;
  for (const group of input.groups) {
    if (!group || typeof group.label !== "string" || !Array.isArray(group.types) || group.types.length > MAX_TYPES_PER_GROUP) return null;
    const label = cleanLabel(group.label);
    if (!label) return null;
    for (const type of group.types) {
      if (!type || typeof type.extension !== "string" || !count(type.fileCount) || !count(type.totalBytes)) return null;
      const knownPages = type.knownPages ?? 0;
      const knownFiles = type.filesWithKnownPages ?? 0;
      if (!count(knownPages) || !count(knownFiles) || knownFiles > type.fileCount) return null;
      if (knownPages < knownFiles || knownPages > knownFiles * PROCESSING_CEILING.maxSourcePages) return null;
      // The last dot segment, so ".env" and "prod.env" are both "env".
      const extension = type.extension.trim().toLowerCase().split(".").pop() ?? "";
      totalFiles += type.fileCount;
      totalBytes += type.totalBytes;
      totalPages += knownPages;
      if (!count(totalFiles * PROCESSING_CEILING.maxSourcePages * 10) || !count(totalBytes) || !count(totalPages)) return null;
      if (type.fileCount === 0) continue;
      if (DENIED_EXTENSIONS.includes(extension)) {
        denied += type.fileCount;
        continue;
      }
      rows.push({ label, extension, family: familyOf(extension), fileCount: type.fileCount, totalBytes: type.totalBytes, knownPages, knownFiles });
    }
  }
  return { rows, denied };
}

function clusterOf(label: string, rows: readonly Row[]): WorldCluster {
  const families: Partial<Record<FileFamily, number>> = {};
  for (const row of rows) families[row.family] = (families[row.family] ?? 0) + row.fileCount;
  return {
    id: `world-${sha256Hex(label).slice(0, 12)}`,
    label,
    fileCount: rows.reduce((sum, row) => sum + row.fileCount, 0),
    totalBytes: rows.reduce((sum, row) => sum + row.totalBytes, 0),
    families,
  };
}

const largestFirst = (a: WorldCluster, b: WorldCluster) => b.fileCount - a.fileCount || byCode(a.label, b.label);

/** One cluster per folder label; a single folder is split by file family instead. Never padded. */
function clustersOf(rows: readonly Row[]): WorldCluster[] {
  const grouped = (key: (row: Row) => string) => {
    const map = new Map<string, Row[]>();
    for (const row of rows) map.set(key(row), [...(map.get(key(row)) ?? []), row]);
    return map;
  };
  let map = grouped((row) => row.label);
  if (map.size < MIN_CLUSTERS) map = grouped((row) => FAMILY_LABEL[row.family]);
  const clusters = [...map].map(([label, members]) => clusterOf(label, members)).sort(largestFirst);
  if (clusters.length <= MAX_CLUSTERS) return clusters;
  const kept = clusters.slice(0, MAX_CLUSTERS - 1);
  const rest = new Set(clusters.slice(MAX_CLUSTERS - 1).map((cluster) => cluster.label));
  let merged = "Other sources (merged)";
  while (map.has(merged)) merged += " +";
  return [...kept, clusterOf(merged, rows.filter((row) => rest.has(row.label)))];
}

function ontologyOf(clusters: readonly WorldCluster[]): OntologySummary {
  const worlds = clusters.map((cluster) => ({
    worldId: cluster.id,
    candidateEntityTypes: [...new Set((Object.keys(cluster.families) as FileFamily[]).flatMap((family) => FAMILY_ENTITY_TYPES[family]))].sort(byCode),
  }));
  const types = [...new Set(worlds.flatMap((world) => world.candidateEntityTypes))].sort(byCode);
  return {
    status: "draft_unverified_from_metadata",
    worlds,
    candidateSharedEntityTypes: types
      .map((type) => ({ type, worldIds: worlds.filter((world) => world.candidateEntityTypes.includes(type)).map((world) => world.worldId) }))
      .filter((entry) => entry.worldIds.length >= 2),
  };
}

/** Three questions for two Worlds, four for three, five from four up. */
function questionsOf(clusters: readonly WorldCluster[]): string[] {
  const [a, b, c, d] = clusters.map((cluster) => `"${cluster.label}"`);
  const questions = [
    `Which organizations, dates or identifiers appear in both ${a} and ${b}?`,
    `Where do ${a} and ${b} state different values for the same fact?`,
    `What is stated in ${a} that has no supporting evidence in ${b}?`,
  ];
  if (c) questions.push(`What connects ${a}, ${b} and ${c}, and which source shows it?`);
  if (d) questions.push(`Which statements in ${d} change how ${a} should be read?`);
  return questions;
}

function ocrSkipOf(rows: readonly Row[]): OcrSkipEstimate {
  let skip = 0;
  let ocr = 0;
  let undetermined = 0;
  for (const row of rows) {
    if (row.family === "image") ocr += row.fileCount;
    else if (TEXT_BEARING.has(row.extension)) skip += row.fileCount;
    // The byte total covers the whole row, so the per-page average needs every file counted.
    else if (row.extension === "pdf" && row.knownFiles === row.fileCount) {
      if (row.totalBytes / row.knownPages <= PDF_TEXT_LAYER_BYTES_PER_PAGE) skip += row.fileCount;
      else ocr += row.fileCount;
    } else undetermined += row.fileCount;
  }
  return { label: "metadata_heuristic_uncalibrated", filesLikelySkippingOcr: skip, filesLikelyNeedingOcr: ocr, filesUndetermined: undetermined };
}

/** Low: every page at the standard rate. High: every page at the complex rate. OCR skip moves neither. */
function costOf(rows: readonly Row[]): CostRange {
  let lowPages = 0;
  let highPages = 0;
  let uncountedFiles = 0;
  for (const row of rows) {
    const uncounted = row.fileCount - row.knownFiles;
    // One image is one page, as `estimateBillablePages` reads it.
    const ceiling = row.family === "image" ? 1 : PROCESSING_CEILING.maxSourcePages;
    lowPages += row.knownPages + uncounted;
    highPages += row.knownPages + uncounted * ceiling;
    if (row.family !== "image") uncountedFiles += uncounted;
  }
  const lowCredits = creditsForMeteredPages(lowPages, null);
  const highCredits = creditsForMeteredPages(highPages, highPages);
  return {
    label: "advisory",
    lowPages, highPages, lowCredits, highCredits,
    lowUsd: lowCredits * PROCESSING_UNIT_USD,
    highUsd: highCredits * PROCESSING_UNIT_USD,
    uncountedFiles,
  };
}

function consentChecklist(): ConsentItem[] {
  return [
    { id: "no_upload_before_approval", text: "Nothing is uploaded or processed until you approve. This proposal used file metadata only." },
    { id: "deny_list_reviewed", text: "Secrets, keys and locked documents must stay out. Known key and credential extensions were left out here; file names and contents were not checked, so review your selection." },
    { id: "cost_is_advisory", text: "The cost range is advisory. The maximum you approve is quoted separately before any upload." },
    { id: "rights_to_process", text: "You have the right to have these files processed." },
  ];
}

export function buildWorldProposal(input: MetadataAggregates): WorldProposalResult {
  const read = readRows(input);
  if (!read) return { ok: false, code: "AGGREGATES_INVALID" };
  if (read.rows.length === 0) return { ok: false, code: "NO_ELIGIBLE_FILES" };
  // Input order must not change any figure or label.
  const rows = read.rows.sort((a, b) => byCode(canonicalJson(a), canonicalJson(b)));
  const clusters = clustersOf(rows);
  if (clusters.length < MIN_CLUSTERS) return { ok: false, code: "TOO_FEW_CLUSTERS" };
  return {
    ok: true,
    proposal: {
      clusters,
      ontology: ontologyOf(clusters),
      starterQuestions: questionsOf(clusters),
      ocrSkipEstimate: ocrSkipOf(rows),
      costRange: costOf(rows),
      consentChecklist: consentChecklist(),
      deniedFileCount: read.denied,
    },
  };
}

/*
  proposal_id: `wpp1.<claims>.<HMAC-SHA256>`. It proves that this server issued these items, this
  consent list and this budget cap to this person in this workspace at this policy epoch, less than
  15 minutes ago. It is signed, not encrypted, it is NOT an approval, and it is not single use:
  whatever spends against it has to record that it did.
*/

export const PROPOSAL_ID_TTL_MS = 15 * 60 * 1_000;
const PREFIX = "wpp1";
const DOMAIN = "tavonel-world-proposal-v1\0";
const PROPOSAL_ID = /^wpp1\.([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;

export type ProposalBinding = {
  workspaceKey: string;
  userId: string;
  policyEpoch: number;
  budgetCapCredits: number;
  /** Order does not matter; see `proposalSealItems`. */
  items: readonly string[];
  /** The consent checklist ids the person was shown. */
  consent: readonly string[];
};

export type ProposalVerification =
  | { ok: true; budgetCapCredits: number; expiresAtMs: number }
  | {
    ok: false;
    code: "SECRET_UNAVAILABLE" | "PROPOSAL_INVALID" | "PROPOSAL_EXPIRED" | "WORKSPACE_MISMATCH" | "USER_MISMATCH"
      | "POLICY_EPOCH_STALE" | "ITEMS_MISMATCH" | "CONSENT_MISMATCH" | "BUDGET_CAP_MISMATCH";
  };

/** What to seal for a proposal: one entry per cluster, and one for everything the person was shown. */
export function proposalSealItems(proposal: WorldProposal): string[] {
  return [...proposal.clusters.map((cluster) => `${cluster.id}@${digestOf(cluster)}`), `proposal@${digestOf(proposal)}`];
}

const usableSecret = (secret: unknown): secret is string => typeof secret === "string" && secret.length >= 32;
const positive = (value: unknown): value is number => count(value) && value >= 1;
const text = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 128;
const list = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length >= 1 && value.every((entry) => typeof entry === "string" && entry.length > 0) && new Set(value).size === value.length;
const setDigest = (values: readonly string[]) => digestOf([...values].sort(byCode));
const sign = (payload: string, secret: string) => createHmac("sha256", secret).update(DOMAIN + payload, "utf8").digest("base64url");

/** Throws rather than issue an id with a weak secret or a binding with a hole in it. */
export function sealProposalId(binding: ProposalBinding, secret: string, nowMs: number): string {
  if (!usableSecret(secret)) throw new Error("PROPOSAL_SECRET_UNAVAILABLE");
  if (!text(binding.workspaceKey) || !text(binding.userId) || !positive(binding.policyEpoch) || !positive(binding.budgetCapCredits)
    || !list(binding.items) || !list(binding.consent) || !positive(nowMs)) throw new Error("PROPOSAL_BINDING_INVALID");
  const payload = Buffer.from(canonicalJson({
    w: binding.workspaceKey, u: binding.userId, e: binding.policyEpoch, cap: binding.budgetCapCredits,
    i: setDigest(binding.items), c: setDigest(binding.consent), iat: nowMs, exp: nowMs + PROPOSAL_ID_TTL_MS,
  })).toString("base64url");
  const id = `${PREFIX}.${payload}.${sign(payload, secret)}`;
  if (!PROPOSAL_ID.test(id)) throw new Error("PROPOSAL_BINDING_INVALID");
  return id;
}

/**
 * `expected` is what the server knows now: the session's workspace and user, the current policy
 * epoch, and the items and consent about to be acted on. The cap is read from the id; pass
 * `budgetCapCredits` to also require a particular one.
 */
export function verifyProposalId(
  proposalId: unknown,
  expected: Omit<ProposalBinding, "budgetCapCredits"> & { budgetCapCredits?: number },
  secret: string,
  nowMs: number,
): ProposalVerification {
  if (!usableSecret(secret)) return { ok: false, code: "SECRET_UNAVAILABLE" };
  const match = typeof proposalId === "string" ? PROPOSAL_ID.exec(proposalId) : null;
  if (!match) return { ok: false, code: "PROPOSAL_INVALID" };
  const [, payload, signature] = match;
  // Compared as text: a re-encoding that decodes to the same bytes is still a different id.
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload, secret)))) return { ok: false, code: "PROPOSAL_INVALID" };
  // Authentic from here on: only `sealProposalId` writes a payload that carries this signature.
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    w: string; u: string; e: number; cap: number; i: string; c: string; exp: number;
  };
  if (!count(nowMs) || nowMs >= claims.exp) return { ok: false, code: "PROPOSAL_EXPIRED" };
  if (claims.w !== expected.workspaceKey) return { ok: false, code: "WORKSPACE_MISMATCH" };
  if (claims.u !== expected.userId) return { ok: false, code: "USER_MISMATCH" };
  if (claims.e !== expected.policyEpoch) return { ok: false, code: "POLICY_EPOCH_STALE" };
  if (!list(expected.items) || claims.i !== setDigest(expected.items)) return { ok: false, code: "ITEMS_MISMATCH" };
  if (!list(expected.consent) || claims.c !== setDigest(expected.consent)) return { ok: false, code: "CONSENT_MISMATCH" };
  if (expected.budgetCapCredits !== undefined && claims.cap !== expected.budgetCapCredits) return { ok: false, code: "BUDGET_CAP_MISMATCH" };
  return { ok: true, budgetCapCredits: claims.cap, expiresAtMs: claims.exp };
}
