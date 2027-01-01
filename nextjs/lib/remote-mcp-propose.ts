import { READ_ONLY_TOOL_ANNOTATIONS } from "@/public/developer/tavonel-mcp.mjs";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { remoteMcpWorkspaceRef } from "./remote-mcp";
import { verifyDiscoveryId } from "./remote-mcp-discover";
import { content, obj, refuse, strictArgs, type Call, type Handle, type Json } from "./remote-mcp-stages";
import { MAX_CLUSTERS, MIN_CLUSTERS } from "./world-proposal";
import {
  buildSourceProposal,
  issueProposalToken,
  parseSourceGroups,
  type ProposalCaller,
  type SourceRow,
} from "./world-proposal-sources";

/*
  The tool propose_worlds, served only while TAVONEL_REMOTE_MCP_PROPOSE is exactly "true" (lib/remote-mcp.ts).

  It reads the source list with the caller's own bearer (GET /api/v1/documents, documents:read), builds the deterministic
  proposal (lib/world-proposal.ts, no model) and answers a link a signed-in person opens to approve it. It uploads,
  compiles and stores nothing. The token in the link is not an approval and no MCP tool accepts it: approving is
  POST /api/approvals/proposal, which takes a browser session only.
*/

export const PROPOSE_TOOL_NAME = "propose_worlds";
export const PROPOSE_REQUEST = { method: "GET", path: "/api/v1/documents" } as const;
/** The page a person opens. The token goes in the fragment, which no server receives or logs. */
export const PROPOSAL_APPROVAL_PAGE_PATH = "/workspace/approvals/proposal";
const STATUS = "NOT_APPROVED_NOTHING_UPLOADED_OR_COMPILED";

const COUNT = { type: "integer", minimum: 0 } as const;
const NUMBER = { type: "number", minimum: 0 } as const;
const STRING = { type: "string" } as const;
const STRINGS = { type: "array", items: STRING } as const;
const strict = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false }) as const;

export const PROPOSE_TOOL_DEFINITION = {
  name: PROPOSE_TOOL_NAME,
  title: "Propose Worlds for a person to approve",
  description:
    "Proposes how to compile sources you already hold into Worlds: you name 2 to 6 Worlds and give each the documentId values " +
    "(from list_sources) it should hold. Answers a draft from metadata only, an advisory page and credit range, and approval_url. " +
    "The range estimates processing; it is not a price or a charge. " +
    "It uploads, compiles, charges and approves nothing: give the person approval_url; only they can approve, signed in, in a browser, " +
    "within 15 minutes. Entity types are unverified guesses. Needs documents:read. A token limited to Worlds cannot use this tool. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      groups: {
        type: "array",
        minItems: MIN_CLUSTERS,
        maxItems: MAX_CLUSTERS,
        description: "One entry per World. No document may appear twice.",
        items: {
          type: "object",
          properties: {
            label: { type: "string", minLength: 1, maxLength: 80, description: "The World's name: no quote or control characters." },
            document_ids: { type: "array", minItems: 1, maxItems: COMPILE_MAX_DOCUMENTS, uniqueItems: true, items: STRING },
          },
          required: ["label", "document_ids"],
          additionalProperties: false,
        },
      },
      discovery_id: { type: "string", description: "Optional. The id discover_sources returned; it must still be valid." },
    },
    required: ["groups"],
    additionalProperties: false,
  },
  outputSchema: strict({
    status: { type: "string", const: STATUS },
    proposal_id: STRING,
    approval_url: STRING,
    expires_at: STRING,
    discovery_linked: { type: "boolean" },
    worlds: { type: "array", items: strict({ label: STRING, document_count: COUNT, total_bytes: COUNT, candidate_entity_types: STRINGS }) },
    candidate_shared_entity_types: STRINGS,
    starter_questions: STRINGS,
    ocr_skip_estimate: strict({ label: STRING, files_likely_skipping_ocr: COUNT, files_likely_needing_ocr: COUNT, files_undetermined: COUNT }),
    cost_range: strict({
      label: STRING, low_pages: COUNT, high_pages: COUNT, low_credits: NUMBER, high_credits: NUMBER, uncounted_files: COUNT,
    }),
    evidence: strict({ documents: COUNT, with_ocr_output: COUNT, without_ocr_output: COUNT }),
    consent_checklist: STRINGS,
  }),
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
} as const;

export type ProposePrincipal = ProposalCaller & { worldLimited: boolean };

/** What an issue leaves in the log: the redacted workspace ref and counts, never an id, a label or the token. */
export type ProposalAudit = { event: "remote_mcp_proposal_issued"; workspaceRef: string | null; worlds: number; documents: number; discoveryLinked: boolean; expiresAt: string };
const logIssued = (record: ProposalAudit) => {
  try { console.info(JSON.stringify(record)); } catch { /* an audit line never breaks an answer */ }
};

export function createProposeFacade(input: {
  handle: Handle; call: Call; origin: string; principal: ProposePrincipal | null; key: Buffer | null;
  audit?: (record: ProposalAudit) => void; now?: () => number;
}): Handle {
  const { handle, call, origin, principal, key } = input;
  const audit = input.audit ?? logIssued;

  async function run(raw: unknown): Promise<Json> {
    const args = strictArgs(raw, PROPOSE_TOOL_NAME, ["groups", "discovery_id"]);
    if (!principal) return refuse("AUTH_REQUIRED: this tool needs a token");
    // A World grant lets a token read named Worlds; a proposal would reach for sources outside them.
    if (principal.worldLimited) return refuse("ACCESS_DENIED: propose_worlds is not available to a token limited to Worlds");
    // No secret, no token: never an unsigned one.
    if (!key) return refuse("REMOTE_MCP_NOT_CONFIGURED: proposals are unavailable");
    const now = input.now?.() ?? Date.now();
    const discoveryId = args.discovery_id;
    if (discoveryId !== undefined && (typeof discoveryId !== "string" || !verifyDiscoveryId(discoveryId, principal, key, now))) {
      return refuse("INVALID_DISCOVERY_ID: call discover_sources again, or leave discovery_id out");
    }
    const groups = parseSourceGroups(args.groups);
    if (!groups) return refuse(`INPUT_INVALID: groups takes 2 to 6 distinct labels, each with 1 to ${COMPILE_MAX_DOCUMENTS} documentIds, none twice`);
    const listing = obj(await call({ ...PROPOSE_REQUEST }));
    if (!Array.isArray(listing?.documents)) return refuse("API_SUCCESS_SCHEMA_INVALID: propose_worlds");
    const built = buildSourceProposal(listing.documents as SourceRow[], groups);
    if (!built.ok) return refuse(`${built.code}: every document must be in list_sources, sanitized or ocr_ready, with a sanitized PDF`);

    const { proposal, evidence } = built.value;
    const issued = issueProposalToken(built.value, principal, key, now);
    const types = new Map(proposal.ontology.worlds.map((world) => [world.worldId, world.candidateEntityTypes]));
    audit({
      event: "remote_mcp_proposal_issued", workspaceRef: remoteMcpWorkspaceRef(principal.workspaceKey),
      worlds: proposal.clusters.length, documents: evidence.documents, discoveryLinked: discoveryId !== undefined, expiresAt: issued.expiresAt,
    });
    // No currency figure goes to the AI host: pages and credits, as on the approval screen.
    const { ocrSkipEstimate: ocr, costRange: cost } = proposal;
    return {
      status: STATUS,
      proposal_id: issued.proposalId,
      approval_url: `${origin}${PROPOSAL_APPROVAL_PAGE_PATH}#token=${issued.token}`,
      expires_at: issued.expiresAt,
      discovery_linked: discoveryId !== undefined,
      worlds: proposal.clusters.map((cluster) => ({
        label: cluster.label, document_count: cluster.fileCount, total_bytes: cluster.totalBytes, candidate_entity_types: types.get(cluster.id) ?? [],
      })),
      candidate_shared_entity_types: proposal.ontology.candidateSharedEntityTypes.map((entry) => entry.type),
      starter_questions: proposal.starterQuestions,
      ocr_skip_estimate: {
        label: ocr.label, files_likely_skipping_ocr: ocr.filesLikelySkippingOcr,
        files_likely_needing_ocr: ocr.filesLikelyNeedingOcr, files_undetermined: ocr.filesUndetermined,
      },
      cost_range: {
        label: cost.label, low_pages: cost.lowPages, high_pages: cost.highPages, low_credits: cost.lowCredits,
        high_credits: cost.highCredits, uncounted_files: cost.uncountedFiles,
      },
      evidence: { documents: evidence.documents, with_ocr_output: evidence.withOcrOutput, without_ocr_output: evidence.withoutOcrOutput },
      consent_checklist: proposal.consentChecklist.map((item) => item.text),
    };
  }

  return async function propose(message: unknown) {
    const { id, method, params } = (obj(message) ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (method === "tools/list") {
      const answered = obj(await handle(message));
      const result = obj(answered?.result);
      return answered && Array.isArray(result?.tools) && !principal?.worldLimited
        ? { ...answered, result: { ...result, tools: [...result.tools, PROPOSE_TOOL_DEFINITION] } } : answered;
    }
    if (method !== "tools/call" || params?.name !== PROPOSE_TOOL_NAME) return handle(message);
    try {
      return { jsonrpc: "2.0", id, result: content(await run(params.arguments)) };
    } catch (error) {
      // Only a constant-coded message travels, as in the other layers.
      const text = error instanceof Error ? error.message : "";
      const reason = /^(API_|INPUT_|INVALID_DISCOVERY_ID|SOURCE_NOT_ELIGIBLE|PROPOSAL_|AUTH_|ACCESS_DENIED|REMOTE_MCP_)/.test(text) ? text : "TOOL_FAILED";
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reason }], isError: true } };
    }
  };
}
