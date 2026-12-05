/*
  WO-CN-00 — the shapes every Connect work order shares. Pure types and constants: no import, no function with
  an effect, no runtime module. Design: receipts/WO-DESIGN-CONNECT/DESIGN.md sections 4.3, 5, 9, 12.

  Three rules that the types encode:
  - A price, a page count or a credit figure here is a field a quote filled in. Nothing in this file computes one.
  - A route is a decision per document, shown with its pages, credits and consent. No route is the lesser one.
  - Absolute paths never appear: roots are opaque ids, items are opaque ids, folders are aliases.
*/

// ---- Source grant (Type B: which folders, which actions, how much, until when) ---------------------------------

export const SOURCE_GRANT_ACTIONS = ["list_metadata", "read_content_local", "upload_for_processing", "watch"] as const;
export type SourceGrantAction = (typeof SOURCE_GRANT_ACTIONS)[number];

export const ROUTE_POLICIES = ["cloud_allowed", "local_only"] as const;
export type RoutePolicy = (typeof ROUTE_POLICIES)[number];

/** What the customer's AI assistant may see of the plan. Changed only in the signed-in web app. */
export const SHARE_WITH_AGENT_LEVELS = ["aggregates", "names", "redacted_content"] as const;
export type ShareWithAgent = (typeof SHARE_WITH_AGENT_LEVELS)[number];

export const DEFAULT_ROUTE_POLICY: RoutePolicy = "cloud_allowed";
export const DEFAULT_SHARE_WITH_AGENT: ShareWithAgent = "aggregates";
/** Auto-approval inside the envelope is a per-grant opt-in and starts off. */
export const DEFAULT_AUTO_APPROVE_PLANS = false;

export type SourceGrant = {
  readonly grantId: string;
  readonly workspaceKey: string;
  readonly userId: string;
  readonly deviceLabel: string;
  readonly principalKind: "local_bridge";
  readonly actions: readonly SourceGrantAction[];
  /** Opaque root ids. The absolute path stays on the customer's computer. */
  readonly where: readonly string[];
  readonly excludeProfiles: readonly string[];
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxCredits: number;
  readonly maxCreditsPerPlan: number;
  /** ISO 8601 with an offset. */
  readonly validUntil: string;
  readonly routePolicy: RoutePolicy;
  readonly shareWithAgent: ShareWithAgent;
  readonly autoApprovePlans: boolean;
  readonly authorizationRevision: number;
  readonly createdAt: string;
  readonly revokedAt: string | null;
};

// ---- Routes -----------------------------------------------------------------------------------------------------

export const ROUTE_KINDS = ["cloud_native", "cloud_ocr", "local_native", "skipped"] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];

/** Where an item stands before a person or a rule has chosen: no capability evidence means no guess. */
export type ItemRouteState = RouteKind | "needs_decision";

export const SKIP_REASONS = [
  "encrypted",
  "secret",
  "oversize",
  "empty",
  "duplicate",
  "excluded_by_policy",
  "type_not_accepted",
  "needs_text_recognition_on_this_computer",
  "cloud_route_not_chosen",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** Pages are claims except where measured. Unknown pages are priced at the quote's own ceiling, never a guess here. */
export type PageBasis = { readonly measured: number; readonly declared: number; readonly unknown: number };

/** The consent a route is covered by. `null` for a route that moves nothing. */
export const CONSENT_KINDS = [
  "bridge_login",
  "cloud_native",
  "cloud_ocr",
  "local_only_items",
  "share_with_agent",
  "contribution_private",
  "contribution_catalog",
] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

export type CloudRoute = {
  readonly kind: "cloud_native" | "cloud_ocr";
  readonly items: number;
  readonly bytes: number;
  readonly pages: PageBasis;
  readonly credits: { readonly reserved: number; readonly max: number };
  readonly usd: { readonly estimate: number; readonly max: number };
  readonly consent: { readonly kind: "cloud_native" | "cloud_ocr"; readonly required: true };
};

export type LocalNativeRoute = {
  readonly kind: "local_native";
  readonly items: number;
  readonly bytes: number;
  readonly credits: 0;
  readonly usd: 0;
  /** The person's acknowledgement of what stays here and what is skipped; it moves no content. */
  readonly consent: { readonly kind: "local_only_items"; readonly required: boolean };
};

export type SkippedRoute = {
  readonly kind: "skipped";
  readonly items: number;
  readonly byReason: Readonly<Partial<Record<SkipReason, number>>>;
  readonly consent: null;
};

export type Route = CloudRoute | LocalNativeRoute | SkippedRoute;

export type RouteSummary = {
  readonly cloud_native: CloudRoute;
  readonly cloud_ocr: CloudRoute;
  readonly local_native: LocalNativeRoute;
  readonly skipped: SkippedRoute;
  readonly needs_decision: number;
};

// ---- Plan, quote ------------------------------------------------------------------------------------------------

export const INGEST_PLAN_STATES = ["draft", "proposed", "approved", "transferring", "paused", "complete", "withdrawn", "expired"] as const;
export type IngestPlanState = (typeof INGEST_PLAN_STATES)[number];

export const PAUSED_BECAUSE = ["needs_allowance", "refused", "bridge_offline"] as const;
export type PausedBecause = (typeof PAUSED_BECAUSE)[number];

export type Sha256Digest = `sha256:${string}`;

export type IngestPlan = {
  readonly planId: string;
  readonly grantId: string;
  readonly state: IngestPlanState;
  readonly pausedBecause: PausedBecause | null;
  readonly manifestDigest: Sha256Digest;
  readonly policyFingerprint: string;
  readonly pricingFingerprint: string;
  readonly counts: { readonly items: number; readonly bytes: number };
  readonly routeSummary: RouteSummary;
  readonly createdAt: string;
};

/*
  A plan item has two names. The quote step sends only the neutral one; the real one is sent after the person approves the
  plan, and only if they chose to share names (SourceGrant.shareWithAgent is a different matter: it governs the AI assistant).
*/
export type PlanItemName = {
  /** Sent at the quote step: `file-`, an index of at least three digits, and the real extension, e.g. file-001.pdf. Never the real name. */
  readonly quoteName: string;
  /** The real name. Stays on this computer until the plan is approved, and is sent then only if the person chose to share names. */
  readonly displayName: string;
};

export const QUOTE_NAME_PATTERN = /^file-[0-9]{3,}\.[a-z0-9]{1,8}$/;

export type PartialApprovalOrder = "smaller_first" | "folder_order";

export type PlanQuote = {
  readonly routes: RouteSummary;
  readonly allowance: {
    readonly pagesLeft: number;
    readonly coveredNow: { readonly items: number; readonly pages: number };
    readonly needsMore: { readonly items: number; readonly pages: number; readonly credits: number };
  };
  readonly envelope: { readonly creditsLeft: number; readonly withinEnvelope: boolean };
  readonly pricingFingerprint: string;
  readonly stale: boolean;
  readonly upgradeUrl: string | null;
};

// ---- Consent record (what the person agreed to, kept on the receipt) -------------------------------------------

export type ConsentRecord = {
  readonly kind: ConsentKind;
  /** The version of the fixed text shown (CONNECT_CONSENT_TEXT_VERSION at the time). */
  readonly textVersion: string;
  readonly grantId: string | null;
  readonly planId: string | null;
  /** How many items the agreement covered; null where it is not about items. */
  readonly itemCount: number | null;
  /** Set only for `share_with_agent`. */
  readonly shareLevel: ShareWithAgent | null;
  /** Set only for `contribution_catalog`; absent consent is false. */
  readonly trainingAndBenchmarkUse: boolean | null;
  readonly recordedAt: string;
  /** Always a person in a signed-in session; an agent or a bridge cannot record consent. */
  readonly recordedBy: "signed_in_person";
};

// ---- Tool table schema (DESIGN 12.0) ----------------------------------------------------------------------------

export type ToolSurface = "A" | "B";
/** RO read-only; LW local write; NW network write; DS destructive. */
export type ToolAnnotation = "RO" | "LW" | "NW" | "DS";
/** C0 none; C1 host prompt; C2 person confirms in a signed-in session; C3 re-authentication (reserved). */
export type ConfirmationLevel = "C0" | "C1" | "C2" | "C3";
export type AgentScope = "agent:read" | "agent:steward" | "agent:propose";

export type ConnectToolSpec = {
  readonly name: string;
  readonly surface: ToolSurface;
  readonly title: string;
  /** Agent scope on surface A; the grant action on surface B (`null` for a tool that needs none). */
  readonly scope: AgentScope | SourceGrantAction | null;
  readonly annotation: ToolAnnotation;
  readonly openWorld: boolean;
  readonly confirmation: ConfirmationLevel;
  /** Property names of the input object. The schema is `additionalProperties: false`; none may name a path, url, bytes or tenant. */
  readonly input: readonly string[];
  /** Codes beyond the ones every tool may return (INPUT_INVALID). Each is a key of CONNECT_ERRORS. */
  readonly failureCodes: readonly string[];
  /** `connect.<tool>.<code>` event name stem; never carries a path, name, token or content. */
  readonly event: string | null;
  readonly auditRow: boolean;
  /** Start value per credential per minute, uncalibrated. `null` for a local tool. */
  readonly ratePerMinute: number | null;
};

const A_FLAG = ["FLAG_OFF", "UNAVAILABLE", "RATE_LIMITED"] as const;

/*
  Surface A is the remote agent MCP route (proposes). Surface B is the local Bridge over stdio. The ontology rows
  (get_ontology ... get_ontology_history) are listed for the tool count, but CN-10 builds them: they depend on
  the Steward, and the PATCH_* codes that preview_ontology_patch also returns belong to the Steward module.
*/
export const CONNECT_TOOLS: readonly ConnectToolSpec[] = [
  { name: "get_connect_status", surface: "A", title: "Connect status", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.status", auditRow: false, ratePerMinute: 120 },
  { name: "list_ingest_plans", surface: "A", title: "List plans", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: ["cursor"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.plans", auditRow: false, ratePerMinute: 120 },
  { name: "get_ingest_plan", surface: "A", title: "Get plan", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: ["planId"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.plan", auditRow: false, ratePerMinute: 120 },
  { name: "get_ingest_progress", surface: "A", title: "Plan progress", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: ["planId"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.progress", auditRow: false, ratePerMinute: 120 },
  { name: "get_allowance", surface: "A", title: "Allowance", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: [...A_FLAG], event: "connect.allowance", auditRow: false, ratePerMinute: 60 },
  { name: "get_ontology", surface: "A", title: "Get ontology", scope: "agent:steward", annotation: "RO", openWorld: false, confirmation: "C0", input: ["collectionId", "manifestDigest"], failureCodes: [...A_FLAG, "NOT_FOUND", "WORLD_NOT_ACTIVE"], event: "connect.ontology", auditRow: false, ratePerMinute: 60 },
  { name: "suggest_ontology_from_coverage", surface: "A", title: "Suggest ontology changes", scope: "agent:steward", annotation: "RO", openWorld: false, confirmation: "C0", input: ["collectionId", "cqId"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.suggest", auditRow: false, ratePerMinute: 30 },
  { name: "preview_ontology_patch", surface: "A", title: "Preview ontology change", scope: "agent:steward", annotation: "RO", openWorld: false, confirmation: "C0", input: ["collectionId", "baseManifestDigest", "ops"], failureCodes: [...A_FLAG, "NOT_FOUND", "PROPOSAL_BASE_NOT_HEAD"], event: "connect.preview", auditRow: false, ratePerMinute: 30 },
  { name: "get_ontology_history", surface: "A", title: "Ontology history", scope: "agent:steward", annotation: "RO", openWorld: false, confirmation: "C0", input: ["collectionId", "cursor"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.history", auditRow: false, ratePerMinute: 60 },
  { name: "search_catalog", surface: "A", title: "Search the catalog", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: ["query", "cursor"], failureCodes: [...A_FLAG], event: "connect.catalog", auditRow: false, ratePerMinute: 60 },
  { name: "get_listing", surface: "A", title: "Get listing", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: ["releaseId"], failureCodes: [...A_FLAG, "NOT_FOUND"], event: "connect.listing", auditRow: false, ratePerMinute: 60 },
  { name: "list_my_entitlements", surface: "A", title: "List my Worlds", scope: "agent:read", annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: [...A_FLAG], event: "connect.entitlements", auditRow: false, ratePerMinute: 60 },
  { name: "propose_world_mount", surface: "A", title: "Suggest adding a World", scope: "agent:propose", annotation: "LW", openWorld: false, confirmation: "C2", input: ["releaseId", "idempotencyKey"], failureCodes: [...A_FLAG, "NOT_FOUND", "LISTING_NOT_FREE", "PROPOSAL_OPEN_LIMIT", "IDEMPOTENCY_CONFLICT"], event: "connect.mount", auditRow: true, ratePerMinute: 10 },
  { name: "propose_world_purchase", surface: "A", title: "Suggest buying a World", scope: "agent:propose", annotation: "LW", openWorld: false, confirmation: "C2", input: ["releaseId", "idempotencyKey"], failureCodes: [...A_FLAG, "NOT_FOUND", "LISTING_NOT_PURCHASABLE", "SALE_NOT_OPEN"], event: "connect.purchase", auditRow: true, ratePerMinute: 10 },

  { name: "bridge_status", surface: "B", title: "Bridge status", scope: null, annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: ["NOT_LOGGED_IN", "GRANT_EXPIRED", "GRANT_REVOKED", "UNSUPPORTED_PLATFORM", "CHANNEL_DIGEST_MISMATCH"], event: null, auditRow: false, ratePerMinute: null },
  { name: "list_roots", surface: "B", title: "List folders", scope: "list_metadata", annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: ["NOT_LOGGED_IN"], event: null, auditRow: false, ratePerMinute: null },
  { name: "request_root", surface: "B", title: "How to add a folder", scope: "list_metadata", annotation: "RO", openWorld: false, confirmation: "C0", input: ["alias"], failureCodes: [], event: null, auditRow: false, ratePerMinute: null },
  { name: "scan_root", surface: "B", title: "Scan a folder", scope: "list_metadata", annotation: "RO", openWorld: false, confirmation: "C0", input: ["rootId", "mode"], failureCodes: ["ROOT_NOT_APPROVED", "ROOT_UNSUPPORTED", "SCAN_BUDGET_EXCEEDED", "SCAN_FAIL_CLOSED"], event: "scan.completed", auditRow: false, ratePerMinute: null },
  { name: "classify_plan", surface: "B", title: "Sort the files", scope: "read_content_local", annotation: "LW", openWorld: false, confirmation: "C0", input: ["planId", "level"], failureCodes: ["PLAN_NOT_FOUND", "PLAN_STALE", "READ_NOT_ALLOWED"], event: "classify.completed", auditRow: false, ratePerMinute: null },
  { name: "list_plan_items", surface: "B", title: "List files in the plan", scope: "list_metadata", annotation: "RO", openWorld: false, confirmation: "C0", input: ["planId", "class", "route", "cursor"], failureCodes: ["PLAN_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "preview_redaction", surface: "B", title: "Preview what is masked", scope: "read_content_local", annotation: "RO", openWorld: false, confirmation: "C0", input: ["planId", "itemId", "maxChars"], failureCodes: ["READ_NOT_ALLOWED", "ITEM_NOT_FOUND", "ITEM_CHANGED"], event: "redaction.previewed", auditRow: false, ratePerMinute: 20 },
  { name: "set_selection", surface: "B", title: "Choose files", scope: "list_metadata", annotation: "LW", openWorld: false, confirmation: "C0", input: ["planId", "include", "exclude", "hold"], failureCodes: ["DEFAULT_DENY_CLASS", "PLAN_NOT_FOUND"], event: "selection.changed", auditRow: false, ratePerMinute: null },
  { name: "set_route", surface: "B", title: "Choose a route", scope: "list_metadata", annotation: "LW", openWorld: false, confirmation: "C0", input: ["planId", "itemIds", "class", "route"], failureCodes: ["ROUTE_NOT_AVAILABLE", "ROUTE_POLICY_LOCAL_ONLY", "PLAN_NOT_FOUND"], event: "route.changed", auditRow: false, ratePerMinute: null },
  { name: "undo_last_change", surface: "B", title: "Undo", scope: "list_metadata", annotation: "LW", openWorld: false, confirmation: "C0", input: ["planId", "undoToken"], failureCodes: ["NOTHING_TO_UNDO", "PLAN_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "quote_plan", surface: "B", title: "Get a quote", scope: "upload_for_processing", annotation: "RO", openWorld: true, confirmation: "C0", input: ["planId"], failureCodes: ["QUOTE_STALE", "NOT_LOGGED_IN", "INTAKE_PRICE_STALE", "SOURCE_EXCEEDS_PROCESSING_CEILING", "TRIAL_FILE_TOO_LARGE", "TRIAL_ARCHIVE_NOT_INCLUDED", "NETWORK_UNAVAILABLE"], event: "quote.requested", auditRow: false, ratePerMinute: 10 },
  { name: "submit_plan", surface: "B", title: "Ask for approval", scope: "upload_for_processing", annotation: "NW", openWorld: true, confirmation: "C2", input: ["planId", "partial"], failureCodes: ["PLAN_STALE", "ENVELOPE_EXCEEDED", "PROPOSAL_OPEN_LIMIT", "IDEMPOTENCY_CONFLICT", "CONSENT_ROUTE_MISSING", "TRIAL_LOCAL_ONLY", "NETWORK_UNAVAILABLE"], event: "plan.proposed", auditRow: true, ratePerMinute: 5 },
  { name: "run_ingest", surface: "B", title: "Send approved files", scope: "upload_for_processing", annotation: "NW", openWorld: true, confirmation: "C0", input: ["planId"], failureCodes: ["NOT_APPROVED", "PLAN_APPROVAL_EXPIRED", "ITEM_CHANGED", "NEEDS_ALLOWANCE", "ENVELOPE_EXCEEDED", "GRANT_REVOKED", "UPLOAD_REFUSED", "ROUTE_CONSENT_MISSING", "NETWORK_UNAVAILABLE"], event: "transfer", auditRow: true, ratePerMinute: null },
  { name: "get_ingest_status", surface: "B", title: "Progress on this computer", scope: "upload_for_processing", annotation: "RO", openWorld: false, confirmation: "C0", input: ["planId"], failureCodes: ["PLAN_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "control_ingest", surface: "B", title: "Pause, resume or cancel", scope: "upload_for_processing", annotation: "LW", openWorld: false, confirmation: "C1", input: ["planId", "action"], failureCodes: ["NOT_APPROVED", "PLAN_NOT_FOUND"], event: "transfer.controlled", auditRow: false, ratePerMinute: null },
  { name: "start_sync", surface: "B", title: "Keep a folder up to date", scope: "watch", annotation: "NW", openWorld: true, confirmation: "C2", input: ["rootId", "intervalMinutes"], failureCodes: ["WATCH_NOT_ALLOWED"], event: "sync.started", auditRow: true, ratePerMinute: null },
  { name: "stop_sync", surface: "B", title: "Stop keeping in sync", scope: "watch", annotation: "LW", openWorld: false, confirmation: "C0", input: ["rootId"], failureCodes: [], event: "sync.stopped", auditRow: false, ratePerMinute: null },
  { name: "forget_root", surface: "B", title: "Forget a folder", scope: "list_metadata", annotation: "DS", openWorld: false, confirmation: "C1", input: ["rootId"], failureCodes: ["ROOT_NOT_APPROVED"], event: null, auditRow: false, ratePerMinute: null },
  { name: "disconnect_this_computer", surface: "B", title: "Disconnect this computer", scope: null, annotation: "DS", openWorld: true, confirmation: "C1", input: [], failureCodes: ["NETWORK_UNAVAILABLE"], event: "grant.revoked", auditRow: true, ratePerMinute: null },
  { name: "build_local_world", surface: "B", title: "Build a World on this computer", scope: "read_content_local", annotation: "LW", openWorld: false, confirmation: "C0", input: ["planId", "itemIds", "class"], failureCodes: ["ENGINE_NOT_INSTALLED", "ROUTE_NOT_LOCAL", "ITEM_CHANGED", "BUILD_FAILED"], event: "local.build.completed", auditRow: false, ratePerMinute: null },
  { name: "list_local_worlds", surface: "B", title: "List Worlds on this computer", scope: null, annotation: "RO", openWorld: false, confirmation: "C0", input: [], failureCodes: [], event: null, auditRow: false, ratePerMinute: null },
  { name: "verify_local_package", surface: "B", title: "Check a World package", scope: null, annotation: "RO", openWorld: false, confirmation: "C0", input: ["worldId"], failureCodes: ["PACKAGE_INVALID", "WORLD_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "serve_local_world", surface: "B", title: "How to use a World here", scope: null, annotation: "RO", openWorld: false, confirmation: "C0", input: ["worldId"], failureCodes: ["WORLD_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "contribute_world_preview", surface: "B", title: "Preview giving a World", scope: "upload_for_processing", annotation: "RO", openWorld: false, confirmation: "C0", input: ["worldId", "mode"], failureCodes: ["CONTRIBUTE_NOT_AVAILABLE", "WORLD_NOT_FOUND"], event: null, auditRow: false, ratePerMinute: null },
  { name: "submit_contribution", surface: "B", title: "Give a World to TAVONEL", scope: "upload_for_processing", annotation: "NW", openWorld: true, confirmation: "C2", input: ["worldId", "mode", "idempotencyKey"], failureCodes: ["CONTRIBUTE_NOT_AVAILABLE", "RIGHTS_INCOMPLETE", "LICENCE_MISSING", "IDEMPOTENCY_CONFLICT", "NETWORK_UNAVAILABLE"], event: "contribution.proposed", auditRow: true, ratePerMinute: 2 },
];
