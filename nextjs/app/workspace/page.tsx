"use client";







import "@/app/tavonel-workspace.css";
import Link from "next/link";
import Logomark from "@/components/logomark";
import WorldExplorer from "@/components/world-explorer";
import { FileText, ShieldCheck, UploadCloud } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { activationPolicy, type ActivationCapability } from "@/lib/activation-policy";
import { compiledWorldReadyNotice, failureSentence, isSizeLimitFailure, noEntitiesNote, offersUpgrade, originUnprovenCopy, pageLocale, REVIEW_REQUIRED_ACTIVATION_NOTE, reviewPackageNotice } from "@/lib/workspace-failure-copy";
import { askAbstentionCopy, askSourceCopy, CITED_EVIDENCE_NOT_IN_PACKET, EVIDENCE_EXCEEDS_ANSWER_LIMIT, qualifyAskWorldModel, resolveCitationRegion } from "@/lib/workspace-ask-copy";
import type { DocumentListItem } from "@/lib/immutable-keys";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import { loginUrlForWorkspace } from "@/lib/login-next";
import { OWNER_ACCESS_ACTIVE_SENTENCE, useCheckout, type NoticeTone } from "@/lib/use-checkout";
import { billingCardHeading, type BillingStatusAccount, type EntitlementWaitResult } from "@/lib/entitlement-wait";
import { formatCount, formatTimestamp } from "@/lib/format";
import { HELD_BACK, shortReference, workspaceDocumentTitle } from "@/lib/plain-language";
import { clearanceEvidenceFromView, evaluateActivationGate, reviewReasonsAreClearable } from "@/lib/review-clearance";
import { useReviewClearance } from "@/lib/use-review-clearance";
import { ReviewClearancePanel } from "@/components/review-clearance-panel";
import { countNoun } from "@/lib/plural";
import { decideCheckoutResume, heldOfferSentence, readOfferParam, rememberCheckoutIntent, takeCheckoutIntent, type ResumeAccess } from "@/lib/checkout-intent";
import { BILLING_OFFERS, LOCAL_FOLDER_AGENT_SENTENCE, type BillingOfferCode } from "@/lib/billing-catalog";
import { parsePublicStatusV2 } from "@/lib/public-status-contract";
import { putWithProgress } from "@/lib/upload-transfer";
import { pendingRetries, retryPromptSentence, retrySentence, type RetrySet } from "@/lib/upload-retry";
import {
  estimateBillablePages,
  formatUsd,
  pageCountLabel,
  quoteCompilePages,
  quoteIntakeManifest,
  intakePricingFingerprint,
  weakestConfidence,
  type PageEstimate,
  type PageEstimateConfidence,
} from "@/lib/usage-pricing";
import {
  deriveFileKey,
  intakeManifestDigest,
  newAttemptKey,
  uploadApprovedMember,
  cancelFailedIntakeSetMember,
  saveIntakeAttempt,
  loadIntakeAttempt,
  clearIntakeAttempt,
  readApprovalStatus,
  readApprovalStatusResult,
  postApprovalAndReconcile,
  reconcilePriorAttemptForNewLineage,
  matchReselection,
  shouldReuseAttemptKey,
  compilableDocumentIds as approvedCompilableDocumentIds,
  type IntakeAttemptRecord,
} from "@/lib/intake-approval";
import { displayFilenameField } from "@/lib/display-filename-rollout";
import type { TriageProcessingQuote } from "@/lib/intake-triage-client";
import { INTAKE_APPROVAL_ROLLOUT_ENABLED } from "@/lib/intake-approval-rollout";
import { collectDroppedWorkspaceFiles, prepareWorkspaceSelection, type WorkspaceSelection, type WorkspaceUploadFile } from "@/lib/workspace-intake";
import { sourceFamilyChips, uploadAcceptAttribute, uploadDeclaredType } from "@/lib/qualified-input";
import { runBounded } from "@/lib/concurrent";
import { buildPipeline, type DocumentListPartial, type LocalUpload } from "@/lib/pipeline";
import { clearSourceVersionUnavailable, filterPollableSourceVersions, isCurrentSourceObservation, markSourceVersionUnavailable, matchesSanitizedSourceDigest, pruneUnavailableSourceVersions, qualifyProgress, qualifySourceVersionDescriptor, type OcrProgress, type VerifiedSourceObservation } from "@/lib/ocr-progress";
import PipelineBoard from "@/components/pipeline-board";
import CompileStage from "@/components/compile-stage";
import { hasActiveSourceWork } from "@/lib/compile-stage-view";
import { censusFor, tallyCensus } from "@/lib/file-states";
import { displayName, recallDocumentNames, rememberDocumentName, type DocumentNames } from "@/lib/document-names";
import { trackFunnel, trackFunnelOnce } from "@/lib/funnel-events";
import ConnectionsPanel from "@/components/connections-panel";
import { WorkspaceSourceChoices, type WorkspaceAccessSource } from "@/components/workspace/source-choices";
import { activeWorldOpenOutcome, ActiveWorldPicker, askWorldPanel, ConfirmDialog, discoverActiveWorlds, discoveryFailureCopy, discoveryOutcome, requestConfirm, type ActiveWorldDiscovery, type AskWorldState, type ConfirmRequest } from "@/components/workspace/in-page-choices";
import type { ActiveWorldSummary } from "@/lib/world-store";
import DeveloperPanel from "@/components/developer-panel";
import WorkspaceUltimateShell, { SURFACE_TITLES, type AccessDetail, type SourcePendingReason, type TrialLimits, type WorkspaceSurface } from "@/components/workspace-ultimate-shell";
import WorkspaceGettingStarted from "@/components/workspace-getting-started";
import WorkspaceUseWithAi from "@/components/workspace-use-with-ai";
import { useTrialAiAccess } from "@/components/workspace/connect-ai-panel";
import ProcessingConsentPanel from "@/components/processing-consent-panel";
import BillingRefund from "@/components/billing-refund";
import IntakeTriageReview from "@/components/intake-triage-review";
import workspaceStateStyles from "./workspace-states.module.css";
import {
  deriveAttentionItems,
  deriveOnboardingSteps,
  deriveWorkspaceState,
  aiLastRequestSentence,
  isAiConnectionVerified,
  judgeTrialSelection,
  noSupportedFilesSentence,
  lastAiRequest,
  trialAllowanceLine,
  type AiLastRequest,
  type WorkspaceIntent,
  type WorkspaceStateInput,
} from "@/lib/workspace-onboarding";
// WSR PR1: the four-section IA contract, its legacy-tab / surface compatibility resolution and redirect.
import { normalizeWorkspaceLocation, resolveWorkspaceLocation, SURFACE_TO_TAB, type WorkspaceTab } from "@/lib/workspace-ia";
import { deriveFirstScreen } from "@/lib/workspace-first-screen";
import { deriveJourney } from "@/lib/workspace-journey";
import { useStoredPurpose } from "@/components/workspace-purpose-picker";
import WorldStudioUltimate from "@/components/world-studio-ultimate";
import WorldVersionDiffPanel from "@/components/world-version-diff";
import { reviewActivationRows } from "@/lib/v36/world-gaps";
import ChangeInbox from "@/components/change-inbox";
import ChangeProposalsPanel from "@/components/change-proposals-panel";
import LibraryPanel from "@/components/library-panel";
import { isDeletableUploadId, roleMayDelete } from "@/components/source-delete-control";
import OperationsUltimate from "@/components/operations-ultimate";
import type { WorldReadModel } from "@/lib/world-read-model";
import { APPROVAL_FILE_COUNT_REFUSAL, PAGE_CEILING_ADJECTIVE, compileLimitsNotice, judgeCompileSet, TRIAL_COMPILE_SENTENCE } from "@/lib/compile-limits";
import { buildIntakeInventory, inventoryHoldSentence as holdSentenceFor, resolveUploadMime, uploadHoldReason, type SkippedFile } from "@/lib/intake/inventory";
import { countsInOrder, unmeasured } from "@/lib/intake/measured-counts";
import { CORPUS_MAX_DOCUMENTS, describeCorpusStart, judgeCorpusSet, type CorpusProgress } from "@/lib/corpus-batching";
import { CompileJobPanel, type CompileJobView } from "@/components/compile-job-panel";
import { compileJobRestingNotice, earlierReviewPackages, isCompileJobResting, isCompileJobTerminal, observeCompileJob, olderReviewOpened, pickResumableCompileJob, readCompileRetryOffer, requestCompileRetry, type EarlierReviewPackage } from "@/lib/compile-job-client";
import { measureSelection, refusablePageCount, type PageCountResult } from "@/lib/page-count";
import {
  buildPreflightSummary,
  describePreflightFile,
  describePreflightSummary,
  words,
} from "@/lib/preflight-report";
import { type ArchiveExpander, createArchiveExpander } from "@/lib/archive-client";
import { ARCHIVE_LIMITS } from "@/lib/archive-expand";
import type { BlockerResolution, CompileBlocker } from "@/lib/compile-job-store";
import ReviewQueue from "@/components/review-queue";
import WorldFreshness from "@/components/world-freshness";
import FounderTestResetPanel from "@/components/founder-test-reset-panel";
import SourceSupersededBanner, { askSupersession, readSupersession, type WorldSupersession } from "@/components/workspace/source-superseded-banner";
import { Screen } from "@/components/v34/ui/screen";
import WorldPicture from "@/components/workspace/world-picture";
import { homeWorldKey, pickHomeWorld, pictureScreenStatus, readHomeWorldModel, type HomeWorldRead } from "@/lib/workspace-world-picture";
import { sourceAnchorLabel } from "../../../shared/sourceAnchor";
import type { NativeTextAnchor } from "@/lib/native-text-compile-input";
import { activationScreenStatus, AI_SETUP_SCREEN_STATUS, askScreenStatus, attentionScreenStatus, evidenceScreenStatus, homeWorldFact, readyScreenStatus, reviewScreenStatus, worldScreenStatus, type WorkspaceWorlds } from "./screen-status";
import {
  buildReviewQueue,
  currentReviewLedger,
  readReviewLedger,
  reviewLedgerScope,
  reviewQueueDecisionInput,
  reviewReasonsShown,
  worldEvidenceRead,
  worldReadFailureCode,
  type ReviewQueueInput,
  type ScopedReviewLedger,
  type WorldReadState,
} from "@/lib/review-queue";

/** What this panel prints when it has no value. Not "0", and not a spinner that never resolves. */
const UNKNOWN = "not read yet";

/* Transfers in flight at once. A browser allows about six connections per host, and the capability
   calls and the document poll need slots of their own; past this the extra PUTs queue where nobody
   can see them, which looks exactly like the serial upload this replaced. */
const UPLOAD_CEILING = 3;

const FOUNDATION_PROOF_PDF_URL = "/api/proof-pdf";
const FOUNDATION_PROOF_PDF_SHA256 = "3df79d34abbca99308e79cb94461c1893582604d68329a41fd4bec1885e6adb4";
const FOUNDATION_COLLECTION_PROOF = [
  { url: "/proof-collection/dart-jtc-page-1.pdf", filename: "dart-jtc-page-1.pdf", sha256: "bbc9bcd5c5c3efce74755e451e04f62ca1ca97402a10908d309ba5645d63751a" },
  { url: "/proof-collection/dart-jtc-page-2.pdf", filename: "dart-jtc-page-2.pdf", sha256: "cbcd0747921a49fc88420521e6d655ddfa0ee7febdc8895f204e61625c933ee6" },
  { url: "/proof-collection/dart-jtc-page-3.pdf", filename: "dart-jtc-page-3.pdf", sha256: "2224c8c1ca8a0057992e1dba2605a7e5184edb22af820ab976ff6d900374ee53" },
] as const;

type CollectionResult = {
  collectionId: string;
  artifactKey: string;
  manifestDigest: string;
  lifecycle: "candidate" | "review_required";
  candidatePromotion: false;
  reviewReasons?: string[];
  sourceDocuments: Array<{ documentId: string }>;
  coreExecution?: {
    status: "completed" | "review_required";
    runtime: string;
    worldStateId?: string;
    receipt: { requestId: string; outputSha256: string; candidatePromotion: false };
  };
  directoryPlan: Array<{ path: string; kind: string; sourceIds: string[] }>;
  validation: {
    status: "passed" | "review_required";
    counts: { documents: number; topics: number | null; topicConcept?: "not_in_engine"; entities: number; claims: number; evidence: number; relations: number; packageFiles: number };
  };
};

type ActiveWorld = {
  collectionId: string;
  manifestDigest: string;
  revision: number;
  updatedAt: string;
  candidateObjectKey: string;
  worldStateId: string;
  coreOutputSha256: string;
};

type WorldVersion = {
  manifest_digest: string;
  world_state_id: string;
  lifecycle_status: "active" | "superseded";
  first_promoted_at: string;
  last_activated_at: string;
  activation_count: number;
};

type GroundedAnswer = {
  status: "grounded" | "abstained";
  answer: string;
  reason: string | null;
  /* Both builders' citations: the compiled one sends no sourceId or relevance, and may send a null page or box. */
  citations: Array<{
    evidenceId: string;
    sourceId?: string;
    sourceVersionId: string;
    pageNumber1: number | null;
    bbox1000: [number, number, number, number] | null;
    sourceAnchor?: NativeTextAnchor;
    authority: string;
    authorityTier?: string;
    relevance?: number;
    claimIds?: string[];
    entityIds?: string[];
    relevanceBreakdown?: {
      lexical: number;
      graph: number;
      temporal: number;
      authority: number;
    };
    excerpt: string;
  }>;
  receipt: { collectionId: string; manifestDigest: string; retrieval: string; outputSha256: string };
};

/* The source choices under the drop zone, and the server fact that decides them: components/workspace/source-choices.tsx. */

/** One shape for the billing card and the post-checkout wait (journey A4) that refreshes it. */
type BillingAccount = BillingStatusAccount;
/*
  Mirrors BillingNotice in lib/billing-gate-enforcement.ts, which is server-only. The server sends
  codes; the sentences are this page's. `null` from the server means the notice store could not be
  read -- never "there are no notices".
*/
type BillingNotice = {
  id: string;
  kind: "subscription_paused_processing_gate";
  reason: "processing_authorization_refused" | "processing_authorization_lapsed";
  refundReviewRequired: boolean;
  createdAt: string;
  acknowledgedAt: string | null;
};

function readBillingNotices(value: unknown): BillingNotice[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is BillingNotice =>
    typeof item === "object" && item !== null && typeof item.id === "string"
    && item.kind === "subscription_paused_processing_gate"
    && (item.reason === "processing_authorization_refused" || item.reason === "processing_authorization_lapsed")
    && typeof item.createdAt === "string");
}

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Human labels for the activation-policy keys, so no camelCase reaches the screen.
 *
 * Typed against `ActivationCapability` rather than left to the `?? key` fallback below: the
 * fallback is what let a new policy key ship to the screen as the literal `customerData`. A key
 * added to `lib/activation-policy.ts` without a label now fails `tsc`, which is the check that
 * catches it before a page renders it.
 */
const GATE_LABELS: Record<ActivationCapability, string> = {
  customerIntake: "Document intake",
  cdr: "Content disarm",
  ocrGpu: "OCR on scans",
  // D31: the key is frozen, the label is not. One verb site-wide, and it is "activate".
  candidatePromotion: "World activation",
  customerData: "Customer-data compilation",
};

/*
  WSR PR1: the six legacy `?tab=` values, the eleven `/workspace/<surface>` paths and the new four-section
  URLs (`/workspace/world?view=review` ...) all resolve through lib/workspace-ia.ts. The tables and the reader
  that used to sit above this component moved there unchanged apart from the spec's `?tab=knowledge -> Sources`
  compatibility mapping; the definitions below keep their names for the rest of the page.
*/

export default function WorkspacePage() {
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  /** Distinguishes two uploads of the same file in one session (the per-file path below). */
  const uploadSeq = useRef(0);
  // "Upload new version": the picker, and which source the picked file replaces.
  const replaceRef = useRef<HTMLInputElement | null>(null);
  const replaceTargetRef = useRef<string | null>(null);
  /*
    Journey A9 (D-08). One notice slot, two live regions: a plain string is progress and is read
    in `role="status"`; `{ alert }` is a refusal and is read in `role="alert"`. The setter stays
    React's own, so every existing call keeps meaning progress and no hook gains a dependency.
  */
  const [notice, setNotice] = useState<string | { alert: string } | null>(null);
  const notifyCheckout = useCallback((text: string, tone: NoticeTone) => setNotice(tone === "alert" ? { alert: text } : text), []);
  /** Reported by the shell from /api/access/bootstrap; gates the Connections and Developer bodies, not only their nav entries. */
  const [accessSource, setAccessSource] = useState<WorkspaceAccessSource>(null);
  const [customerDataAccess, setCustomerDataAccess] = useState<"checking" | "open" | "closed" | "unavailable">("checking");
  /** Why a closed workspace is closed, as the shell read it from the v2 bootstrap; "legacy" on v1. */
  const [sourcePending, setSourcePending] = useState<SourcePendingReason | "legacy">("legacy");
  const [accessRecheck, setAccessRecheck] = useState<"idle" | "checking" | "done">("idle");
  const [accessEpoch, setAccessEpoch] = useState(0);
  /* WO-FIRST5-P1 (#6): a free evaluation's allowance, as bootstrap sent it; null for any other access. */
  const [trialLimits, setTrialLimits] = useState<TrialLimits | null>(null);
  /* WO-FIRST5-P1 (#9): the sentence for the code a refused bootstrap answered with; null for a network failure or an expired session. */
  const [accessFailure, setAccessFailure] = useState<string | null>(null);
  /* Why bootstrap started no free evaluation, as a sentence; null for every other access. */
  const [trialRefusal, setTrialRefusal] = useState<string | null>(null);
  const intakeOpen = customerDataAccess === "open";
  const intakeClosedCopy = customerDataAccess === "closed"
    ? trialRefusal ?? "Source processing is not active for this workspace yet. Your files stay on your device."
    : customerDataAccess === "checking"
      ? "Checking source access before choosing files."
      : accessFailure ?? "Source access could not be verified. Refresh before choosing files.";
  /*
    Journey A4 (D-04): the bounded wait after checkout.completed puts the account it last read on
    the billing card, and an arrival makes the shell read bootstrap again -- no reload, no hunting
    for "Refresh billing". Only state setters are used, so the mount-time `buy` stays correct.
  */
  const settleEntitlement = useCallback((wait: EntitlementWaitResult) => {
    if (wait.account) setBillingAccount(wait.account);
    if (wait.outcome === "active") setAccessEpoch((epoch) => epoch + 1);
  }, []);
  const { start: buy } = useCheckout(notifyCheckout, settleEntitlement);
  /*
    P2-29 (register D-14): an offer carried in from /login waits here until the workspace has read
    its access and the deployment its sale state (undefined = not read yet), then goes where
    `decideCheckoutResume` says. A hold keeps it in this tab, so a reload or the moment access opens
    -- terms accepted, release recorded -- resumes it once. Where nothing is sold online the request
    goes out as on main without waiting for access.
  */
  const [resumeOffer, setResumeOffer] = useState<BillingOfferCode | null>(null);
  const [resumeAccess, setResumeAccess] = useState<ResumeAccess | null>(null);
  const [purchaseOpen, setPurchaseOpen] = useState<boolean | null | undefined>(undefined);
  useEffect(() => {
    if (!resumeOffer || purchaseOpen === undefined) return;
    if (purchaseOpen === true && customerDataAccess === "checking") return;
    /*
      Catalog v2 (WO-CAT-2 L4, N2). This page runs in the browser and holds no price environment, so it never
      decides whether a plan is on sale: it passes no availability (null), which claims none. A current (v2)
      offer is held through terms and release under its public label (its usual way here is the terms-first
      link, which the checkout route sends only after its offer policy passed), and when the hold ends the
      checkout route answers: a plan that is not sold online is its 403 BILLING_OFFER_CONTACT_REQUIRED,
      rendered as the request-access sentence, with nothing opened or charged. A retired offer is catalog
      data, not environment: it is never held or named, and goes straight to the route, whose refusal is the
      sentence (as before catalog v2). An unknown code never reaches here (`readOfferParam` returns null).
    */
    const decision = BILLING_OFFERS[resumeOffer].status === "v2" ? decideCheckoutResume(null, purchaseOpen, resumeAccess) : "open";
    if (decision === "hold_terms" || decision === "hold_release") {
      rememberCheckoutIntent(resumeOffer);
      setNotice(heldOfferSentence(resumeOffer));
      return;
    }
    takeCheckoutIntent(); // the copy a hold kept, if any
    setResumeOffer(null);
    if (decision === "drop_owner") {
      setNotice(OWNER_ACCESS_ACTIVE_SENTENCE);
      return;
    }
    trackFunnel("checkout_opened", { offer: resumeOffer });
    void buy(resumeOffer);
  }, [resumeOffer, purchaseOpen, customerDataAccess, resumeAccess, buy]);
  // Read from the URL on mount so a linked or reloaded workspace opens on the same view.
  const [tab, setTab] = useState<WorkspaceTab>("overview");
  const [surface, setSurface] = useState<WorkspaceSurface>("home");
  useEffect(() => {
    const applyLocation = () => {
      const location = resolveWorkspaceLocation(window.location.pathname, window.location.search);
      setTab(location.tab);
      setSurface(location.surface);
      // Compatibility redirect (client-side replaceState only, never a server redirect): a legacy `?tab=`
      // or legacy surface path is rewritten to its canonical section URL once. normalizeWorkspaceLocation
      // is idempotent, so calling it again on the rewritten URL reports changed=false (no loop), and every
      // other query parameter and the hash ride along untouched.
      const canonical = normalizeWorkspaceLocation({
        pathname: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
      });
      if (canonical.changed) window.history.replaceState(null, "", canonical.href);
    };
    applyLocation();
    window.addEventListener("popstate", applyLocation);
    return () => window.removeEventListener("popstate", applyLocation);
  }, []);
  /*
    WO-FIRST5-P1 (#12): the first-call confirmation. Use with AI reads the remote MCP keys' last use from
    the Developers listing this account can already read (owner, paid, or a free evaluation where trial
    AI access is on) and says when the AI last asked. The read is lazy: it runs only when the customer
    asks for it on the Connect your AI screen, never on a workspace load or another surface. A failed
    or unreadable listing says it could not confirm, never that nothing was asked.
  */
  const trialAiAccess = useTrialAiAccess();
  const aiRequestReadable = accessSource === "owner" || accessSource === "paid" || (accessSource === "trial" && trialAiAccess);
  const [aiLastRequest, setAiLastRequest] = useState<AiLastRequest | "unconfirmed" | "checking" | null>(null);
  useEffect(() => { setAiLastRequest(null); }, [surface, accessSource, trialAiAccess]);
  /*
    W02. The checklist's "Connect to AI" is a receipt, not a click: it completes only from a Developers
    listing read that carries a `lastUsedAt`. It is kept apart from `aiLastRequest` so leaving the Connect
    screen (which clears that read) does not un-complete a connection that was already confirmed.
  */
  const [aiReceipt, setAiReceipt] = useState<AiLastRequest | null>(null);
  useEffect(() => { setAiReceipt(null); }, [accessSource, trialAiAccess]);
  const checkAiLastRequest = async () => {
    setAiLastRequest("checking");
    const read = await (async () => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) return null;
      const response = await fetch("/api/developer/keys", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
      return response.ok ? lastAiRequest(await response.json().catch(() => null)) : null;
    })().catch(() => null);
    setAiLastRequest(read ?? "unconfirmed");
    if (read?.lastUsedAt) setAiReceipt(read);
  };
  const [busy, setBusy] = useState(false);
  const corpusFollowRef = useRef<AbortController | null>(null);
  const [compileJob, setCompileJob] = useState<CompileJobView | null>(null);
  /* /workspace/sources?source=<id>: the link an agent's source tools give. Read after mount, so the server and first client render agree. */
  const [focusSourceId, setFocusSourceId] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("source");
    if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) setFocusSourceId(id.toLowerCase());
  }, []);
  const [purpose, setPurpose] = useStoredPurpose();
  /*
    A corpus is several compiles, followed as one run.

    Held beside `compileJob` rather than replacing it: the panel still shows one part at a
    time, because a part is where a decision has to be taken, and the corpus row above it says
    which part of how many and what the others are doing.
  */
  const [corpus, setCorpus] = useState<
    (CorpusProgress & { parts: Array<{ jobId: string; batchIndex: number | null; state: CompileJobView["state"] }> }) | null
  >(null);
  /*
    The selection to send again when a corpus was only partly enqueued.

    Held rather than recomputed because the resume has to be the *identical* document set: the
    corpus id and every part's idempotency key are derived from it, so the same list lands in
    the same corpus and fills only the empty slots, while a re-picked list would open a second
    run beside the first.
  */
  const [resumeCorpus, setResumeCorpus] = useState<string[] | null>(null);
  /*
    One observer at a time, and it must be stoppable.

    Aborting this stops *watching* -- it never stops the compile, which is the whole point of
    moving the state machine to the server. Without the ref, following a second job would
    leave the first reader running and the two would fight over the same panel.
  */
  const followRef = useRef<AbortController | null>(null);
  const [stagedSelection, setStagedSelection] = useState<WorkspaceSelection | null>(null);
  const [stagedSelectionRevision, setStagedSelectionRevision] = useState("");
  /*
    Real page counts for the staged selection, measured before anything is uploaded.

    Kept against the File itself, never against a position: removing or skipping a row shifts every
    row after it, and a count left at its old index would describe another file. `stagedPageCounts`
    (below) is the list derived from the files as they stand, and is null while any file has no
    count -- and the quote falls back to the byte bound in the meantime, which is what it always was.
    Nothing here can make the preflight worse; it can only make it exact.
  */
  const [measuredByFile, setMeasuredByFile] = useState<ReadonlyMap<File, PageCountResult>>(() => new Map());
  const stagedPageCounts: PageCountResult[] | null = stagedSelection
    ? countsInOrder(stagedSelection.files.map((entry) => entry.file), measuredByFile)
    : null;
  // After Remove / Skip the focused button is gone; focus goes to the next row, or the list heading.
  const inventoryListRef = useRef<HTMLUListElement>(null);
  const inventoryHeadingRef = useRef<HTMLHeadingElement>(null);
  const focusAfterTakeRef = useRef<{ index: number | null } | null>(null);
  const [inventoryAnnouncement, setInventoryAnnouncement] = useState("");
  // INTAKE-1: files the person chose to skip from the inventory. They are not uploaded and stay listed, never dropped silently.
  const [skippedFiles, setSkippedFiles] = useState<SkippedFile[]>([]);
  /*
    Archive expansion, moved off the main thread.

    `unzipSync` cannot be interrupted, so wherever it runs nothing else runs. On this thread
    that is the UI: no repaint, no progress, and a Cancel button that cannot be pressed because
    the event loop is inside the decompressor. The worker is created on first use and torn down
    on unmount, because it holds the archive and its expansion at once.
  */
  const expanderRef = useRef<ArchiveExpander | null>(null);
  const stagingAbortRef = useRef<AbortController | null>(null);
  const [staging, setStaging] = useState<{ archive: string; done: number; total: number } | null>(null);
  /*
    Built on mount rather than on first use, because the dropzone has to state the archive
    ceiling before anyone chooses a file -- and the ceiling is whichever path will actually run.
  */
  const [archiveCeilingMb, setArchiveCeilingMb] = useState(ARCHIVE_LIMITS.maxSyncArchiveMb);
  useEffect(() => {
    expanderRef.current ??= createArchiveExpander();
    setArchiveCeilingMb(expanderRef.current.ceilingBytes / (1024 * 1024));
    return () => { expanderRef.current?.close(); expanderRef.current = null; };
  }, []);
  const compileLimits = compileLimitsNotice(archiveCeilingMb);
  /*
    FUNNEL-SIGNED-IN #1: a refusal a plan can lift used to land in the Activity line far above the
    control that was pressed, off-screen on a phone, so the click looked like it did nothing. The
    line carries a link to the plans, and is brought into view when it arrives (no smooth scroll).
  */
  const noticeText = notice === null ? null : typeof notice === "string" ? notice : notice.alert;
  const noticeUpgrade = noticeText !== null && offersUpgrade(noticeText);
  useEffect(() => {
    if (noticeUpgrade) document.getElementById("workspace-upgrade-notice")?.scrollIntoView({ block: "center" });
  }, [noticeText, noticeUpgrade]);
  const [dropActive, setDropActive] = useState(false);
  // A file dropped outside the intake section would open in the tab and leave the workspace. The section handles its
  // own drop (and prevents the default first); any other drop is cancelled and the section is brought into view.
  useEffect(() => {
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const onDragOver = (event: DragEvent) => { if (hasFiles(event)) event.preventDefault(); };
    const onDrop = (event: DragEvent) => {
      if (event.defaultPrevented || !hasFiles(event)) return;
      event.preventDefault();
      document.querySelector(".workspace-intake")?.scrollIntoView({ block: "start" });
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
    };
  }, []);
  const [documents, setDocuments] = useState<DocumentListItem[] | null>(null);
  /** Listed sources a connector brought in: their new versions come from its sync, not a hand upload. */
  const [connectorDocumentIds, setConnectorDocumentIds] = useState<readonly string[]>([]);
  const [documentInventoryState, setDocumentInventoryState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [documentInventoryPartial, setDocumentInventoryPartial] = useState<DocumentListPartial | null>(null);
  /* The code the last inventory read was refused with. A workspace without file access is refused, not broken (hotfix 2026-11-10). */
  const [documentInventoryRefusal, setDocumentInventoryRefusal] = useState<string | null>(null);
  const [workspaceStartupReady, setWorkspaceStartupReady] = useState(false);
  /*
    D-06. Home derives its verdict and its one action from the result of the latest compile, and that
    result arrives after the document list: the compile-job list, then the candidate, then its World.
    Home used to answer from whatever had arrived, so the same data gave two verdicts depending on load
    order. These three say whether the answer is still on its way, so Home waits instead of flipping.
  */
  const [candidateReads, setCandidateReads] = useState(0);
  const [jobsFollowed, setJobsFollowed] = useState<string[]>([]);
  const [jobsRead, setJobsRead] = useState(false);
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<string[]>([]);
  useEffect(() => {
    if (!intakeOpen) setSelectedDocumentIds([]);
  }, [intakeOpen]);
  /**
   * D9 -- the tab keeps counting after you look away.
   *
   * Only a real, already-fetched count goes here -- never a placeholder, never an animation
   * pretending a number is still climbing. That is the same "no manufactured statistic" rule
   * the landing page's fine print states outright; a tab title is not exempt from it just
   * because nobody screenshots it. Restored on unmount so a signed-out tab does not keep a
   * previous session's count.
   */
  useEffect(() => {
    if (!documents) return;
    const previous = document.title;
    /* D-09: the tab and the history name the surface, not the same count on every page. */
    document.title = workspaceDocumentTitle(SURFACE_TITLES[surface], documents.length);
    return () => { document.title = previous; };
  }, [documents, surface]);
  const [proofMode, setProofMode] = useState(false);
  const [collectionResult, setCollectionResult] = useState<CollectionResult | null>(null);
  const [libraryAvailable, setLibraryAvailable] = useState(false);
  const candidateLoadSequence = useRef(0);
  const [worldReadModel, setWorldReadModel] = useState<WorldReadModel | null>(null);
  /*
    WO-WS-6 (F2): `worldReadModel === null` used to mean four things at once -- no collection, still
    loading, refused, and a model for some other revision -- and every counter read it as "no evidence".
    This says which, so the review queue and the evidence reader can say "not loaded" instead of "0".
  */
  const [worldReadState, setWorldReadState] = useState<WorldReadState>({ status: "idle" });
  const [worldReadEpoch, setWorldReadEpoch] = useState(0);
  const evidenceRead = worldEvidenceRead(worldReadState);
  /* supersededBy / freshnessWarning of the World read above, kept with the World it was read for. */
  const [worldSupersession, setWorldSupersession] = useState<WorldSupersession | null>(null);
  /*
    FUNNEL-SIGNED-IN #4: "Review and activate" on a finished compile lands here with #activate. The
    form renders once the candidate has loaded, and the evidence view above it grows once the read
    model has, both after the browser's own hash scroll. So the scroll waits for both, and is made
    once per visit so a later reload never moves the page under the reader.
  */
  const activateScrolled = useRef(false);
  const activateTarget = surface === "review" && Boolean(collectionResult) && Boolean(worldReadModel);
  useEffect(() => {
    if (!activateTarget || activateScrolled.current || window.location.hash !== "#activate") return;
    const field = document.getElementById("review-reason");
    if (!field) return;
    activateScrolled.current = true;
    field.scrollIntoView({ block: "center" });
    field.focus({ preventScroll: true });
  }, [activateTarget]);
  useEffect(() => {
    const collectionId = collectionResult?.collectionId;
    const manifest = collectionResult?.manifestDigest;
    setWorldReadModel(null);
    setWorldSupersession(null);
    if (!collectionId || !manifest) {
      setWorldReadState({ status: "idle" });
      return;
    }
    setWorldReadState({ status: "loading" });
    const controller = new AbortController();
    type Answer = { kind: "model"; model: WorldReadModel | undefined; notice: ReturnType<typeof readSupersession> } | { kind: "refused"; code: string | null; httpStatus: number | null };
    void (async (): Promise<Answer> => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) return { kind: "refused", code: "AUTH_REQUIRED", httpStatus: null };
      const response = await fetch(`/api/v1/world/${encodeURIComponent(collectionId)}?manifest=${encodeURIComponent(manifest)}`, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) return { kind: "refused", code: worldReadFailureCode(await response.json().catch(() => null)), httpStatus: response.status };
      const body = await response.json() as { model?: WorldReadModel };
      return { kind: "model", model: body.model, notice: readSupersession(body) };
    })()
      .then((answer) => {
        if (controller.signal.aborted) return;
        if (answer.kind === "refused") {
          setWorldReadState({ status: "unavailable", code: answer.code, httpStatus: answer.httpStatus });
          return;
        }
        // A model for another collection or revision is not this compile's evidence: unavailable, never an empty World.
        const model = answer.model?.world.id === collectionId && answer.model.world.manifestDigest === manifest ? answer.model : null;
        setWorldReadModel(model);
        setWorldSupersession(model && answer.notice ? { collectionId, manifestDigest: manifest, notice: answer.notice } : null);
        setWorldReadState(model ? { status: "ready" } : { status: "unavailable", code: "WORLD_READ_MODEL_MISMATCH", httpStatus: null });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
          setWorldReadModel(null);
          setWorldReadState({ status: "unavailable", code: null, httpStatus: null });
        }
      });
    return () => controller.abort();
  }, [collectionResult?.collectionId, collectionResult?.manifestDigest, worldReadEpoch]);
  /*
    The two server facts the review queue needs and the candidate artifact does not carry.

    The compile-job row knows the document set it was asked to read, which of those were
    blocked and when the run settled; the decision ledger knows when somebody first decided on
    a piece of evidence. Neither is in the artifact, and without them a per-document breakdown
    could only ever list what compiled -- which is the half that went right.

    Both reads are best-effort and both fail to `null`, never to an empty list: "no compile-job
    row" and "no documents were excluded" are different answers, and the queue prints the
    difference rather than smoothing it over.
  */
  const [compileRecord, setCompileRecord] = useState<
    { documentIds: string[]; blocked: CompileBlocker[]; settledAt: string | null } | null
  >(null);
  /*
    The decision ledger is held with the collection revision it was read for, and read back
    through `currentReviewLedger`: a result for another scope -- including the old one during
    the render before this effect resets it -- reads as loading, never as the new compile's
    decisions. Only a validated `ready` read can say a document has no decision.
  */
  const [reviewLedgerRead, setReviewLedgerRead] = useState<ScopedReviewLedger | null>(null);
  const reviewLedger = currentReviewLedger(
    reviewLedgerRead,
    reviewLedgerScope(collectionResult?.collectionId, collectionResult?.manifestDigest),
  );
  const [reviewLedgerEpoch, setReviewLedgerEpoch] = useState(0);
  useEffect(() => {
    const collectionId = collectionResult?.collectionId;
    const manifest = collectionResult?.manifestDigest;
    setCompileRecord(null);
    const scope = reviewLedgerScope(collectionId, manifest);
    if (!collectionId || !manifest || scope === null) {
      setReviewLedgerRead(null);
      return;
    }
    // A refresh of the same scope starts over as loading too: the previous read is not this one.
    setReviewLedgerRead({ scope, state: { status: "loading" } });
    const controller = new AbortController();
    /*
      One session lookup shared by both reads. It may reject; each consumer catches it -- the
      job row becomes null and the ledger becomes an error -- so nothing escapes unhandled.
    */
    let tokenRead: Promise<string | null> | null = null;
    const accessToken = () => {
      if (tokenRead === null) {
        tokenRead = Promise.resolve().then(async () => {
          const client = getSupabaseBrowserClient();
          if (!client) return null;
          const { data } = await client.auth.getSession();
          return data.session?.access_token ?? null;
        });
      }
      return tokenRead;
    };
    const jobsRead = (async () => {
      const token = await accessToken();
      if (!token) return null;
      const response = await fetch("/api/compile-jobs", { cache: "no-store", headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
      return response.ok
        ? await response.json() as { jobs?: Array<{ collectionId: string | null; documentIds?: string[]; blocked?: CompileBlocker[]; settledAt?: string | null }> }
        : null;
    })().catch(() => null);
    /*
      `truncated` comes from the route, not from counting rows here: the window size is the
      route's, and a queue that assumed one would go wrong the day it changes. A truncated
      read is passed through as such so the queue says the first-review times may not be
      first, instead of showing them as measured. `readReviewLedger` never rejects, and
      resolves null once this read is aborted.
    */
    const ledgerRead = readReviewLedger({
      collectionId,
      manifestDigest: manifest,
      accessToken,
      fetch: (url, init) => fetch(url, init),
      signal: controller.signal,
    });
    void Promise.all([jobsRead, ledgerRead]).then(([jobs, ledger]) => {
      if (controller.signal.aborted) return;
      const row = jobs?.jobs?.find((job) => job.collectionId === collectionId);
      setCompileRecord(row && Array.isArray(row.documentIds)
        ? { documentIds: row.documentIds, blocked: Array.isArray(row.blocked) ? row.blocked : [], settledAt: row.settledAt ?? null }
        : null);
      if (ledger !== null) setReviewLedgerRead({ scope, state: ledger });
    });
    return () => controller.abort();
  }, [collectionResult?.collectionId, collectionResult?.manifestDigest, reviewLedgerEpoch]);
  const [downloading, setDownloading] = useState(false);
  const [billingAccount, setBillingAccount] = useState<BillingAccount | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);
  /** undefined until billing is read; null when the notice store was unavailable. */
  const [billingNotices, setBillingNotices] = useState<BillingNotice[] | null | undefined>(undefined);
  const [resumeConfirm, setResumeConfirm] = useState(false);
  /**
   * What this browser knows about files it is sending. The server list cannot see a document
   * until CDR has written an immutable PDF for it, so without this the first stretch of every
   * upload is a blank screen.
   */
  const [uploads, setUploads] = useState<LocalUpload[]>([]);
  /**
   * The files of the last batch that ended without a source, held so they can be sent again.
   *
   * The board reports a file that did not arrive and the browser still holds it; the only control
   * that re-sent one was the file picker, which asks a person to find the same file on disk again.
   * `lib/upload-retry.ts` decides which files those are; this is the state that offers them back.
   */
  const [retryable, setRetryable] = useState<RetrySet | null>(null);
  /**
   * What this browser calls each document.
   *
   * The server does not return filenames and is not going to: a filename is customer content,
   * and the intake boundary keeps what it stores to the minimum. So the name lives here, in the
   * browser that did the upload, and the workspace reads it back on load -- which is the part
   * that was missing. Without it every document became a UUID the moment the tab was reloaded.
   */
  const [names, setNames] = useState<DocumentNames>({});
  useEffect(() => { setNames(recallDocumentNames()); }, []);
  /**
   * The live read, per document, keyed by document id.
   *
   * Fetched with a short-lived capability this server signs and then steps out of: the object
   * comes from the bucket to the browser directly, the same way the file went the other way.
   * Routing it through /api would put document geometry -- and eventually the document -- on a
   * path this product tells people it never travels.
   */
  const [reading, setReading] = useState<Record<string, OcrProgress>>({});
  const [sourceObservation, setSourceObservation] = useState<VerifiedSourceObservation | null>(null);
  const progressAuthorityRef = useRef<{ token: string | null; epoch: number }>({ token: null, epoch: 0 });
  const progressGenerationRef = useRef(0);
  const progressSequenceRef = useRef(new Map<string, number>());
  const sourceBytesCacheRef = useRef(new Map<string, { epoch: number; bytes: Uint8Array }>());
  const unavailableSourceVersionsRef = useRef(new Map<string, string>());
  const focusedSourceIdentityRef = useRef<string | null>(null);
  const focusedSourceIdentityLiveRef = useRef<string | null>(null);

  /* The board is derived, never stored. Storing it would let it disagree with the objects. */
  const pipelineRows = buildPipeline(
    uploads,
    documents,
    collectionResult?.sourceDocuments.map((item) => item.documentId) ?? [],
  );
  const focusedObservationRow = pipelineRows.find((row) => row.transfer)
    ?? pipelineRows.find((row) => row.stages.some((stage) => stage.state === "active"))
    ?? pipelineRows[pipelineRows.length - 1]
    ?? null;
  const focusedObservationSourceId = focusedObservationRow?.id ?? null;
  const focusedObservationVersionKey = documents?.find((item) => item.documentId === focusedObservationSourceId)?.versionKey ?? null;
  const focusedObservationIdentity = focusedObservationSourceId && focusedObservationVersionKey
    ? `${focusedObservationSourceId}:${focusedObservationVersionKey}`
    : null;
  focusedSourceIdentityLiveRef.current = focusedObservationIdentity;
  const readingForCurrentVersions = Object.fromEntries(Object.entries(reading).filter(([documentId, progress]) =>
    documents?.some((item) => item.documentId === documentId && item.versionKey.toLowerCase() === progress.versionKey.toLowerCase()),
  ));
  const selectedObservationVersion = documents?.find((item) => item.documentId === focusedObservationSourceId)?.versionKey;
  const selectedObservationState = documents?.find((item) => item.documentId === focusedObservationSourceId)?.processingState ?? null;
  const sourceObservationForDisplay = sourceObservation
    && sourceObservation.documentId === focusedObservationSourceId
    && sourceObservation.versionKey.toLowerCase() === selectedObservationVersion?.toLowerCase()
      ? sourceObservation
      : null;

  useEffect(() => {
    if (focusedSourceIdentityRef.current === focusedObservationIdentity) return;
    focusedSourceIdentityRef.current = focusedObservationIdentity;
    sourceBytesCacheRef.current.clear();
    setSourceObservation(null);
  }, [focusedObservationIdentity]);

  useEffect(() => {
    if (documents) pruneUnavailableSourceVersions(unavailableSourceVersionsRef.current, documents);
    // Inventory identity is the dependency; the effect reads the current records, not watches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents?.map((item) => `${item.documentId}:${item.versionKey}`).join("|")]);

  useEffect(() => {
    const client = getSupabaseBrowserClient();
    if (!client) return;
    const { data: { subscription } } = client.auth.onAuthStateChange((_event, nextSession) => {
      const token = nextSession?.access_token ?? null;
      if (progressAuthorityRef.current.token === token) return;
      progressAuthorityRef.current = { token, epoch: progressAuthorityRef.current.epoch + 1 };
      sourceBytesCacheRef.current.clear();
       unavailableSourceVersionsRef.current.clear();
      setReading({});
      setSourceObservation(null);
    });
    return () => subscription.unsubscribe();
  }, []);
  /**
   * Until this resolves the workspace knows nothing, and it must not fill that gap with
   * plausible-looking values. A signed-out visitor previously saw the whole shell -- tabs, a
   * billing panel, even a Sign out control -- and every action failed one toast at a time, which
   * left them unable to tell a signed-out session from a broken product.
   */
  const [session, setSession] = useState<"checking" | "anonymous" | "signed-in">("checking");

  const signOut = async () => {
    const client = getSupabaseBrowserClient();
    if (!client) return;
    progressAuthorityRef.current = { token: null, epoch: progressAuthorityRef.current.epoch + 1 };
    sourceBytesCacheRef.current.clear();
    unavailableSourceVersionsRef.current.clear();
    setReading({});
    setSourceObservation(null);
    await client.auth.signOut();
    window.location.replace("/");
  };

  const [activeWorld, setActiveWorld] = useState<ActiveWorld | null>(null);
  const [worldVersions, setWorldVersions] = useState<WorldVersion[]>([]);
  const [worldBusy, setWorldBusy] = useState(false);
  const [reviewReason, setReviewReason] = useState("");
  const [reviewEvidenceId, setReviewEvidenceId] = useState<string | null>(null);
  const [evidenceReviewAction, setEvidenceReviewAction] = useState<"accept" | "edit" | "reject" | null>(null);
  const [evidenceReviewReason, setEvidenceReviewReason] = useState("");
  /*
    The correction itself, which "Edit" never carried.

    `patchObjectId` is the compiled node being corrected and `patchAfter` is what it should
    say. Both empty means the reviewer is filing an opinion, which is still a legitimate
    outcome; both filled means a new candidate artifact comes out the other side.
  */
  const [patchObjectId, setPatchObjectId] = useState<string | null>(null);
  const [patchAfter, setPatchAfter] = useState("");
  const [evidenceReviewBusy, setEvidenceReviewBusy] = useState(false);
  const [rollbackReason, setRollbackReason] = useState("");
  const [askQuestion, setAskQuestion] = useState("");
  const [askResult, setAskResult] = useState<GroundedAnswer | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  /* undefined: no source region opened. null: World Studio stays open with nothing selected, so
     picking a graph object or pressing Clear there does not unmount the inspector. */
  const [askEvidenceId, setAskEvidenceId] = useState<string | null | undefined>(undefined);
  /* The read model of the World that answered, or null: the loaded model, the selected collection
     and the current answer receipt must name one collection and manifest. Both source resolution
     and the Ask inspector read only this, so a cleared answer, a changed selection, a loading or
     absent model, or a candidate beside the answering active World opens nothing. */
  const askWorldModel = qualifyAskWorldModel(worldReadModel, collectionResult, askResult?.receipt);

  /* WO-WS-1: Ask with no active World asks the server which Worlds are active. "idle" is a listing
     that has not run yet (the panel says "checking"); "opening" is a World being loaded;
     "open-failed" is recorded only by an open that loaded no active World. `discoveryRun` lets a
     newer listing own the panel: an older answer that returns late is dropped. */
  const [askWorlds, setAskWorlds] = useState<AskWorldState>("idle");
  const discoveryRun = useRef(0);
  /*
    WO-WS-6 (F1): which Worlds the workspace has active, for Home. `activeWorld` above is the one
    collection the page has open (the URL's `?collection=`, or none); the database keeps an active
    World per collection and allows several, so Home used to say "No active World" for a workspace
    whose Ask listed three. The same listing Ask uses, read once the page is ready and again whenever
    the open collection's active World changes (an activation or a rollback). Nothing is opened or
    chosen here: Ask's own rule for which World it reads is untouched.
  */
  const [workspaceWorlds, setWorkspaceWorlds] = useState<WorkspaceWorlds>("checking");
  /* WO-WS-6 (F3): review packages older than a newer compile, which the start-up pick does not open. */
  const [earlierReviews, setEarlierReviews] = useState<EarlierReviewPackage[]>([]);
  /* The opened job when it is a review package older than the newest compile: its id and when it settled. */
  const [olderReview, setOlderReview] = useState<{ jobId: string; settledAt: string | null } | null>(null);
  /*
    One listing request per moment, shared by Home's effect and Ask's. A call made while another for the
    same open World (its manifest digest, "" for none) is in flight gets that call's answer; a call after
    the open World changed starts its own, so an answer that began before an activation is never reused.
  */
  const listingInflight = useRef<{ key: string; promise: Promise<ActiveWorldDiscovery> } | null>(null);
  const listActiveWorlds = (): Promise<ActiveWorldDiscovery> => {
    const key = activeWorld?.manifestDigest ?? "";
    if (listingInflight.current?.key === key) return listingInflight.current.promise;
    const entry: { key: string; promise: Promise<ActiveWorldDiscovery> } = {
      key,
      promise: (async (): Promise<ActiveWorldDiscovery> => {
        try {
          const token = await getAuthToken();
          return token ? await discoverActiveWorlds(token) : { kind: "failed", code: "AUTH_REQUIRED", status: 401 };
        } catch {
          return { kind: "failed", code: null, status: null };
        }
      })().finally(() => { if (listingInflight.current === entry) listingInflight.current = null; }),
    };
    listingInflight.current = entry;
    return entry.promise;
  };
  useEffect(() => {
    if (session !== "signed-in" || !workspaceStartupReady) return;
    let current = true;
    // The open World changed (or this is the first read): the last answer is not shown as this one's.
    setWorkspaceWorlds("checking");
    void listActiveWorlds().then((found) => { if (current) setWorkspaceWorlds(found); });
    return () => { current = false; };
    // getAuthToken only reads the session; the open World's identity is what makes the listing stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, workspaceStartupReady, activeWorld?.manifestDigest, activeWorld?.revision]);
  /*
    WO-WS-5c: Home draws the active World on a fresh visit. The picture above reads `worldReadModel`, which loads only for an
    open collection (`?collection=`), so a returning visitor with active Worlds saw none. With no collection open, Home reads
    the one World `pickHomeWorld` names from the listing above (the same listing Ask reads) with the review flow's own request,
    after the page has painted and the listing has answered; with no active World it makes no request. The read is held under
    its World's key, so a read for another World or revision is never drawn, and a failed read draws nothing.
  */
  const homeWorld = !activeWorld && !collectionResult && surface === "home" && tab === "overview" ? pickHomeWorld(workspaceWorlds) : null;
  const homeKey = homeWorldKey(homeWorld);
  const [homeWorldRead, setHomeWorldRead] = useState<{ key: string; read: HomeWorldRead }>({ key: "", read: { status: "failed", code: null, httpStatus: null } });
  useEffect(() => {
    if (!homeWorld || session !== "signed-in" || !workspaceStartupReady) return;
    const controller = new AbortController();
    void (async () => {
      let read: HomeWorldRead | null;
      try {
        const token = await getAuthToken();
        read = token ? await readHomeWorldModel(token, homeWorld, controller.signal) : { status: "failed", code: "AUTH_REQUIRED", httpStatus: null };
      } catch {
        read = { status: "failed", code: null, httpStatus: null };
      }
      if (read && !controller.signal.aborted) setHomeWorldRead({ key: homeKey, read });
    })();
    return () => controller.abort();
    // The World's key is its identity; getAuthToken only reads the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homeKey, session, workspaceStartupReady]);
  const askPanel = askWorldPanel(activeWorld, askWorlds);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const pendingConfirm = useRef<ConfirmRequest | null>(null);
  const confirmInPage = (message: string, confirmLabel: string) => requestConfirm(pendingConfirm, setConfirmRequest, message, confirmLabel);

  const getAuthToken = async () => {
    const client = getSupabaseBrowserClient();
    const { data } = client ? await client.auth.getSession() : { data: { session: null } };
    return data.session?.access_token ?? null;
  };

  /*
    Whether this candidate may be activated: the same pure function the promote route runs (lib/review-clearance.ts),
    fed what the review-clearance route says is recorded for this exact digest. The Activate button, the activation
    note and the guard in promoteCandidate all read this one verdict; there is no second copy of the rule here. A
    review_required candidate stays closed until the decisions have been read, and the server decides again on promote.
  */
  const candidateReasons = collectionResult?.reviewReasons ?? [];
  /* A hold a person can lift: review_required with nothing but contradiction-family reasons. Anything else is a defect no decision opens. */
  const clearableHold = Boolean(collectionResult?.lifecycle === "review_required" && reviewReasonsAreClearable(candidateReasons));
  const clearance = useReviewClearance(
    collectionResult ? { collectionId: collectionResult.collectionId, manifestDigest: collectionResult.manifestDigest, enabled: clearableHold } : null,
    getAuthToken,
  );
  const activationVerdict = collectionResult
    ? evaluateActivationGate({
      manifestDigest: collectionResult.manifestDigest,
      lifecycle: collectionResult.lifecycle,
      validationStatus: collectionResult.validation.status,
      coreStatus: collectionResult.coreExecution?.status,
      reviewReasons: candidateReasons,
    }, clearanceEvidenceFromView(clearance.view, collectionResult.manifestDigest))
    : null;
  const activationClosed = Boolean(activationVerdict && !activationVerdict.open);

  /*
    The shell's /api/access/bootstrap read, including the v2 reason a closed workspace is closed:
    whether the owner still has to accept the processing terms, has accepted and is waiting on
    release, or was refused. v1 sends no reason; that is "legacy", and since D-19 it offers no terms
    review: the v1 gate never reads an acceptance, so the panel would collect a consent with no
    effect (journey defect D-14). The page never reads bootstrap itself -- after an acceptance, or
    when the owner asks to check again, it bumps accessEpoch and the shell reads once more.
  */
  const applyAccess = (source: typeof accessSource, enabled: boolean | null, reason: SourcePendingReason | null, resume: ResumeAccess | null, detail?: AccessDetail) => {
    setAccessSource(source);
    setTrialLimits(source === "trial" ? detail?.limits ?? null : null);
    setTrialRefusal(detail?.trialRefusal ? failureSentence(detail.trialRefusal, 403) : null);
    const failure = detail?.failure;
    setAccessFailure(failure?.code && failure.status !== 401 ? failureSentence(failure.code, failure.status) : null);
    setCustomerDataAccess(enabled === null ? "unavailable" : enabled ? "open" : "closed");
    setSourcePending(reason ?? "legacy");
    setResumeAccess(resume);
    setAccessRecheck((current) => current === "checking" ? "done" : current);
  };
  const refreshAccess = () => setAccessEpoch((epoch) => epoch + 1);
  const recheckFileAccess = () => { setAccessRecheck("checking"); refreshAccess(); };

  const clearWorldState = () => {
    setActiveWorld(null);
    setWorldVersions([]);
    setAskResult(null);
    setAskEvidenceId(undefined);
  };

  /* The page let go of its collection (a compile, an upload, Back to a URL without one): what Ask
     knew about the workspace's active Worlds is checked again, never carried over. Not called from
     loadWorldState, whose "no active World" belongs to the open that asked for it. */
  const clearSelection = () => {
    setCollectionResult(null);
    clearWorldState();
    ++discoveryRun.current;
    setAskWorlds("idle");
  };

  const loadWorldState = async (collectionId: string, token?: string, selectionSequence?: number): Promise<ActiveWorld | null | undefined> => {
    if (!/^collection-[a-f0-9]{32}$/.test(collectionId)) return;
    const accessToken = token ?? await getAuthToken();
    if (!accessToken) return;
    const response = await fetch(`/api/collections/${collectionId}/world`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const json = await response.json() as { code?: string; activeWorld?: ActiveWorld; versions?: WorldVersion[] };
    if (selectionSequence !== undefined && selectionSequence !== candidateLoadSequence.current) return;
    if (response.status === 404 && json.code === "ACTIVE_WORLD_NOT_FOUND") {
      clearWorldState();
      return null;
    }
    if (!response.ok || !json.activeWorld || !Array.isArray(json.versions)) {
      setNotice(`Active world verification failed. ${failureSentence(json.code, response.status)}`);
      return;
    }
    setActiveWorld(json.activeWorld);
    setWorldVersions(json.versions);
    setAskResult(null);
    setAskEvidenceId(undefined);
    return json.activeWorld;
  };

  const loadDocuments = async (): Promise<DocumentListItem[]> => {
    /*
      Only the first load is "loading".

      Every upload, every poll tick and the Refresh button calls this, and resetting the state
      unconditionally sent the whole workspace back through the "Checking your sources…"
      placeholder each time -- a flicker on an inventory that was already known. An inventory
      that has resolved once stays resolved; a failure below still says so.
    */
    setDocumentInventoryState((current) => (current === "ready" ? "ready" : "loading"));
    setDocumentInventoryRefusal(null);
    try {
      const client = getSupabaseBrowserClient();
      if (!client) {
        setDocumentInventoryState("unavailable");
        return [];
      }
      const { data } = await client.auth.getSession();
      const token = data.session?.access_token;
      if (!token) {
        setDocumentInventoryState("unavailable");
        return [];
      }
      const response = await fetch("/api/documents", { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) {
        const refused = (await response.json().catch(() => null)) as { code?: unknown } | null;
        setDocumentInventoryRefusal(typeof refused?.code === "string" ? refused.code : null);
        setDocumentInventoryState("unavailable");
        return [];
      }
      const json = (await response.json()) as { documents?: DocumentListItem[]; partial?: DocumentListPartial; connectorDocumentIds?: string[] };
      const next = json.documents ?? [];
      setDocuments(next);
      setConnectorDocumentIds(json.connectorDocumentIds ?? []);
      setDocumentInventoryPartial(json.partial ?? null);
      setSelectedDocumentIds((current) => current.filter((documentId) =>
        next.some((item) => item.documentId === documentId && item.hasOcrJson),
      ));
      setDocumentInventoryState("ready");
      return next;
    } catch {
      setDocumentInventoryState("unavailable");
      return [];
    }
  };

  /*
    The acting workspace's role, so a member is not offered a delete the route would refuse. A role
    that could not be read stays null: the button is offered and the server still decides.
  */
  const [actingRole, setActingRole] = useState<string | null>(null);
  useEffect(() => {
    if (session !== "signed-in") return;
    let current = true;
    void (async () => {
      try {
        const token = await sessionToken();
        if (!token) return;
        const response = await fetch("/api/workspaces/mine", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
        const body = response.ok ? await response.json() as { workspaces?: { role?: string; acting?: boolean }[] } : null;
        if (current) setActingRole(body?.workspaces?.find((item) => item.acting)?.role ?? null);
      } catch { /* unread stays null */ }
    })();
    return () => { current = false; };
  }, [session]);

  /* The route answered that the deletion is recorded: the row leaves now, and the list is read again. */
  const onSourceDeleted = (documentId: string, message: string) => {
    setUploads((current) => current.filter((item) => item.documentId !== documentId));
    setDocuments((current) => current?.filter((item) => item.documentId !== documentId) ?? current);
    setSelectedDocumentIds((current) => current.filter((id) => id !== documentId));
    setNotice(message);
    void loadDocuments();
  };

  /*
    Hotfix 2026-11-10. A workspace refused its inventory because it had no file access reads it
    again the moment access opens (terms accepted, release recorded), so the drop zone does not
    open over a stale refusal. Only the flip to "open" triggers it, so a refusal cannot loop.
  */
  useEffect(() => {
    if (customerDataAccess === "open" && documentInventoryRefusal) void loadDocuments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerDataAccess]);

  const loadBilling = async () => {
    const client = getSupabaseBrowserClient();
    const { data } = client ? await client.auth.getSession() : { data: { session: null } };
    const token = data.session?.access_token;
    if (!token) return;
    const response = await fetch("/api/billing/status", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) return;
    const json = await response.json() as { account?: BillingAccount; notices?: unknown };
    if (json.account) setBillingAccount(json.account);
    setBillingNotices(readBillingNotices(json.notices));
  };

  const readCollectionCandidate = async (collectionId: string, manifestDigest?: string, observeActiveWorld?: (loaded: ActiveWorld | null | undefined) => void) => {
    const sequence = ++candidateLoadSequence.current;
    if (!/^collection-[a-f0-9]{32}$/.test(collectionId) || (manifestDigest && !/^sha256:[a-f0-9]{64}$/.test(manifestDigest))) return;
    const client = getSupabaseBrowserClient();
    const { data } = client ? await client.auth.getSession() : { data: { session: null } };
    const token = data.session?.access_token;
    if (!token) return;
    const query = manifestDigest ? `?manifest=${encodeURIComponent(manifestDigest)}` : "";
    const response = await fetch(`/api/collections/${collectionId}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const json = await response.json() as {
      code?: string;
      artifactKey?: string;
      candidatePromotion?: boolean;
      artifact?: CollectionResult & {
        schemaVersion?: string;
        package?: { roots?: unknown; files?: Array<{ path?: unknown }> };
      };
    };
    if (sequence !== candidateLoadSequence.current) return;
    const artifact = json.artifact;
    const paths = artifact?.package?.files?.map((file) => file.path).filter((path): path is string => typeof path === "string") ?? [];
    if (
      !response.ok ||
      !artifact ||
      artifact.schemaVersion !== "tavonel.collection_candidate.v1" ||
      artifact.collectionId !== collectionId ||
      (manifestDigest !== undefined && artifact.manifestDigest !== manifestDigest) ||
      artifact.candidatePromotion !== false ||
      json.candidatePromotion !== false ||
      !(
        (artifact.lifecycle === "candidate" && artifact.validation.status === "passed" && artifact.coreExecution?.status === "completed") ||
        (artifact.lifecycle === "review_required" && artifact.validation.status === "review_required" && artifact.coreExecution?.status === "review_required" && (artifact.reviewReasons?.length ?? 0) > 0)
      ) ||
      !paths.includes("ontology/knowledge.jsonld") ||
      !paths.includes("ontology/knowledge.ttl") ||
      !paths.includes("graph/nodes.csv") ||
      !paths.includes("graph/relationships.csv")
    ) {
      setNotice(json.code === "COLLECTION_PACKAGE_TOO_LARGE"
        ? failureSentence(json.code, response.status)
        : `Immutable collection verification failed. ${failureSentence(json.code, response.status)}`);
      return;
    }
    setCollectionResult({ ...artifact, artifactKey: json.artifactKey ?? "" });
    // Resolve a latest-candidate link once, then make reload/history immutable.
    const selectedUrl = new URL(window.location.href);
    if (selectedUrl.searchParams.get("collection") === collectionId && !selectedUrl.searchParams.has("manifest")) {
      selectedUrl.searchParams.set("manifest", artifact.manifestDigest);
      window.history.replaceState(null, "", selectedUrl);
    }
    const loadedActiveWorld = await loadWorldState(collectionId, token, sequence);
    if (sequence !== candidateLoadSequence.current) return;
    observeActiveWorld?.(loadedActiveWorld);
    if (loadedActiveWorld === undefined) return artifact.lifecycle;
    const verifiedPackage = "Its required package entries and state were checked.";
    setNotice(loadedActiveWorld?.manifestDigest === artifact.manifestDigest
      ? `Active World loaded. ${verifiedPackage}`
      : artifact.lifecycle === "review_required"
        ? `Review-required package loaded. ${verifiedPackage} ${REVIEW_REQUIRED_ACTIVATION_NOTE}`
        : `Compiled candidate loaded. ${verifiedPackage}`);
    /*
      The lifecycle of a candidate that actually verified, for the caller that needs to know one
      arrived. Every path above returns undefined, so a refused package cannot be counted as a
      candidate -- and the caller reads it here rather than from a `setState` updater, which
      React invokes twice under StrictMode and would double every row in the funnel.
    */
    return artifact.lifecycle;
  };
  /* A read in flight is an answer still on its way; one that failed is an answer, and the page says so (D-06). */
  const loadCollectionCandidate = async (collectionId: string, manifestDigest?: string, observeActiveWorld?: (loaded: ActiveWorld | null | undefined) => void) => {
    setCandidateReads((count) => count + 1);
    try {
      return await readCollectionCandidate(collectionId, manifestDigest, observeActiveWorld);
    } finally {
      setCandidateReads((count) => count - 1);
    }
  };

  // Browser history selects artifact identity as well as the visible surface.
  useEffect(() => {
    const restoreRevision = () => {
      const params = new URLSearchParams(window.location.search);
      const collection = params.get("collection");
      setCollectionResult(null); setWorldReadModel(null);
      if (collection) void loadCollectionCandidate(collection, params.get("manifest") ?? undefined)
        .catch(() => setNotice("The selected revision could not be read. Reload to recheck access; no revision was changed."));
      else { ++candidateLoadSequence.current; setWorldReadModel(null); clearSelection(); }
    };
    window.addEventListener("popstate", restoreRevision);
    return () => window.removeEventListener("popstate", restoreRevision);
    // Reads current URL; the loader only uses auth and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* The World Ask reads goes into the URL before it loads, so a reload keeps the same choice.
     `history` is "push" for a choice the person made and "replace" when there was only one. */
  const openActiveWorld = async (world: ActiveWorldSummary, history: "push" | "replace") => {
    const url = new URL(window.location.href);
    url.searchParams.set("collection", world.collectionId);
    url.searchParams.set("manifest", world.manifestDigest);
    if (history === "push") window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
    setAskWorlds("opening");
    const run = discoveryRun.current;
    // The open records what it observed; the panel never infers a failure from later page state.
    const sequence = candidateLoadSequence.current + 1;
    let loaded: ActiveWorld | null | undefined;
    await loadCollectionCandidate(world.collectionId, world.manifestDigest, (observed) => { loaded = observed; })
      .catch(() => setNotice("The selected revision could not be read. Reload to recheck access; no revision was changed."));
    // The page let go of its selection meanwhile (clearSelection): a newer listing owns the panel.
    if (run !== discoveryRun.current) return;
    // Superseded by another load: nothing was observed about this one.
    setAskWorlds(candidateLoadSequence.current === sequence ? activeWorldOpenOutcome(loaded) : "idle");
  };

  /* Whenever Ask has no active World and no listing has answered since the page last let go of its
     collection, the listing runs -- with or without a collection selected, so "No active World yet"
     is always the listing's answer about the workspace. */
  useEffect(() => {
    if (surface !== "ask" || session !== "signed-in" || !workspaceStartupReady || activeWorld || askWorlds !== "idle") return;
    setAskWorlds("checking");
    const run = ++discoveryRun.current;
    const started = candidateLoadSequence.current;
    void (async () => {
      // Shared with Home's read of the same listing while one is in flight (WO-WS-6), so a load makes one request.
      const found = await listActiveWorlds();
      // A newer listing owns the panel now.
      if (run !== discoveryRun.current) return;
      // Another collection was loaded meanwhile: this answer is stale and must not replace it.
      if (candidateLoadSequence.current !== started) { setAskWorlds("idle"); return; }
      const selected = Boolean(collectionResult) || new URLSearchParams(window.location.search).has("collection");
      const next = discoveryOutcome(found, selected);
      if ("open" in next) await openActiveWorld(next.open, "replace");
      else setAskWorlds(next.show);
    })();
    // The loaders only use auth and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, session, workspaceStartupReady, activeWorld, askWorlds]);

  useEffect(() => {
    if (!collectionResult?.manifestDigest) return;
    setReviewReason(""); setRollbackReason(""); setReviewEvidenceId(null);
    setEvidenceReviewAction(null); setEvidenceReviewReason(""); setPatchObjectId(null); setPatchAfter("");
  }, [collectionResult]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setProofMode(params.get("foundation-proof") === "1");

    void (async () => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      if (!data.session) {
        /*
          Send them somewhere that can actually help. /login explains what this is and, where no
          provider is configured, says so instead of offering a control that will fail.

          G2-044: with `?next=/workspace`. This route was rendering the sign-in card at the
          /workspace URL while its canonical, title and description all named /login, so the URL
          and the page identity diverged and the back button was unpredictable. Carrying the
          destination makes the hop a redirect with a stated return rather than a dead end.

          W01 (Red-Team P1): that destination was the literal `/workspace` for every workspace
          route, so a deep link lost its path and query on the way in. It is now the page the
          visitor actually asked for; `loginUrlForWorkspace` accepts only a same-origin
          `/workspace...` path and falls back to `/workspace` for anything else.
        */
        setSession("anonymous");
        window.location.replace(loginUrlForWorkspace(window.location.pathname, window.location.search));
        return;
      }
      setSession("signed-in");
      const documentLoad = loadDocuments();
      void loadBilling();
      const selectedParams = new URLSearchParams(window.location.search);
      const collectionId = selectedParams.get("collection");
      const collectionLoad = collectionId
        ? loadCollectionCandidate(collectionId, selectedParams.get("manifest") ?? undefined)
        : Promise.resolve();
      void Promise.allSettled([documentLoad, collectionLoad]).then(() => setWorkspaceStartupReady(true));

      /*
        Pick up a compile that is already running.

        The URL is the fast path -- a reload or a restored tab still carries `?job=`. The list
        is the one that matters: a customer who closed the tab, or who came back on a different
        machine, has no id to carry, and the run they paid for is still theirs to watch. Asking
        the server is the only way to find it, and the only reason the answer exists is that
        the job is durable in the first place.
      */
      void (async () => {
        const fromCorpus = params.get("corpus");
        if (fromCorpus && /^corpus-[a-f0-9]{32}$/.test(fromCorpus)) {
          await followCorpus(fromCorpus);
          return;
        }
        const fromUrl = params.get("job");
        if (fromUrl && /^cjob-[a-f0-9]{32}$/.test(fromUrl)) {
          await followCompileJob(fromUrl);
          return;
        }
        const token = data.session?.access_token;
        if (!token) return;
        const response = await fetch("/api/compile-jobs", { headers: { authorization: `Bearer ${token}` } });
        if (!response.ok) return;
        const json = await response.json() as { jobs?: Array<CompileJobView & { settledAt?: string | null }> };
        const open = pickResumableCompileJob(json.jobs ?? [], Date.now());
        // From the list already in hand: a review package this pick leaves unopened stays pointed at.
        setEarlierReviews(earlierReviewPackages(json.jobs ?? [], open));
        const older = olderReviewOpened(json.jobs ?? [], open);
        setOlderReview(older && open ? { jobId: open.jobId, settledAt: older.settledAt } : null);
        if (!open) return;
        // A part found on its own is still part of a run, and showing it alone would say
        // "12 sources" about a compile the customer started with 128.
        if (open.corpusId) {
          void followCorpus(open.corpusId);
          return;
        }
        setCompileJob(open);
        void followCompileJob(open.jobId);
      })().finally(() => setJobsRead(true));

      /*
       * R1, last half. Someone who picked a plan before signing in arrives here carrying it --
       * in the URL if they came straight through, in sessionStorage if Google's redirect ate the
       * query string. The parameter is stripped before the checkout opens, so a reload or a
       * back-navigation cannot fire a second checkout. P2-29: it is handed to the resume effect
       * above with the deployment's sale state, not opened here.
       */
      const resume = readOfferParam(window.location.search) ?? takeCheckoutIntent();
      if (resume) {
        const url = new URL(window.location.href);
        url.searchParams.delete("checkout");
        window.history.replaceState(null, "", url.toString());
        setResumeOffer(resume);
        // Fail closed to "not answered" (null): the request then goes out and the server decides.
        void fetch("/api/status/v2", { cache: "no-store" })
          .then(async (response) => response.ok ? parsePublicStatusV2(await response.json()) : null)
          .then((status) => setPurchaseOpen(status?.availableActions.purchasePlan.enabled ?? null), () => setPurchaseOpen(null));
      }
    })();
    // This is the mount sequence and it must run exactly once. Re-running it would re-resolve the
    // session, reload every list, and -- worse -- reopen a checkout the visitor has already been
    // taken through. `buy` and `loadCollectionCandidate` are read here, never watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Keeps the live view running for anything that is being read, including after a reload.
   *
   * The batch loop watches its own upload, but a visitor who refreshes -- or who comes back to a
   * tab while CDR and OCR are still working -- was getting a static board. This effect owns that
   * case: it refreshes the document list and the progress objects while, and only while, at least
   * one document is genuinely mid-read. When nothing is being read it does nothing at all.
   */
  useEffect(() => {
    if (session !== "signed-in" || !documents) return;
    let readingNow = documents
      .filter((item) => item.sanitizedKey && !item.hasOcrJson && item.processingState !== "operator_review")
      .map((item) => ({ documentId: item.documentId, versionKey: item.versionKey }));
    if (readingNow.length === 0) return;

    let cancelled = false;
    const generation = ++progressGenerationRef.current;
    const tick = async () => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token || cancelled) return;
      if (progressAuthorityRef.current.token !== token) {
        progressAuthorityRef.current = { token, epoch: progressAuthorityRef.current.epoch + 1 };
        sourceBytesCacheRef.current.clear();
        unavailableSourceVersionsRef.current.clear();
        setReading({});
        setSourceObservation(null);
      }
      const authority = progressAuthorityRef.current.epoch;
      await Promise.all(readingNow.map(({ documentId, versionKey }) =>
        readProgressFor(documentId, token, versionKey, generation, authority, documentId === focusedObservationSourceId),
      ));
      if (cancelled || generation !== progressGenerationRef.current || authority !== progressAuthorityRef.current.epoch) return;
      // The mutable stream may be absent (JSON-only OCR), read, or refused before the durable
      // receipt appears. Keep checking the actual document inventory; its immutable OCR/review
      // state ends this effect, never a timer or an invented page-growth signal.
      readingNow = filterPollableSourceVersions(readingNow, unavailableSourceVersionsRef.current);
      if (!cancelled) await loadDocuments();
      if (readingNow.length === 0) {
        cancelled = true;
        window.clearInterval(timer);
      }
    };
    const timer = window.setInterval(() => void tick(), 1_500);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (progressGenerationRef.current === generation) progressGenerationRef.current += 1;
    };
    // The identity of what is being read is the dependency; the handlers are read, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, documents?.map((item) => `${item.documentId}:${item.versionKey}:${item.hasOcrJson}:${item.processingState}`).join("|"), focusedObservationSourceId]);

  const openBillingPortal = async () => {
    setBillingBusy(true);
    try {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) {
        setNotice({ alert: "Sign in with Google before managing billing." });
        return;
      }
      const response = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      const json = await response.json() as { code?: string; url?: string };
      if (!response.ok || !json.url) {
        setNotice({ alert: `Billing portal is unavailable. ${failureSentence(json.code, response.status)}` });
        return;
      }
      window.location.assign(json.url);
    } finally {
      setBillingBusy(false);
    }
  };

  /**
   * Reads one document's progress object.
   *
   * Progress text still travels directly from the bucket through its short-lived read capability.
   * The selected source preview uses the existing authorized exact-version PDF route and is
   * checked against the sanitized-output digest before it can accompany that text. A lost frame
   * stays a missing observation, never an error about the source itself.
   */
  const readProgressFor = async (
    documentId: string,
    token: string,
    expectedVersionKey: string | null,
    generation: number,
    authority: number,
    includePreview: boolean,
  ): Promise<OcrProgress | null> => {
    const sequence = (progressSequenceRef.current.get(documentId) ?? 0) + 1;
    progressSequenceRef.current.set(documentId, sequence);
    const current = () => generation === progressGenerationRef.current
      && authority === progressAuthorityRef.current.epoch
      && progressSequenceRef.current.get(documentId) === sequence
      && (!includePreview || focusedSourceIdentityLiveRef.current === `${documentId}:${expectedVersionKey}`);
    const clearDocument = () => {
      setReading((previous) => { const next = { ...previous }; delete next[documentId]; return next; });
      if (includePreview) setSourceObservation(null);
    };
    const revoke = () => {
      if (authority !== progressAuthorityRef.current.epoch) return;
      progressAuthorityRef.current = { token, epoch: authority + 1 };
      sourceBytesCacheRef.current.clear();
      if (expectedVersionKey) markSourceVersionUnavailable(unavailableSourceVersionsRef.current, { documentId, versionKey: expectedVersionKey });
      setReading({});
      setSourceObservation(null);
    };
    try {
      if (!expectedVersionKey) { if (current()) clearDocument(); return null; }
      const issued = await fetch(`/api/documents/${encodeURIComponent(documentId)}/progress`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (issued.status === 401 || issued.status === 403) { revoke(); return null; }
      if (!issued.ok) {
        if (current() && (issued.status === 404 || issued.status === 409) && expectedVersionKey) {
          markSourceVersionUnavailable(unavailableSourceVersionsRef.current, { documentId, versionKey: expectedVersionKey });
        }
        if (current()) clearDocument();
        return null;
      }
      const response = await issued.json() as { readUrl?: unknown };
      const descriptor = qualifySourceVersionDescriptor(response, documentId);
      if (!descriptor || descriptor.versionKey.toLowerCase() !== expectedVersionKey.toLowerCase()
        || (response.readUrl !== null && (typeof response.readUrl !== "string" || !response.readUrl))) {
        if (current()) clearDocument();
        return null;
      }
      if (!isCurrentSourceObservation(
        descriptor,
        { documentId, versionKey: expectedVersionKey },
        authority,
        progressAuthorityRef.current.epoch,
        sequence,
        progressSequenceRef.current.get(documentId) ?? 0,
      )) { if (current()) clearDocument(); return null; }
      if (!current()) return null;
      clearSourceVersionUnavailable(unavailableSourceVersionsRef.current, descriptor);

      const cacheKey = `${documentId}:${descriptor.versionKey}`;
      for (const key of sourceBytesCacheRef.current.keys()) {
        if (key.startsWith(`${documentId}:`) && key !== cacheKey) sourceBytesCacheRef.current.delete(key);
      }
      let pdfBytes: Uint8Array | null = null;
      if (includePreview) {
        const cached = sourceBytesCacheRef.current.get(cacheKey);
        if (cached?.epoch === authority) {
          pdfBytes = cached.bytes;
        } else {
          const source = await fetch(
            `/api/documents/${encodeURIComponent(documentId)}/source?version=${encodeURIComponent(descriptor.versionKey)}&format=pdf`,
            { headers: { authorization: `Bearer ${token}` }, cache: "no-store" },
          );
          if (source.status === 401 || source.status === 403) { revoke(); return null; }
          if (!source.ok || !source.headers.get("content-type")?.startsWith("application/pdf")) {
            if (current() && source.status === 404) {
              markSourceVersionUnavailable(unavailableSourceVersionsRef.current, descriptor);
            }
            if (current()) clearDocument();
            return null;
          }
          pdfBytes = new Uint8Array(await source.arrayBuffer());
          const digest = await crypto.subtle.digest("SHA-256", pdfBytes.slice().buffer as ArrayBuffer);
          const sourceSha256 = `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
          if (!matchesSanitizedSourceDigest(descriptor.sourceSha256, sourceSha256)) {
            if (current()) clearDocument();
            return null;
          }
          if (!current()) return null;
          sourceBytesCacheRef.current.set(cacheKey, { epoch: authority, bytes: pdfBytes });
        }
      }

      // Null until the worker has written the object: the source still draws, without a reading.
      const object = typeof response.readUrl === "string" ? await fetch(response.readUrl, { cache: "no-store" }) : null;
      const progress = object?.ok ? qualifyProgress(await object.json(), descriptor) : null;
      if (!current()) return null;
      setReading((previous) => {
        if (!current()) return previous;
        if (!progress) { const next = { ...previous }; delete next[documentId]; return next; }
        return { ...previous, [documentId]: progress };
      });
      if (includePreview && pdfBytes) {
        setSourceObservation({ ...descriptor, pdfBytes, progress });
      }
      return progress;
    } catch {
      // A dropped frame of a live view is not an error about the document.
      if (current()) clearDocument();
      return null;
    }
  };

  const patchUpload = (localId: string, patch: Partial<LocalUpload>) =>
    setUploads((current) => current.map((item) => (item.localId === localId ? { ...item, ...patch } : item)));

  /*
    The per-file upload main dbe22b1e ships, unchanged except for its name and for carrying the
    limit a refusal states. It runs whenever the whole-set approval lineage is off
    (lib/intake-approval-rollout.ts) -- the production default -- because then the server answers
    capability, confirm and release exactly as main does: each file reserves its own compute, and
    no approval exists to reference.
  */
  const uploadLegacyDocument = async (
    file: File, manageBusy = true, onRefusal?: (reason: string, retried?: boolean) => void, measured?: PageCountResult | null,
    replacesDocumentId?: string,
  ): Promise<string | null> => {
    if (!intakeOpen) { setNotice(intakeClosedCopy); onRefusal?.(intakeClosedCopy); return null; }
    const sourceLabel = (file as WorkspaceUploadFile).tavonelRelativePath || file.name;
    if (manageBusy) setBusy(true);
    // The id is local until the capability call returns one. The board needs a row immediately,
    // because issuing the capability is itself a wait the visitor should be able to see.
    const localId = `local-${file.name}-${file.size}-${uploadSeq.current++}`;
    /*
      Every refusal path below already wrote its reason onto the upload row; `refuse` is that same
      write with a second reader. The reason existed and was reachable -- it was on the board and in
      a notice this function set -- and then the batch summary overwrote the one notice slot
      milliseconds later, so the sentence that survived was a count. A visitor over the file ceiling
      was told one file did not upload and never told it was too large, which is the only fact that
      says what to do next.
    */
    const refuse = (reason: string, retried = false) => {
      patchUpload(localId, { phase: "failed", reason });
      onRefusal?.(reason, retried);
    };
    setUploads((current) => [
      ...current,
      { localId, filename: sourceLabel, bytes: file.size, documentId: null, phase: "issuing", loaded: 0 },
    ]);
    try {
      const client = getSupabaseBrowserClient();
      if (!client) {
        refuse("not signed in");
        setNotice("Sign in with Google first.");
        return null;
      }
      const { data } = await client.auth.getSession();
      const token = data.session?.access_token;
      if (!token) {
        refuse("not signed in");
        setNotice("Sign in with Google first.");
        return null;
      }
      const capability = await fetch("/api/uploads/capability", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          originalFilename: file.name,
          declaredMimeType: uploadDeclaredType(file.name, file.type),
          requestedBytes: file.size,
          /*
            A PDF's counted page tree, so the route can refuse a file over the page ceiling before
            any byte is sent rather than the rasterizer refusing it after. A declared DOCX count or
            a PPTX slide count is not sent: either can exceed what the file renders to.
          */
          estimatedPages: estimateBillablePages({
            bytes: file.size,
            mimeType: uploadDeclaredType(file.name, file.type),
            ...refusablePageCount(measured),
          })?.pages,
        }),
      });
      const json = await capability.json() as { code?: string; documentId?: string; uploadUrl?: string; declaredMimeType?: string; limit?: unknown };
      if (!capability.ok || !json.uploadUrl) {
        if (json.code === "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE") setCustomerDataAccess("closed");
        // The code, and the limit when the refusal names one (a processing-ceiling 413 does).
        const why = `${failureSentence(json.code, capability.status)}${typeof json.limit === "string" ? ` ${json.limit}` : ""}`;
        refuse(why);
        setNotice(`Upload was not issued. ${why}`);
        return null;
      }

      /*
       * The PUT moved from `fetch` to `XMLHttpRequest` for one reason: fetch cannot report upload
       * progress, so a large scan was a frozen button for as long as it took. These are bytes the
       * transport acknowledged on the way to the quarantine bucket -- the application server is
       * not in this path, and showing the transfer did not put it there.
       */
      patchUpload(localId, { documentId: json.documentId ?? null, phase: "sending", loaded: 0 });
      // The one moment both halves exist in the same scope: the id the server just issued, and
      // the name the visitor picked the file by.
      if (json.documentId) setNames(rememberDocumentName(json.documentId, sourceLabel));
      const transfer = putWithProgress(
        json.uploadUrl,
        file,
        json.declaredMimeType ?? file.type,
        ({ loaded }) => patchUpload(localId, { loaded }),
      );
      const result = await transfer.done;
      if (!result.ok) {
        const reason = result.reason === "http"
          ? `secure upload failed (${result.status})`
          : result.reason === "aborted" ? "transfer cancelled" : "network did not complete the transfer";
        if (json.documentId) {
          const client = getSupabaseBrowserClient();
          const { data } = client ? await client.auth.getSession() : { data: { session: null } };
          const token = data.session?.access_token;
          if (token) {
            await fetch("/api/uploads/release", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
              body: JSON.stringify({ documentId: json.documentId }),
            }).catch(() => undefined);
          }
        }
        // The transport says whether a second attempt actually started, so the batch summary can
        // report the fact instead of guessing it from the reason.
        refuse(reason, result.attempts > 1);
        setNotice(`${reason}. The file never entered the app server.`);
        return null;
      }
      // Appended to the "reached quarantine storage" notice below, which would otherwise overwrite it.
      let replacementNote = "";
      if (json.documentId) {
        /*
         * The digest travels with the confirmation, taken by SubtleCrypto over the very bytes the
         * transfer sent. It is what lets the server compare the stored object against the
         * capability it issued without downloading the source back onto the application server --
         * which is how free evaluation used to be fingerprinted, through a 5 MiB-capped read that
         * refused every larger trial upload with a 503 the board showed as "needs review".
         *
         * A page served without a secure context has no SubtleCrypto and reports null; the server
         * records that as absent rather than inventing one, and refuses the trial gate outright
         * instead of quietly skipping it.
         */
        const confirmed = await fetch("/api/uploads/confirm", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            documentId: json.documentId,
            ...(result.sourceSha256 ? { sourceSha256: result.sourceSha256 } : {}),
            ...(replacesDocumentId ? { replacesDocumentId } : {}),
            // Nothing while the switch is off. The base name, not the folder path it was picked from.
            ...displayFilenameField(file.name),
          }),
        });
        if (replacesDocumentId && confirmed.ok) {
          const receipt = await confirmed.json().catch(() => null) as { replacement?: { recorded?: boolean } } | null;
          replacementNote = receipt?.replacement?.recorded
            ? " Recorded as a new version: Worlds built from the older file will say so."
            : " It was uploaded, but could not be recorded as a new version of the older file.";
        }
        if (!confirmed.ok) {
          // "Needs review" was the wrong word for every one of these: confirmation refuses with a
          // typed code, and calling that a review invented a queue nobody is working. Say the
          // code, and say that the source stops here until it succeeds.
          const failure = await confirmed.json().catch(() => null) as { code?: string } | null;
          const code = failure?.code ?? `HTTP ${confirmed.status}`;
          if (code === "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE") setCustomerDataAccess("closed");
          refuse(failureSentence(code, confirmed.status));
          setNotice(`${file.name} reached storage but was not confirmed. ${failureSentence(code, confirmed.status)} It is not queued for processing.`);
          await loadDocuments();
          return json.documentId;
        }
      }
      patchUpload(localId, { phase: "stored", loaded: file.size });
      // Stored, not issued: a capability that was never transferred is not a source.
      trackFunnelOnce("workspace_first_source_added", { mode: "upload" });

      /*
       * What finished is the transfer, and that is all this may claim.
       *
       * It used to announce that TAVONEL was preparing and reading the source the moment the PUT
       * returned -- before the CDR worker had seen the object, and regardless of whether it would
       * refuse it seconds later. For everything above the processing ceiling that sentence was
       * simply false, and it was the last thing the customer was told before the row went quiet.
       * The board is now the place an outcome appears, because it is the only place that reads
       * one, so this points there instead of guessing.
       */
      setNotice((activationPolicy.cdr.enabled && activationPolicy.ocrGpu.enabled
        ? `${file.name} reached quarantine storage. Preparation has started; the source pipeline shows whether it is accepted or refused.`
        : `${file.name} reached quarantine storage. This source needs operator review before reading can continue.`) + replacementNote);
      await loadDocuments();
      return json.documentId ?? null;
    } finally {
      if (manageBusy) setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const sessionToken = async () => {
    const client = getSupabaseBrowserClient();
    const { data } = client ? await client.auth.getSession() : { data: { session: null } };
    return data.session?.access_token ?? null;
  };

  /*
    Follow a compile that is already running somewhere else.

    Everything below is a view. The job advances on the server whether this function is called
    or not; what it does is subscribe to the transition log, replay whatever was missed, and
    keep replaying across reconnects until the job reaches a state where nothing further will
    happen on its own.

    This is the half of masterplan 6.3 the customer sees. The half that matters is that
    deleting this function would not change a single outcome.
  */
  const followCompileJobInner = useCallback(async (jobId: string) => {
    followRef.current?.abort();
    const controller = new AbortController();
    followRef.current = controller;
    let compiled: string | null = null;

    const rested = await observeCompileJob({
      jobId,
      authToken: sessionToken,
      signal: controller.signal,
      onFrame: (frame) => {
        setCompileJob((previous) => ({
          jobId,
          state: frame.state,
          documentsTotal: frame.documentsTotal || previous?.documentsTotal || 0,
          documentsReady: frame.documentsReady,
          blocked: frame.blocked,
          blockedResolution: previous?.blockedResolution ?? null,
          errorCode: frame.errorCode,
          collectionId: frame.collectionId ?? previous?.collectionId ?? null,
          // The size row precedes the `failed` frame, so it is carried forward rather than replaced.
          sizeLimit: frame.sizeLimit ?? (previous?.jobId === jobId ? previous.sizeLimit : null) ?? null,
          documentIds: previous?.jobId === jobId ? previous.documentIds : undefined,
        }));
        if (frame.collectionId) compiled = frame.collectionId;
        // The document board is fed by its own effect; this only has to nudge the list so a
        // source that finished reading appears without waiting for the next poll.
        if (frame.eventType === "progressed") void loadDocuments();
      },
    });

    if (controller.signal.aborted) return;
    /* The "Compiling N sources" line is retired here, for every caller; a World that loads below says more. */
    const restingNotice = rested ? compileJobRestingNotice(rested) : null;
    if (restingNotice) setNotice(restingNotice);
    if (rested === "failed") {
      const token = await sessionToken();
      const retryOffer = token ? await readCompileRetryOffer(jobId, token) : null;
      setCompileJob((previous) => (previous?.jobId === jobId ? { ...previous, retryOffer } : previous));
    }
    /*
      The compile ran to a stop and produced no World. `workspace_compile_started` already
      counted the attempt, so without this the funnel reports the drop as a gap between two
      columns and cannot tell it from a reader who closed the tab. The abort above is excluded
      deliberately: a cancelled follow is this component unmounting, not a compile that failed.
    */
    if (!compiled) {
      trackFunnel("workspace_compile_failed");
      return;
    }
    const lifecycle = await loadCollectionCandidate(compiled);
    if (lifecycle) {
      trackFunnel("workspace_candidate_ready", { lifecycle });
      if (lifecycle === "review_required") trackFunnel("workspace_review_required");
    }
    /*
      Say what was built, not that it was restored.

      `loadCollectionCandidate` is shared with the reload path and its notice is written for
      someone returning to a World that already existed. A compile that has just finished
      deserves its own sentence, and the counts are the part worth reading.
    */
    setCollectionResult((result) => {
      if (!result || result.collectionId !== compiled) return result;
      setNotice(result.lifecycle === "review_required"
        ? reviewPackageNotice(result.reviewReasons?.length ?? 0)
        : compiledWorldReadyNotice(result.validation.counts));
      return result;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* The follow is done -- the candidate it found has been read or refused -- so Home may answer from it (D-06). */
  const followCompileJob = useCallback(async (jobId: string) => {
    try {
      await followCompileJobInner(jobId);
    } finally {
      setJobsFollowed((ids) => ids.includes(jobId) ? ids : [...ids, jobId]);
    }
  }, [followCompileJobInner]);

  /*
    Follow a corpus: the run above the parts.

    Polled rather than streamed. Each part already has an event stream and the panel subscribes
    to whichever part is in front of the customer; a second stream carrying only "part 4 also
    finished" would be a second connection per corpus for a fact that changes eleven times in
    a run. What this loop does is pick the part worth watching -- the first that has not
    settled -- and hand it to `followCompileJob`, which is the same code path a single compile
    uses. There is no corpus-specific progress logic anywhere.
  */
  const followCorpus = useCallback(async (corpusId: string) => {
    corpusFollowRef.current?.abort();
    const controller = new AbortController();
    corpusFollowRef.current = controller;
    let watching: string | null = null;

    while (!controller.signal.aborted) {
      const token = await sessionToken();
      if (!token) return;
      let payload: (CorpusProgress & { parts: CompileJobView[] }) | null = null;
      try {
        const response = await fetch(`/api/compile-jobs/corpus/${corpusId}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (response.ok) payload = await response.json();
      } catch {
        // A dropped poll is not a failed corpus. The next turn asks again.
      }
      if (controller.signal.aborted) return;
      if (payload?.parts?.length) {
        setCorpus({
          ...payload,
          parts: payload.parts.map((part) => ({ jobId: part.jobId, batchIndex: part.batchIndex ?? null, state: part.state })),
        });
        const open = payload.parts.find((part) => !isCompileJobTerminal(part.state))
          ?? payload.parts[payload.parts.length - 1];
        if (open && open.jobId !== watching) {
          watching = open.jobId;
          setCompileJob(open);
          void followCompileJob(open.jobId);
        }
        if (payload.state !== "running") return;
      }
      await new Promise((resolve) => setTimeout(resolve, 4_000));
    }
  }, [followCompileJob]);

  /*
    Start a compile and stop being responsible for it.

    The browser used to poll the document list until everything had been read and then call the
    compiler itself, which made this tab part of the pipeline: closing it abandoned a run whose
    reading had already been paid for. Now the request records the intent durably and returns a
    job id, and a scheduler on the server does the rest.

    The id goes into the URL because that is the cheapest durable handle a person has -- a
    reload, a restored tab, a link sent to themselves on another machine all land back on the
    same run. It is not the only one: the workspace also asks the server for its open jobs on
    load, so a customer who never had the URL still finds the compile waiting.
  */
  const startDurableCompile = async (documentIds: string[]) => {
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    // A count, never the ids. Every compile route -- staged upload, selection, resume -- lands here.
    trackFunnel("workspace_compile_started", { sources: String(documentIds.length) });
    const token = await sessionToken();
    if (!token) {
      setNotice("Sign in with Google first.");
      return;
    }
    /*
      A request that never lands rejects, and nothing caught it: compileSelectedDocuments's
      `finally` cleared the busy flag, the button came back enabled, and not one word was said.
      The visitor was left with a selection, a button that looks ready, and no way to know whether
      a compile they may be billed for had started.

      Both halves are caught, because from here they are the same event: a POST that never arrived
      and a POST that arrived and whose reply was lost are indistinguishable to this browser, and
      the run may exist either way. So the sentence does not say nothing happened -- it says
      refresh, which is the only way to find out.
    */
    const sent = await fetch("/api/compile-jobs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ documentIds }),
    }).then(async (reply) => ({
      response: reply,
      json: await reply.json() as {
        jobId?: string;
        state?: string;
        code?: string;
        message?: string;
        /* CUSTOMER_SOURCE_ORIGIN_UNPROVEN: the selected files with no provable origin. */
        documentIds?: string[];
        corpusId?: string;
        batchCount?: number;
        partsEnqueued?: number;
        /* Set when the server wrote some parts and not the rest. Reading it is the whole point. */
        incompleteReason?: string | null;
        parts?: Array<{ jobId: string; batchIndex: number }>;
      },
    })).catch(() => null);
    if (!sent) {
      setNotice("The compile request did not reach our servers, or its reply was lost. A run may already have started — refresh before trying again.");
      return;
    }
    const { response, json } = sent;
    /*
      Over the per-compile ceiling the server partitions the selection and answers with a
      corpus instead of a job. The browser does not decide that -- it asks for the whole
      selection and is told how it was split, so the two sides cannot disagree about the
      boundary.
    */
    if (response.ok && json.code === "COMPILE_CORPUS_ACCEPTED" && json.corpusId && json.parts?.length) {
      const url = new URL(window.location.href);
      url.searchParams.delete("job");
      url.searchParams.set("corpus", json.corpusId);
      window.history.replaceState(null, "", url);
      /*
        What started, not what was planned.

        `enqueueCorpusCompile` treats a partial enqueue as a normal outcome and returns how far
        it got; this handler printed the planned part count and dropped that, so a run in which
        seven of eleven parts were written was announced as eleven parts compiling, and the four
        that were never enqueued were never mentioned again. The sentence is built in
        `corpus-batching` so the wording is tested rather than interpolated here.
      */
      const started = describeCorpusStart({
        documentsTotal: documentIds.length,
        batchCount: json.batchCount ?? json.parts.length,
        partsEnqueued: json.partsEnqueued ?? json.parts.length,
        incompleteReason: json.incompleteReason ?? null,
      });
      setNotice(started.notice);
      /* The identical selection, so a resume lands in the same corpus and fills only the gaps. */
      setResumeCorpus(started.resume ? documentIds : null);
      void followCorpus(json.corpusId);
      return;
    }
    if (!response.ok || !json.jobId) {
      if (json.code === "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE") setCustomerDataAccess("closed");
      if (json.code === "CUSTOMER_SOURCE_ORIGIN_UNPROVEN" && json.documentIds?.length) {
        setNotice(originUnprovenCopy(json.documentIds.map((id) => displayName(id, names)), pageLocale()));
        return;
      }
      setNotice(json.message ?? `Compile could not be started. ${failureSentence(json.code, response.status)}`);
      return;
    }
    setCorpus(null);
    setResumeCorpus(null);
    setCompileJob({
      jobId: json.jobId,
      state: "preflight",
      documentsTotal: documentIds.length,
      documentsReady: 0,
      blocked: [],
      blockedResolution: null,
      errorCode: null,
      collectionId: null,
      documentIds,
    });
    const url = new URL(window.location.href);
    url.searchParams.set("job", json.jobId);
    window.history.replaceState(null, "", url);
    setNotice(`Compiling ${documentIds.length} source${documentIds.length === 1 ? "" : "s"}. This runs on our servers; you can close this page.`);
    void followCompileJob(json.jobId);
  };

  /** Answer a partial failure. The worker will not move until one of these is recorded. */
  const resolveCompileBlockers = async (resolution: BlockerResolution) => {
    if (!compileJob) return;
    const token = await sessionToken();
    if (!token) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/compile-jobs/${compileJob.jobId}/blockers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ resolution }),
      });
      const json = await response.json() as { code?: string };
      if (!response.ok) {
        setNotice(json.code === "SECURITY_BLOCKER_REQUIRES_EXPLICIT_REMOVAL"
          ? "A file was stopped by a safety check. Remove it from this compile explicitly, or cancel."
          : `That choice was not applied. ${failureSentence(json.code, response.status)}`);
        return;
      }
      setCompileJob((previous) => (previous ? { ...previous, blockedResolution: resolution } : previous));
      void followCompileJob(compileJob.jobId);
    } finally {
      setBusy(false);
    }
  };

  const cancelCompileJob = async () => {
    if (!compileJob) return;
    const token = await sessionToken();
    if (!token) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/compile-jobs/${compileJob.jobId}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      const json = await response.json() as { code?: string; state?: string };
      if (!response.ok) {
        // A compile that finished a second before the button was pressed is not an error, and
        // the finished World is not thrown away to honour the click.
        setNotice(json.code === "COMPILE_JOB_ALREADY_SETTLED"
          ? "That compile had already finished. Nothing was discarded."
          : `Cancel failed. ${failureSentence(json.code, response.status)}`);
        return;
      }
      followRef.current?.abort();
      setCompileJob((previous) => (previous ? { ...previous, state: "cancelled" } : previous));
      setNotice("Compile cancelled.");
    } finally {
      setBusy(false);
    }
  };

  /*
    W-E2E-11: the person approved a re-run or a recovery of one source (components/source-reprocess-control.tsx) and the server queued one
    new compile job. It is followed exactly as a job from the Compile button is: same panel, same stream, same URL, so a reload resumes it.
  */
  const onSourceRunStarted = (started: { jobId: string; state: string; sources: number }) => {
    setCompileJob({
      jobId: started.jobId, state: started.state as CompileJobView["state"], documentsTotal: started.sources, documentsReady: 0,
      blocked: [], blockedResolution: null, errorCode: null, collectionId: null,
    });
    const url = new URL(window.location.href);
    url.searchParams.set("job", started.jobId);
    window.history.replaceState(null, "", url);
    setNotice(`Compiling ${started.sources} source${started.sources === 1 ? "" : "s"} again. This runs on our servers; you can close this page.`);
    void followCompileJob(started.jobId);
  };

  /* A failed job stays failed: the server queues a new one for the same sources, and this follows it. */
  const retryCompileJob = async () => {
    if (!compileJob) return;
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    const token = await sessionToken();
    if (!token) { setNotice("Sign in with Google first."); return; }
    setBusy(true);
    try {
      const result = await requestCompileRetry(compileJob.jobId, token);
      if (!result.ok) {
        setNotice(result.status === 0
          ? "The retry request did not reach our servers, or its reply was lost. Refresh before trying again."
          : result.code === "COMPILE_JOB_NOT_RETRYABLE"
            ? "This compile cannot be retried."
            : `Retry failed. ${failureSentence(result.code, result.status)}`);
        return;
      }
      if (!result.job) { setNotice("The retry was accepted. Refresh to see its progress."); return; }
      corpusFollowRef.current?.abort();
      setCorpus(null);
      onSourceRunStarted({ jobId: result.job.jobId, state: result.job.state, sources: result.sources });
    } finally {
      setBusy(false);
    }
  };

  const recompileWithCore = async () => {
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    const documentIds = collectionResult?.sourceDocuments.map((document) => document.documentId) ?? [];
    const recompileVerdict = judgeCompileSet(documentIds.length);
    if (!recompileVerdict.ok) {
      setNotice(recompileVerdict.message);
      return;
    }
    setBusy(true);
    try {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) {
        setNotice("Sign in with Google first.");
        return;
      }
      setNotice(`Compiling ${documentIds.length} prepared sources into a reviewable World...`);
      const response = await fetch("/api/collections/compile", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ documentIds }),
      });
      const json = await response.json() as CollectionResult & { code?: string };
      if (!response.ok || (json.coreExecution?.status !== "completed" && json.coreExecution?.status !== "review_required")) {
        setNotice(`Core compilation failed. ${failureSentence(json.code, response.status)} Nothing was activated.`);
        return;
      }
      setCollectionResult(json);
      await loadWorldState(json.collectionId, token);
      setNotice(json.coreExecution.status === "review_required"
        // The reasons are read in the review queue, where each has its sentence and reference (D0 R2).
        ? `This compile produced a package that needs review${json.reviewReasons?.length ? ` (${countNoun(json.reviewReasons.length, "review reason")})` : ""}. The signed download is available and nothing was activated.`
        : "The compiled World is ready for evidence review.");
    } finally {
      setBusy(false);
    }
  };

  /*
    A size refusal is deterministic, so the same selection is not offered again: a second click
    would recompile -- and pay for -- the same output to fail the same way (REVIEW-PR192-R1
    MAJOR-2). Changing the selection re-enables it.
  */
  const sizeRefusedSameSet = compileJob?.state === "failed" && isSizeLimitFailure(compileJob.errorCode)
    && compileJob.documentIds !== undefined
    && [...new Set(selectedDocumentIds)].sort().join(",") === [...compileJob.documentIds].sort().join(",");

  const compileSelectedDocuments = async () => {
    const documentIds = [...new Set(selectedDocumentIds)];
    // The durable path, so the ceiling is the corpus one: over twelve the server partitions
    // the selection rather than refusing it.
    const verdict = judgeCorpusSet(documentIds.length);
    if (!verdict.ok) {
      setNotice(verdict.message);
      return;
    }
    setBusy(true);
    clearSelection();
    try {
      // Same durable path as a fresh upload. Compiling a selection that has already been
      // compiled returns the run that produced it rather than paying for it twice; a
      // deliberate re-run against a newer Core is a different act and lives in
      // `recompileWithCore`, which calls the compiler directly on purpose.
      await startDurableCompile(documentIds);
    } finally {
      setBusy(false);
    }
  };

  const downloadCollection = async () => {
    if (!collectionResult) return;
    setDownloading(true);
    try {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) {
        setNotice("Sign in with Google before downloading this private collection.");
        return;
      }
      const response = await fetch(
        `/api/collections/${collectionResult.collectionId}/download?manifest=${encodeURIComponent(collectionResult.manifestDigest)}`,
        {
        headers: { authorization: `Bearer ${token}` },
        },
      );
      if (!response.ok || response.headers.get("content-type") !== "application/zip") {
        const json = await response.json().catch(() => ({ code: response.status }));
        setNotice(`Signed knowledge package download failed. ${failureSentence(json.code, response.status)}`);
        return;
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `tavonel-${collectionResult.collectionId}.zip`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      // Receipt of package bytes is a download, not proof that an external AI consumed them.
      setNotice(`Downloaded the verified knowledge package with ${collectionResult.validation.counts.packageFiles} files.`);
    } finally {
      setDownloading(false);
    }
  };

  /*
   * A batch goes up several at a time.
   *
   * It used to go one at a time, and that made the whole surface lie about the system: a batch
   * took the sum of its parts, and the board showed one document moving while the pipeline behind
   * it is perfectly capable of sanitizing and reading many at once. The ceiling exists because a
   * browser keeps roughly six connections to a host, and the capability calls and the document
   * poll have to interleave with the transfers -- past that point the extra transfers queue
   * invisibly and the panels simply stop updating.
   *
   * A file that fails no longer takes the batch with it. The old loop returned on the first
   * failure and silently abandoned the rest; the ones already in the bucket are still there and
   * still being read, so the report now names the failure and keeps going.
   */
  // main's batch over the per-file upload above, for when the approval lineage is off.
  const uploadLegacyDocuments = async (files: File[], measured?: (PageCountResult | null)[] | null) => {
    if (files.length === 0) return;
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    setBusy(true);
    clearSelection();
    // A retry set describes the batch before this one, and this batch's own result replaces it.
    setRetryable(null);
    try {
      setNotice(`Uploading ${files.length} file(s) securely, ${UPLOAD_CEILING} at a time.`);
      const refusals: { reason: string; retried: boolean }[] = [];
      // The counts were measured on this same selection, in order; a stale set is not used.
      const counts = measured?.length === files.length ? measured : null;
      const settled = await runBounded(files, UPLOAD_CEILING, (file) =>
        uploadLegacyDocument(file, false, (reason, retried) => { refusals.push({ reason, retried: Boolean(retried) }); }, counts?.[files.indexOf(file)] ?? null));
      const ids = settled.flatMap((result) => (result.ok && result.value ? [result.value] : []));
      /*
        A file that ends without a document id is offered again from this screen.

        The reason is reported below, deduplicated (twenty files over one ceiling is one fact);
        the files themselves are the half the summary never carried, and the browser still holds
        every one of them. `pendingRetries` returns null when the batch uploaded completely, which
        is also what clears a previous batch's offer.
      */
      const retry = pendingRetries(files, settled, counts);
      setRetryable(retry);
      if (retry) {
        const why = [...new Set(refusals.map((entry) => entry.reason))].join("; ");
        /*
          What actually happened, in the summary's own words.

          A refusal settles on its first attempt; a dropped transfer is retried once, in the open, and
          the transfer reports how many attempts it took. Claiming "nothing was retried automatically"
          for a batch that was would be false, and claiming a retry for a refusal would be worse: the
          reader would wait for an attempt that never comes.
        */
        const retried = refusals.some((entry) => entry.retried);
        const tail = retried ? ", and a dropped transfer is retried once automatically" : ", and nothing was retried automatically";
        setNotice(`${ids.length} of ${files.length} files uploaded. ${retrySentence(retry).replace(/\.$/, "")}${tail}.${why ? ` Why: ${why.replace(/\.$/, "")}.` : ""}`);
      }
      /*
        One uploaded file is a compile.

        This gate compared the uploaded count against two, the last place the old floor
        survived. The route accepts one, the compiler accepts one, and the preflight panel
        offers one -- and then a visitor who dropped a single PDF watched it upload, sanitize
        and read, and nothing happened. No error: the batch simply ended. Judging the set with
        the shared verdict means this path cannot drift from the route again.
      */
      if (judgeCorpusSet(ids.length).ok) await startDurableCompile(ids);
    } finally {
      setBusy(false);
    }
  };

  /*
    Send the files that did not arrive, and only those.

    Nothing is re-read from disk and nothing already stored is touched: `pendingRetries` keeps the
    files without a document id, and this hands exactly those back to the same per-file path. A
    refusal that cannot change (a file over the ceiling) is refused in the same words rather than
    silently retried into a success it cannot have.
  */
  const retryFailedUploads = () => {
    const pending = retryable;
    if (!pending || pending.files.length === 0 || busy) return;
    setRetryable(null);
    void uploadLegacyDocuments(pending.files, pending.measured);
  };

  const uploadDocuments = async (
    files: File[],
    measured = stagedPageCounts,
    triageApproval?: { quote: TriageProcessingQuote },
    approvalLineage = INTAKE_APPROVAL_ROLLOUT_ENABLED,
  ): Promise<true | "stale" | "uncertain" | undefined> => {
    if (files.length === 0) return;
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    // No whole-set approval to create: upload file by file, exactly as main does.
    if (!approvalLineage && !triageApproval) { await uploadLegacyDocuments(files, measured); return; }
    setBusy(true);
    clearSelection();
    try {
      if (files.length > CORPUS_MAX_DOCUMENTS) { setNotice(APPROVAL_FILE_COUNT_REFUSAL); return; }
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) { setNotice("Sign in again before approving this intake. This attempt has not submitted a new processing approval."); return; }
      setNotice(`Hashing all ${files.length} selected files and preparing this processing approval. This preparation step does not upload file bytes.`);
      const manifest = await Promise.all(files.map(async (file, index) => {
        const contentSha256 = `sha256:${bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())))}`;
        const relativePath = (file as WorkspaceUploadFile).tavonelRelativePath || file.webkitRelativePath || file.name;
        const mimeType = resolveUploadMime(file.name, file.type) ?? "";
        const measuredFile = triageApproval ? null : measured?.[index];
        const claimedPages = measuredFile?.pages ?? null;
        const claimedBasis = measuredFile && "basis" in measuredFile ? measuredFile.basis : null;
        return {
          file,
          relativePath,
          contentSha256,
          byteLength: file.size,
          mimeType,
          claimedPages,
          claimedBasis,
          fileKey: await deriveFileKey({ relativePath, contentSha256, byteLength: file.size, mimeType }),
        };
      }));
      if (manifest.some((entry) => !entry.mimeType)) {
        setNotice("A selected file has no supported filename and MIME pairing. This attempt stopped before submitting a new processing approval.");
        return;
      }
      let processingManifest = manifest;
      if (triageApproval) {
        const expectedKeys = triageApproval.quote.files.map((entry) => entry.fileKey);
        if (new Set(expectedKeys).size !== expectedKeys.length) {
          setNotice("The server quote contains duplicate sources. This attempt stopped before submitting a new processing approval.");
          return;
        }
        const expected = new Set(expectedKeys);
        processingManifest = manifest.filter((entry) => expected.has(entry.fileKey));
        if (processingManifest.length !== expectedKeys.length) {
          setNotice("The selected browser files no longer match the server-qualified receipt. Refresh source review before approving.");
          return;
        }
      }
      const localQuote = triageApproval ? null : quoteIntakeManifest(processingManifest.map((entry) => ({
        bytes: entry.byteLength, mimeType: entry.mimeType,
        claimedPages: entry.claimedPages, claimedBasis: entry.claimedBasis,
      })));
      if (localQuote && !localQuote.ok) { setNotice(`This selected set cannot be approved (${localQuote.code}). This attempt stopped before submitting a new processing approval.`); return; }
      const clientManifestDigest = await intakeManifestDigest(processingManifest);
      const pricingFingerprint = await intakePricingFingerprint();
      if (triageApproval && (clientManifestDigest !== triageApproval.quote.clientManifestDigest
        || pricingFingerprint !== triageApproval.quote.pricingFingerprint)) {
        setNotice("The selected source bytes or published pricing changed after the quote. No processing approval was submitted; review and quote again.");
        return "stale";
      }
      const maximumCredits = triageApproval?.quote.quote.maximumCredits
        ?? (localQuote?.ok ? localQuote.quote.maximumCredits : 0);
      const previous = loadIntakeAttempt(window.localStorage);
      const fileKeys = processingManifest.map((entry) => entry.fileKey);
      const lineageMatches = triageApproval
        ? previous?.triageReceiptId === triageApproval.quote.triageReceiptId
        : previous?.triageReceiptId == null;
      if (previous && !lineageMatches && matchReselection(previous, fileKeys).ok) {
        const prior = await reconcilePriorAttemptForNewLineage({ fetch, token: async () => token }, previous.attemptKey);
        if (prior.kind === "safe_to_replace") {
          clearIntakeAttempt(window.localStorage);
        } else {
          setNotice(prior.reason === "unavailable"
            ? "The saved approval status could not be checked. The prior attempt is preserved; retry only after status is available. No new approval was submitted."
            : "A saved approval for these exact source bytes belongs to another receipt or intake path. Reconcile that attempt before creating a new approval; this prevents duplicate reservations or charges.");
          return "uncertain";
        }
      }
      const sameCandidate = !!previous && lineageMatches && matchReselection(previous, fileKeys).ok
        && Date.parse(previous.expiresAt) > Date.now();
      const needsPreviousRead = sameCandidate && previous!.clientManifestDigest === clientManifestDigest
        && previous!.pricingFingerprint === pricingFingerprint;
      const previousRead = needsPreviousRead
        ? await readApprovalStatusResult({ fetch, token: async () => token }, previous!.attemptKey)
        : { kind: "not_found" as const };
      if (previousRead.kind === "unavailable") {
        setNotice("The saved approval status is temporarily unavailable. The attempt is preserved; no duplicate approval was submitted.");
        return "uncertain";
      }
      const previousApproval = previousRead.kind === "found" ? previousRead.approval : null;
      const sameReselection = sameCandidate && previous!.clientManifestDigest === clientManifestDigest
        && previous!.pricingFingerprint === pricingFingerprint
        && shouldReuseAttemptKey(previousApproval);
      const attemptKey = sameReselection && previous!.clientManifestDigest === clientManifestDigest
        && previous!.pricingFingerprint === pricingFingerprint ? previous!.attemptKey : newAttemptKey();
      const pendingRecord: IntakeAttemptRecord = {
        version: 1, attemptKey, approvalId: sameReselection ? previous!.approvalId : crypto.randomUUID(),
        scopeDigest: sameReselection ? previous!.scopeDigest : `sha256:${"0".repeat(64)}`,
        pricingFingerprint, clientManifestDigest, triageReceiptId: triageApproval?.quote.triageReceiptId ?? null,
        aggregateMaximumCredits: maximumCredits,
        expiresAt: sameReselection ? previous!.expiresAt : new Date(Date.now() + 10 * 60_000).toISOString(),
        files: processingManifest.map((entry) => ({
          fileKey: entry.fileKey, relativePath: entry.relativePath, contentSha256: entry.contentSha256,
          byteLength: entry.byteLength, mimeType: entry.mimeType,
          documentId: sameReselection ? previous!.files.find((file) => file.fileKey === entry.fileKey)?.documentId ?? null : null,
          phase: "approved", code: null,
        })),
      };
      // Persist the stable attempt identity before the write. A reload after a lost approval
      // response can reselect, hash and replay this exact manifest under the same attempt key.
      if (!saveIntakeAttempt(window.localStorage, pendingRecord)) {
        setNotice("This browser cannot save the attempt identity. This attempt stopped before submitting a new processing approval.");
        return;
      }
      const approvalBody = {
        attemptKey, clientManifestDigest, pricingFingerprint,
        aggregateMaximumCredits: maximumCredits,
        ...(triageApproval ? { triageReceiptId: triageApproval.quote.triageReceiptId } : {}),
        ...(!triageApproval ? { files: processingManifest.map((entry) => ({
          fileKey: entry.fileKey, contentSha256: entry.contentSha256, byteLength: entry.byteLength,
          mimeType: entry.mimeType, claimedPages: entry.claimedPages, claimedBasis: entry.claimedBasis,
          originalFilename: entry.file.name,
        })) } : {}),
      };
      let approval = sameReselection ? previousApproval : null;
      if (approval && (approval.clientManifestDigest !== clientManifestDigest || approval.pricingFingerprint !== pricingFingerprint
        || approval.triageReceiptId !== (triageApproval?.quote.triageReceiptId ?? null))) {
        setNotice("The saved attempt no longer matches this content or pricing. Review and approve the current selection again.");
        return;
      }
      if (!approval) {
        const submitted = await postApprovalAndReconcile({ fetch, token: async () => token }, attemptKey, approvalBody);
        if (submitted.kind === "approved") approval = submitted.approval;
        else if (submitted.kind === "unavailable") {
          setNotice("Approval status is unavailable after the request. The pending attempt is preserved; retry the same receipt and quote after status can be reconciled.");
          return "uncertain";
        } else if (submitted.kind === "rejected") {
          if (triageApproval && (submitted.code === "INTAKE_PRICE_STALE"
            || submitted.code === "INTAKE_RETRIAGE_REQUIRED" || submitted.code === "INTAKE_TRIAGE_RECEIPT_STALE")) {
            const prior = await readApprovalStatusResult({ fetch, token: async () => token }, attemptKey);
            if (prior.kind === "not_found") {
              clearIntakeAttempt(window.localStorage);
              setNotice("The quote or receipt is stale and no approval was created. Start source review again to get a fresh receipt and quote.");
              return "stale";
            }
            setNotice("The quote or receipt was rejected, but the saved attempt could not be safely cleared. Keep it for reconciliation; do not submit another approval until status is confirmed.");
            return "uncertain";
          }
          /*
            A refused intake says why, and what it did not do (main's guarantee). The refusal came
            before any capability was issued, so no byte of this set moved -- unless triage had
            already sealed it for inspection, the one case that may not say "nothing was uploaded".
          */
          const nothingUploaded = triageApproval ? "" : " Nothing was uploaded.";
          const why = ` Why: ${failureSentence(submitted.code, submitted.status)}${submitted.limit ? ` ${submitted.limit}` : ""}`;
          setNotice(submitted.code === "INTAKE_PRICE_STALE"
            ? `Pricing changed since this estimate. This approval request was rejected.${nothingUploaded} Review the refreshed maximum and approve again.`
            : submitted.code === "INTAKE_APPROVAL_AGGREGATE_MISMATCH"
              ? `The server recalculated this set's maximum as ${formatUsd(typeof submitted.quote?.maximumUsd === "number" ? submitted.quote.maximumUsd : Number.NaN)}. This approval request was rejected.${nothingUploaded} Review and approve the refreshed quote again.`
              : `This approval request for the complete set was rejected. Review the reason and retry the complete set.${nothingUploaded}${why}`);
          return;
        }
      }
      if (!approval || approval.files.length !== processingManifest.length
        || approval.triageReceiptId !== (triageApproval?.quote.triageReceiptId ?? null)) {
        setNotice("Approval result is uncertain. Recover this same attempt after reload; nothing compiles until every member is confirmed.");
        return;
      }
      const record: IntakeAttemptRecord = {
        version: 1, attemptKey, approvalId: approval.approvalId, scopeDigest: approval.scopeDigest,
        pricingFingerprint: approval.pricingFingerprint, clientManifestDigest,
        triageReceiptId: triageApproval?.quote.triageReceiptId ?? null,
        aggregateMaximumCredits: approval.aggregateMaximumCredits, expiresAt: approval.expiresAt,
        files: processingManifest.map((entry) => ({
          fileKey: entry.fileKey, relativePath: entry.relativePath, contentSha256: entry.contentSha256,
          byteLength: entry.byteLength, mimeType: entry.mimeType,
          documentId: approval!.files.find((member) => member.fileKey === entry.fileKey)?.documentId ?? null,
          phase: "approved", code: null,
        })),
      };
      saveIntakeAttempt(window.localStorage, record);
      setNotice(triageApproval
        ? `Approved maximum ${formatUsd(approval.aggregateMaximumCredits / 100)} for ${processingManifest.length} qualified sources. Reusing the server-sealed objects; no second upload is sent.`
        : `Approved maximum ${formatUsd(approval.aggregateMaximumCredits / 100)} for all ${processingManifest.length} files. Uploading the complete set.`);
      const settled = await runBounded(processingManifest, UPLOAD_CEILING, async (entry) => {
        const localId = `approved-${entry.fileKey}`;
        const approvedFile = approval!.files.find((member) => member.fileKey === entry.fileKey);
        if (!approvedFile) return { status: "failed" as const, code: "INTAKE_APPROVAL_FILE_MISSING", documentId: null };
        setUploads((current) => current.some((upload) => upload.localId === localId) ? current : [
          ...current, { localId, filename: entry.relativePath, bytes: entry.byteLength, documentId: null, phase: "issuing", loaded: 0 },
        ]);
        const result = await uploadApprovedMember({
          attempt: { attemptKey, scopeDigest: approval!.scopeDigest, pricingFingerprint,
            triageReceiptId: triageApproval?.quote.triageReceiptId ?? null },
          member: {
            fileKey: entry.fileKey, originalFilename: entry.file.name, contentSha256: entry.contentSha256,
            byteLength: entry.byteLength, mimeType: entry.mimeType,
            approvedPageBasis: approvedFile.pageBasis, approvedMaxPages: approvedFile.approvedMaxPages,
            approvedReservedCredits: approvedFile.approvedReservedCredits,
            approvedMaximumCredits: approvedFile.approvedMaximumCredits,
          },
        }, {
          fetch, token: async () => token,
          put: async (url, contentType) => {
            const outcome = await putWithProgress(url, entry.file, contentType, ({ loaded }) => patchUpload(localId, { loaded })).done;
            return outcome.ok ? { ok: true as const, sourceSha256: outcome.sourceSha256 ?? null }
              : { ok: false as const, reason: outcome.reason, status: outcome.status };
          },
          onPhase: (phase, documentId, code) => {
            const viewPhase = phase === "confirmed" ? "stored" : phase === "uncertain" ? "uncertain" : phase === "failed" ? "failed" : phase === "put_sent" ? "sending" : "issuing";
            patchUpload(localId, { phase: viewPhase, ...(documentId ? { documentId } : {}), ...(code ? { reason: code } : {}) });
            if (documentId) setNames(rememberDocumentName(documentId, entry.relativePath));
          },
        });
        if (result.status !== "confirmed") {
          patchUpload(localId, {
            phase: result.status === "uncertain" ? "uncertain" : "failed",
            ...(result.documentId ? { documentId: result.documentId } : {}),
            reason: result.code,
          });
        }
        const updated = record.files.find((file) => file.fileKey === entry.fileKey);
        if (updated) { updated.phase = result.status === "confirmed" ? "confirmed" : result.status; updated.code = result.status === "confirmed" ? null : result.code; updated.documentId = result.documentId; saveIntakeAttempt(window.localStorage, record); }
        return result;
      });
      settled.forEach((item, index) => {
        if (item.ok) return;
        const entry = processingManifest[index];
        const saved = record.files.find((file) => file.fileKey === entry?.fileKey);
        if (saved) { saved.phase = "uncertain"; saved.code = "CLIENT_REQUEST_INTERRUPTED"; saveIntakeAttempt(window.localStorage, record); }
        if (entry) patchUpload(`approved-${entry.fileKey}`, { phase: "uncertain", reason: "CLIENT_REQUEST_INTERRUPTED" });
      });
      const failedMemberIndex = settled.findIndex((item) => item.ok && item.value.status === "failed");
      if (failedMemberIndex >= 0) {
        const failedEntry = processingManifest[failedMemberIndex]!;
        const cancelled = await cancelFailedIntakeSetMember(
          { attemptKey, scopeDigest: approval.scopeDigest, fileKey: failedEntry.fileKey },
          { fetch, token: async () => token },
        );
        if (cancelled.status !== "cancelled") {
          setNotice("A member failed and whole-set cancellation is not yet confirmed. Reselect the exact same files to reconcile; no partial set will compile.");
          return;
        }
        record.files.forEach((file) => {
          file.phase = "cancelled";
          file.code = cancelled.reconciliationRequired ? "BILLING_RECONCILIATION_REQUIRED" : "DEPENDENT_MEMBER_FAILED";
        });
        saveIntakeAttempt(window.localStorage, record);
        processingManifest.forEach((entry) => patchUpload(`approved-${entry.fileKey}`, {
          phase: "failed", reason: "DEPENDENT_MEMBER_FAILED",
        }));
        setNotice(cancelled.reconciliationRequired
          ? "The approved set was cancelled and safe active holds were returned. A reservation needs billing reconciliation; the set cannot compile or retry until that is resolved."
          : "One member failed. The approved set was cancelled, safe active holds were returned, and any completed charges were preserved; approve a fresh complete set to retry.");
        return;
      }
      const complete = settled.length === processingManifest.length && settled.every((item) => item.ok && item.value.status === "confirmed");
      if (!complete) {
        const uncertain = settled.some((item) => item.ok && item.value.status === "uncertain");
        setNotice(uncertain
          ? "Intake outcome is uncertain. Reselect the exact same files to recover status. No partial set will compile."
          : "At least one approved file failed. No reduced corpus was compiled; resolve the failed member and approve a new complete set.");
        return;
      }
      const final = await readApprovalStatus({ fetch, token: async () => token }, attemptKey);
      const ids = approvedCompilableDocumentIds(final, fileKeys);
      if (!ids || ids.length !== processingManifest.length || !judgeCorpusSet(ids.length).ok) {
        setNotice("The server has not confirmed the complete approved set. Nothing was compiled.");
        return;
      }
      await startDurableCompile(ids);
      return true;
    } catch {
      setNotice("Intake stopped before a verified complete result. Re-select the exact same files to recover the server's attempt status; nothing compiles while status is uncertain.");
    } finally {
      setBusy(false);
    }
  };

  const stageWorkspaceFiles = async (files: File[]) => {
    if (files.length === 0 || busy) return;
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    // Pages spent since the workspace opened are read again before this selection is judged.
    if (accessSource === "trial") refreshAccess();
    // Invalidate triage state as soon as a new selection starts preparing.
    setStagedSelection(null);
    setSkippedFiles([]);
    setStagedSelectionRevision(crypto.randomUUID());
    // A prior selection's measurements cannot price this newly chosen file set.
    setMeasuredByFile(new Map());
    // Nor can its failures be retried: the person chose a different set.
    setRetryable(null);
    setInventoryAnnouncement("");
    expanderRef.current ??= createArchiveExpander();
    stagingAbortRef.current?.abort();
    const controller = new AbortController();
    stagingAbortRef.current = controller;
    try {
      const prepared = await prepareWorkspaceSelection(files, {
        expander: expanderRef.current,
        signal: controller.signal,
        onArchiveProgress: (archive, done, total) => setStaging({ archive, done, total }),
      });
      if (controller.signal.aborted) return;
      if (prepared.files.length === 0) {
        setStagedSelection(prepared);
        setStagedSelectionRevision(crypto.randomUUID());
        setNotice(`${noSupportedFilesSentence(prepared.unsupported)} ${INTAKE_APPROVAL_ROLLOUT_ENABLED
          ? "File selection does not upload bytes or authorize processing."
          : "Nothing was uploaded or processed."}`);
        return;
      }
      setStagedSelection(prepared);
      setStagedSelectionRevision(crypto.randomUUID());
      setNotice(INTAKE_APPROVAL_ROLLOUT_ENABLED
        ? `${prepared.files.length} supported file${prepared.files.length === 1 ? "" : "s"} selected for source review. Upload checks and full processing require separate approvals.`
        : `${prepared.files.length} supported file${prepared.files.length === 1 ? "" : "s"} ready for preflight. Nothing has been uploaded or processed yet.`);
    } catch (error) {
      if (controller.signal.aborted) return;
      setStagedSelection(null);
      setStagedSelectionRevision("");
      const reason = error instanceof Error ? error.message : "INVALID_SELECTION";
      // Cancelling is something the visitor did, not something that went wrong.
      setNotice(reason === "ARCHIVE_CANCELLED" || reason === "SELECTION_CANCELLED"
        ? INTAKE_APPROVAL_ROLLOUT_ENABLED ? "File selection cancelled. Selection does not upload bytes or authorize processing." : "Selection cancelled. Nothing was uploaded."
        : INTAKE_APPROVAL_ROLLOUT_ENABLED ? `File selection was blocked (${reason}). Selection does not upload bytes or authorize processing.` : `Preflight blocked this selection (${reason}). Nothing was uploaded.`);
    } finally {
      if (stagingAbortRef.current === controller) {
        setStaging(null);
        if (fileRef.current) fileRef.current.value = "";
        if (folderRef.current) folderRef.current.value = "";
      }
    }
  };

  const stagedEstimates = stagedSelection?.files.map((entry, index) => {
    const measured = stagedPageCounts?.[index];
    return estimateBillablePages({
      bytes: entry.file.size,
      mimeType: entry.file.type,
      declaredPages: measured?.pages ?? null,
      // Carried through, not flattened: a PDF page tree and a Word file's saved metadata are
      // not the same kind of fact, and only one of them may be called verified.
      declaredBasis: measured && "basis" in measured ? measured.basis : null,
    });
  }) ?? [];
  /*
    Files with a page count, and files that do not have one yet, kept apart.

    They used to be one list, because every file had a number: anything the format did not state
    was quoted from its size. Nothing is quoted from its size any more, so a staged selection now
    splits -- what is counted goes into the total the customer authorises against, and what is
    not counted is named underneath with the reason. Folding the second group in as zero would be
    the old bug upside down: a total that looks complete and is not.
  */
  const stagedCounted = stagedEstimates.filter((estimate): estimate is PageEstimate => estimate !== null);
  const stagedUncounted = stagedEstimates.length - stagedCounted.length;
  // Files with an available page estimate only. Unknown files remain in the quote's maximum.
  const stagedPages = stagedCounted.reduce((total, estimate) => total + estimate.pages, 0);
  const stagedManifestQuote = INTAKE_APPROVAL_ROLLOUT_ENABLED && stagedSelection && stagedPageCounts?.length === stagedSelection.files.length
    ? quoteIntakeManifest(stagedSelection.files.map((entry, index) => ({
      bytes: entry.file.size,
      mimeType: entry.file.type || "application/octet-stream",
      claimedPages: stagedPageCounts[index]?.pages ?? null,
      claimedBasis: stagedPageCounts[index] && "basis" in stagedPageCounts[index] ? stagedPageCounts[index].basis : null,
    })))
    : null;
  const stagedQuote: { estimatedUsd: number; maximumUsd: number } | null = INTAKE_APPROVAL_ROLLOUT_ENABLED
    ? stagedManifestQuote?.ok ? stagedManifestQuote.quote : null
    : quoteCompilePages(stagedPages);
  /*
    Audit D10. The counts above say how many files there are; this says what each one loses.

    Accepting a file and preserving what is inside it are different claims, and this panel only
    ever made the first -- so someone who staged a spreadsheet, read "1 file staged" and an
    estimate had been told something true that reads as something false. Every field is a lookup
    in the same `shared/capabilityManifest.ts` row that /sources prints, so the two surfaces
    cannot drift. Nothing here opens the file and it must not start: the report is worth having
    precisely because it arrives before the upload is spent. The MIME and the size are the
    browser's own, so every staged file is reported on rather than a subset.
  */
  const stagedPreflight = buildPreflightSummary(
    stagedSelection?.files.map((entry) => ({
      fileName: entry.file.name,
      mime: entry.file.type || null,
      bytes: entry.file.size,
    })) ?? [],
  );
  /*
    INTAKE-1: one plain verdict per chosen file, decided before any byte is sent.

    Built from what this page already holds -- size, the type the upload will declare, and the page
    count the browser read out of the file (`stagedPageCounts`) -- through the same planner the
    splitter will use. A file the planner refuses HOLDS the upload: it is not sent and not dropped,
    the person removes it or skips it, and a skipped file stays on the list. Pages are counted here
    only where the format states them; the rest say they are checked after upload.
  */
  const stagedInventory = buildIntakeInventory(
    stagedSelection?.files.map((entry) => ({
      id: entry.relativePath,
      name: entry.relativePath,
      mime: resolveUploadMime(entry.file.name, entry.file.type),
      bytes: entry.file.size,
      // Per file, by identity: a file not yet measured says "checking", never another file's count.
      measured: measuredByFile.get(entry.file),
    })) ?? [],
    { skipped: skippedFiles, excluded: stagedSelection?.unsupported ?? [] },
  );
  const inventoryHoldSentence = holdSentenceFor(stagedInventory.summary);
  // Held while any file has no page count yet, as well as while a file needs a decision.
  const uploadHold = uploadHoldReason(stagedPageCounts, stagedInventory.summary);
  /** Take chosen files out of the upload by position. `skip` keeps them listed as skipped; otherwise they are removed. */
  const takeOutOfSelection = (positions: ReadonlySet<number>, skip: boolean) => {
    if (!stagedSelection || positions.size === 0) return;
    if (skip) {
      setSkippedFiles((current) => [
        ...current,
        ...stagedInventory.rows.filter((_, index) => positions.has(index)).map(({ id, name, sentence }) => ({ id, name, sentence })),
      ]);
    }
    const remaining = stagedSelection.files.filter((_, index) => !positions.has(index));
    focusAfterTakeRef.current = { index: skip ? null : Math.min(...positions) };
    const left = `${remaining.length} file${remaining.length === 1 ? "" : "s"} left in the list.`;
    setInventoryAnnouncement(skip
      ? `${positions.size} file${positions.size === 1 ? "" : "s"} skipped, not uploaded. ${left}`
      : `${stagedInventory.rows[Math.min(...positions)]?.name ?? "File"} removed. ${left}`);
    setStagedSelection({ ...stagedSelection, files: remaining });
    setStagedSelectionRevision(crypto.randomUUID());
  };
  /*
    The counted set is as strong as its weakest counted file. One Word file drags the label to
    "declared", because the total the customer authorises against is then partly a number Word
    wrote rather than one anything counted. Files with no count at all are not in this set: they
    are not a weaker version of the total, they are outside it.
  */
  const stagedConfidence: PageEstimateConfidence = weakestConfidence(
    stagedCounted.map((estimate) => estimate.confidence),
  );
  /*
    Spreadsheets, named rather than folded into the estimate.

    A sheet is not a page and a print area is not a page. What a spreadsheet is billed in is now
    settled -- the pages of the sanitized PDF it is converted to -- and that number does not
    exist until the conversion has run. So the panel says that, before they press Compile,
    instead of quoting the file's size as if it were a page count.
  */
  const stagedSpreadsheets = stagedPageCounts?.filter((entry) => entry.pages === null
    && entry.reason === "SPREADSHEET_COUNTED_AFTER_CONVERSION").length ?? 0;

  /*
    Read the page counts out of the files themselves.

    A quote derived from file size is an invented number, and it is no longer produced anywhere:
    a 40MB scan and a 40MB text-layer report are not the same purchase and must not carry the
    same quote. This runs once per staged selection, off the render path, bounded so a 128-file
    folder does not lock the tab, and it abandons its result if the selection changed underneath
    it.

    Formats that do not state a page count -- ODT, plain text, and spreadsheets, counted on the
    sanitized PDF after conversion -- come back with a reason and no number. They are not guessed
    at, and nothing downstream fills the gap in.
  */
  useEffect(() => {
    if (!stagedSelection) {
      if (measuredByFile.size > 0) setMeasuredByFile(new Map());
      return;
    }
    // Only files with no count yet: a removal re-reads nothing.
    const pending = unmeasured(stagedSelection.files.map((entry) => entry.file), measuredByFile);
    if (pending.length === 0) return;
    const entries = stagedSelection.files.filter((entry) => pending.includes(entry.file));
    let current = true;
    void (async () => {
      const measured = await measureSelection(entries.map((entry) => ({
        mimeType: entry.file.type,
        name: entry.relativePath,
        size: entry.file.size,
        bytes: async () => new Uint8Array(await entry.file.arrayBuffer()),
      })));
      if (!current) return;
      setMeasuredByFile((previous) => {
        const next = new Map(previous);
        entries.forEach((entry, index) => next.set(entry.file, measured[index] as PageCountResult));
        return next;
      });
    })();
    return () => { current = false; };
  }, [stagedSelection, measuredByFile]);

  useEffect(() => {
    const request = focusAfterTakeRef.current;
    if (!request) return;
    focusAfterTakeRef.current = null;
    const rows = inventoryListRef.current?.querySelectorAll<HTMLLIElement>("li");
    const row = request.index !== null && rows && rows.length > 0 ? rows[Math.min(request.index, rows.length - 1)] : undefined;
    (row?.querySelector<HTMLElement>("button") ?? row ?? inventoryHeadingRef.current)?.focus();
  }, [stagedSelection]);

  /*
    The compile ceiling is enforced here, before a byte is uploaded.

    Intake structurally accepts up to 128 files so that a folder or an archive can be inspected
    whole, and the unsupported ones are filtered out before this point. But the compile ceiling
    was only checked at the end, so a visitor could drop thirteen files, authorise a quote,
    watch every one of them upload, sanitize and get read -- and be refused at the last step,
    having spent the processing. The masterplan names that exact state as forbidden.

    So the verdict is computed on the supported set and gates the Compile button. The selection
    stays on screen with the reason, because silently discarding files someone chose is its own
    kind of lie.
  */
  const navigateSurface = useCallback((next: WorkspaceSurface) => {
    setSurface(next);
    setTab(SURFACE_TO_TAB[next]);
    const url = new URL(window.location.href);
    url.pathname = next === "home" ? "/workspace" : `/workspace/${next}`;
    url.searchParams.delete("tab");
    // A canonical section URL carries its view in `?view=`; a surface change must not leave the old one behind.
    url.searchParams.delete("view");
    if (collectionResult) {
      url.searchParams.set("collection", collectionResult.collectionId);
      url.searchParams.set("manifest", collectionResult.manifestDigest);
    }
    window.history.pushState(null, "", url.toString());
    /*
      Every surface now starts with its own content under the state hero, so a change of
      surface is a change of page and starts at the top. The old anchor map scrolled past the
      blocks Home and Knowledge used to share; two of its targets pointed at ids that did not
      exist, so Changes and Activity silently did nothing.
    */
    window.scrollTo({ top: 0 });
  }, [collectionResult]);

  const corpusVerdict = judgeCorpusSet(stagedSelection?.files.length ?? 0);
  // WO-FIRST5-P1 (#6): a free evaluation is also judged against its own allowance, before a byte is uploaded.
  const trialSelectionRefusal = accessSource === "trial" && trialLimits
    ? judgeTrialSelection(trialLimits, stagedSelection?.files.length ?? 0, stagedPages)
    : null;
  // INTAKE-1: a file the inventory refused holds the upload as firmly as the evaluation's allowance does.
  const selectionRefusal = trialSelectionRefusal ?? inventoryHoldSentence;
  const stagedVerdict = corpusVerdict.ok && selectionRefusal ? { ok: false as const, message: selectionRefusal } : corpusVerdict;
  // For a free evaluation the drop and the preflight state its allowance, not the corpus ceiling it can never use.
  const intakeLimits = accessSource === "trial" && trialLimits ? trialAllowanceLine(trialLimits) : compileLimits;

  // `approvalLineage` is the server's answer to the triage availability check (stage route).
  const startStagedCompile = async (approvalLineage = INTAKE_APPROVAL_ROLLOUT_ENABLED) => {
    if (!stagedSelection?.files.length) return;
    if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
    // The button is already disabled for this, but the guard is what makes it a contract
    // rather than a styling choice: nothing uploads a set the compile step will refuse.
    const verdict = judgeCorpusSet(stagedSelection.files.length);
    if (!verdict.ok) { setNotice(verdict.message); return; }
    // WO-FIRST5-P1 (#6): nor a set past a free evaluation's allowance, which the upload would refuse file by file.
    if (selectionRefusal) { setNotice(selectionRefusal); return; }
    // A page count that is not in yet is not assumed: nothing uploads until every file has its own.
    if (uploadHold) { setNotice(uploadHold); return; }
    const files = stagedSelection.files.map((entry) => entry.file);
    // The counts the accepted quote was formed from. Clearing the selection resets the state.
    const counts = stagedPageCounts;
    setStagedSelection(null);
    setStagedSelectionRevision("");

    /*
      Make the product experience match the promise the visitor just saw on the landing page.

      The public compile film is only a preview; this surface is the real thing. Move into Sources
      before bytes start travelling so the customer watches their own files enter the live compile
      view instead of remaining on Home with a changing status sentence. `CompileStage` is fed by
      pipeline rows, streamed OCR observations and the persisted World model, so this transition
      does not substitute a fixture or a timed animation for actual execution.

      Keep this local to the staged-file path. Resuming an existing durable job must not steal the
      operator's current surface, and proof-mode helpers intentionally retain their existing flow.
    */
    navigateSurface("sources");

    await uploadDocuments(files, counts, undefined, approvalLineage);
  };

  const startTriageCompile = async (quote: TriageProcessingQuote): Promise<"completed" | "stale" | "uncertain" | "blocked"> => {
    if (!stagedSelection?.files.length || quote.triageReceiptId === "") return "blocked";
    if (selectionRefusal) { setNotice(selectionRefusal); return "blocked"; }
    if (uploadHold) { setNotice(uploadHold); return "blocked"; }
    const files = stagedSelection.files.map((entry) => entry.file);
    const completed = await uploadDocuments(files, null, { quote });
    if (completed === true) {
      setStagedSelection(null);
      setStagedSelectionRevision("");
      navigateSurface("sources");
      return "completed";
    }
    if (completed === "stale" || completed === "uncertain") return completed;
    return "blocked";
  };

  const uploadPublicProof = async () => {
    setBusy(true);
    setNotice("Loading the public Foundation OCR proof PDF in this browser…");
    try {
      const response = await fetch(FOUNDATION_PROOF_PDF_URL, { cache: "no-store" });
      if (!response.ok) {
        setNotice(`Public proof PDF fetch failed (${response.status}). Nothing entered quarantine.`);
        return;
      }
      const bytes = await response.arrayBuffer();
      const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      if (digest !== FOUNDATION_PROOF_PDF_SHA256) {
        setNotice("Public proof PDF digest did not match. Nothing entered quarantine.");
        return;
      }
      const proofFile = new File([bytes], "w3c-dummy.pdf", { type: "application/pdf" });
      // main's proof path: one file, its own reservation, no compile.
      if (!INTAKE_APPROVAL_ROLLOUT_ENABLED) { await uploadLegacyDocument(proofFile); return; }
      const quote = quoteIntakeManifest([{ bytes: proofFile.size, mimeType: proofFile.type, claimedPages: null, claimedBasis: null }]);
      if (!quote.ok || !(await confirmInPage(`Approve a maximum of ${formatUsd(quote.quote.maximumUsd)} for this public proof PDF?`, `Approve up to ${formatUsd(quote.quote.maximumUsd)}`))) return;
      await uploadDocuments([proofFile], null);
    } catch {
      setNotice("Public proof PDF could not be prepared. Nothing entered quarantine.");
    } finally {
      setBusy(false);
    }
  };

  const uploadPublicCollectionProof = async () => {
    setBusy(true);
    clearSelection();
    setNotice("Preparing three digest-pinned public DART report pages in this browser…");
    try {
      const files: File[] = [];
      for (const proof of FOUNDATION_COLLECTION_PROOF) {
        const response = await fetch(proof.url, { cache: "no-store" });
        if (!response.ok) {
          setNotice(`Collection proof source failed (${response.status}). Nothing else was uploaded.`);
          return;
        }
        const bytes = await response.arrayBuffer();
        const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
        if (digest !== proof.sha256) {
          setNotice(`Collection proof digest mismatch for ${proof.filename}. Nothing else was uploaded.`);
          return;
        }
        files.push(new File([bytes], proof.filename, { type: "application/pdf" }));
      }
      const quote = quoteIntakeManifest(files.map((file) => ({
        bytes: file.size, mimeType: file.type || "application/pdf", claimedPages: null, claimedBasis: null,
      })));
      // The cost-approval prompt belongs to the approval lineage; switch off is main's direct upload.
      if (INTAKE_APPROVAL_ROLLOUT_ENABLED && (!quote.ok || !(await confirmInPage(`Approve a maximum of ${formatUsd(quote.quote.maximumUsd)} for all ${files.length} public proof files?`, `Approve up to ${formatUsd(quote.quote.maximumUsd)}`)))) return;
      await uploadDocuments(files, null);
    } catch {
      setNotice("The public collection proof could not be prepared. Nothing was activated.");
    } finally {
      setBusy(false);
    }
  };

  const verifyLatestCandidates = async () => {
    const target = documents?.find((document) => document.hasOcrJson && document.ocrJsonKey && document.sanitizedKey);
    if (!target) {
      setNotice("No OCR candidates JSON is available yet. Refresh Documents after processing completes.");
      return;
    }
    const client = getSupabaseBrowserClient();
    const { data } = client ? await client.auth.getSession() : { data: { session: null } };
    const token = data.session?.access_token;
    if (!token) {
      setNotice("Sign in with Google first.");
      return;
    }
    const response = await fetch(`/api/documents/${target.documentId}/candidates`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const json = await response.json() as {
      code?: string;
      candidatePromotion?: boolean;
      candidates?: { status?: unknown; text?: unknown; pageCount?: unknown; inputSha256?: unknown; sourceImmutableKey?: unknown };
    };
    const candidates = json.candidates;
    if (!response.ok || candidates?.status !== "ok" || typeof candidates.text !== "string" || typeof candidates.pageCount !== "number") {
      setNotice(`OCR candidates JSON verification failed. ${failureSentence(json.code, response.status)}`);
      return;
    }
    const versionKey = target.versionKey.toLowerCase();
    const digestMatches = candidates.inputSha256 === `sha256:${versionKey}`;
    const keyMatches = candidates.sourceImmutableKey === target.sanitizedKey;
    setNotice(
      `OCR JSON verified for ${displayName(target.documentId, names)}: ${candidates.pageCount} page(s), ${candidates.text.length} text characters, digest ${digestMatches ? "matched" : "mismatched"}, immutable key ${keyMatches ? "matched" : "mismatched"}, candidatePromotion=${json.candidatePromotion === false ? "false" : "invalid"}.`,
    );
  };

  const navigateSettings = (panel: "usage" | "trust") => {
    setSurface("settings");
    setTab(panel === "trust" ? "integrity" : "billing");
    const url = new URL(window.location.href);
    url.pathname = `/workspace/settings/${panel}`;
    url.searchParams.delete("tab");
    url.searchParams.delete("view");
    window.history.pushState(null, "", url.toString());
  };

  /*
    What the ledger says when a reviewer accepts without writing anything.

    It used to say "Accepted after comparing the compiled result with its exact source region."
    — a specific claim about what the reviewer did, written by the button rather than by them.
    Someone who clicked Accept without opening the page had an assertion filed under their name
    saying they had compared it, which is the one thing an audit record must never do. This
    sentence describes only what is actually known: the action, and where it came from. The
    reviewer's own words go in when they choose to write them.

    Eight characters is the ledger's floor for this column, so the neutral default has to be a
    real sentence rather than an empty string.
  */
  const ACCEPTED_WITHOUT_NOTE = "Accepted in the review interface. No note was given.";

  /*
    The compiled objects this evidence supports, and which of them a reviewer may correct.

    Bound to the selected evidence rather than to the whole World: a correction is made while
    looking at the page region that justifies it, which is the only position from which someone
    can tell whether the compiled label is right.
  */
  const reviewEvidence = worldReadModel?.evidence.find((item) => item.id === reviewEvidenceId) ?? null;
  /* A decision belongs to the evidence it was opened for, so a new selection drops any open draft. */
  const selectReviewEvidence = (evidenceId: string | null) => {
    if (evidenceId === reviewEvidenceId) return;
    setReviewEvidenceId(evidenceId);
    setEvidenceReviewAction(null); setEvidenceReviewReason(""); setPatchObjectId(null); setPatchAfter("");
  };
  const correctableObjects = (worldReadModel?.objects ?? []).filter((object) =>
    (object.type === "Topic" || object.type === "Entity" || object.type === "Claim")
    && reviewEvidence !== null
    && object.evidenceRefs.includes(reviewEvidence.id));
  const patchTarget = correctableObjects.find((object) => object.id === patchObjectId) ?? null;

  const recordEvidenceReview = async (
    action: "accept" | "edit" | "reject",
    reason: string,
    patch?: { objectId: string; before: string; after: string },
  ) => {
    const evidence = reviewEvidence;
    if (!collectionResult || !evidence || reason.trim().length < 8) return;
    if (worldReadModel?.world.id !== collectionResult.collectionId || worldReadModel.world.manifestDigest !== collectionResult.manifestDigest) {
      setNotice("Read this exact revision and its source-bound evidence before recording a decision."); return;
    }
    const selectionSequence = candidateLoadSequence.current;
    setEvidenceReviewBusy(true);
    try {
      const token = await getAuthToken();
      if (!token) { setNotice("Sign in before recording a review decision."); return; }
      if (selectionSequence !== candidateLoadSequence.current) return;
      const response = await fetch("/api/v1/reviews", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          collectionId: collectionResult.collectionId,
          manifestDigest: collectionResult.manifestDigest,
          evidenceId: evidence.id,
          action,
          reason: reason.trim(),
          ...(patch ? { patch } : {}),
        }),
      });
      const body = await response.json().catch(() => ({})) as { code?: string; resultingManifestDigest?: string };
      if (!response.ok) {
        setNotice(body.code === "PATCH_BEFORE_MISMATCH"
          ? "That value has already been corrected by someone else. Reload the World and look again."
          : `Review decision could not be recorded. ${failureSentence(body.code, response.status)}`);
        return;
      }
      if (selectionSequence !== candidateLoadSequence.current) {
        setNotice("The decision was recorded for the previously selected revision. Your current selection is retained; return to that revision to inspect the record.");
        return;
      }
      const clearReviewInput = () => {
        setEvidenceReviewAction(null);
        setEvidenceReviewReason("");
        setPatchObjectId(null);
        setPatchAfter("");
      };
      if (body.resultingManifestDigest) {
        /*
          A correction produced a new candidate, so move to it.

          The reviewed one is untouched and still readable at its own digest -- object storage
          is immutable artifact truth, and a patch writes a second artifact rather than
          replacing the first.
        */
        const loaded = await loadCollectionCandidate(collectionResult.collectionId, body.resultingManifestDigest);
        if (!loaded) { setNotice("The correction was recorded, but its resulting revision could not be verified. Reload before reviewing it; your input is kept."); return; }
        const url = new URL(window.location.href);
        url.searchParams.set("collection", collectionResult.collectionId);
        url.searchParams.set("manifest", body.resultingManifestDigest);
        window.history.pushState(null, "", url);
        clearReviewInput();
        setNotice(`Corrected. A new candidate was compiled at ${body.resultingManifestDigest.slice(0, 19)}… and the change was recorded against the evidence it was reviewed under. The previous candidate is unchanged.`);
        return;
      }
      setReviewLedgerEpoch(epoch => epoch + 1);
      clearReviewInput();
      setNotice(`${action === "accept" ? "Accepted" : action === "edit" ? "Change requested" : "Rejected"}. The evidence-bound human decision was recorded.`);
    } catch {
      setNotice("The review response could not be confirmed. Your input is kept. Check the review record before submitting again; the server may have recorded the decision.");
    } finally {
      setEvidenceReviewBusy(false);
    }
  };

  const promoteCandidate = async () => {
    if (!collectionResult || reviewReason.trim().length < 8) return;
    if (!worldReadModel || worldReadModel.world.id !== collectionResult.collectionId || worldReadModel.world.manifestDigest !== collectionResult.manifestDigest || worldReadModel.evidence.length === 0) {
      setNotice("Read this exact revision and its source-bound evidence before activation. Reload to recheck access."); return;
    }
    if (
      activationClosed ||
      collectionResult.coreExecution?.runtime !== "tavonel-python-core-v2" ||
      !collectionResult.coreExecution.worldStateId
    ) {
      setNotice("Only a Python Core v2 candidate with a bound world state, and with every review reason decided, can be activated.");
      return;
    }
    if (!(await confirmInPage("Activate this exact immutable candidate as the collection's current world? This records your review reason and does not alter candidate bytes.", "Activate this candidate"))) return;
    setWorldBusy(true);
    try {
      const token = await getAuthToken();
      if (!token) {
        setNotice("Sign in with Google before activating a reviewed candidate.");
        return;
      }
      const response = await fetch(`/api/collections/${collectionResult.collectionId}/promote`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          manifestDigest: collectionResult.manifestDigest,
          expectedCurrentManifest: activeWorld?.manifestDigest ?? null,
          expectedCurrentRevision: activeWorld?.revision ?? 0,
          reason: reviewReason.trim(),
        }),
      });
      const json = await response.json() as { code?: string };
      if (!response.ok) {
        setNotice(`Activation failed. ${failureSentence(json.code, response.status)} The active World is unchanged.`);
        if (response.status === 409) await loadWorldState(collectionResult.collectionId, token);
        return;
      }
      await loadWorldState(collectionResult.collectionId, token);
      trackFunnel("workspace_world_activated");
      setReviewReason("");
      setNotice("Human review recorded. This revision is now the active World.");
    } catch {
      setNotice("The activation response could not be confirmed. Your review reason is kept. Reload the World state before trying again; the active pointer may have changed.");
    } finally {
      setWorldBusy(false);
    }
  };

  const rollbackWorld = async (targetManifestDigest: string) => {
    if (!collectionResult || !activeWorld || rollbackReason.trim().length < 8) return;
    if (!(await confirmInPage(`Roll the active pointer back to ${targetManifestDigest}? No package bytes will be deleted or rewritten.`, "Roll back the active pointer"))) return;
    setWorldBusy(true);
    try {
      const token = await getAuthToken();
      if (!token) {
        setNotice("Sign in with Google before rolling back a world.");
        return;
      }
      const response = await fetch(`/api/collections/${collectionResult.collectionId}/world/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          targetManifestDigest,
          expectedCurrentManifest: activeWorld.manifestDigest,
          expectedCurrentRevision: activeWorld.revision,
          reason: rollbackReason.trim(),
        }),
      });
      const json = await response.json() as { code?: string };
      if (!response.ok) {
        setNotice(`World rollback failed. ${failureSentence(json.code, response.status)} The active pointer is unchanged.`);
        if (response.status === 409) await loadWorldState(collectionResult.collectionId, token);
        return;
      }
      await loadWorldState(collectionResult.collectionId, token);
      setRollbackReason("");
      setNotice(`Rollback recorded. ${targetManifestDigest} is active again; all immutable versions and the audit event remain retained.`);
    } catch {
      setNotice("The rollback response could not be confirmed. Your reason is kept. Reload the World state before trying again; the active pointer may have changed.");
    } finally {
      setWorldBusy(false);
    }
  };

  const askActiveWorld = async () => {
    if (!collectionResult || !activeWorld || askQuestion.trim().length < 3) return;
    setAskBusy(true);
    setAskResult(null);
    setAskEvidenceId(undefined);
    try {
      const token = await getAuthToken();
      if (!token) {
        setNotice("Sign in with Google before asking the active world.");
        return;
      }
      const response = await fetch(`/api/collections/${collectionResult.collectionId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ question: askQuestion.trim() }),
      });
      const json = await response.json() as GroundedAnswer & { code?: string };
      if (!response.ok || (json.status !== "grounded" && json.status !== "abstained")) {
        setNotice(`Grounded Ask failed. ${failureSentence(json.code, response.status)} No answer was inferred.`);
        return;
      }
      setAskResult(json);
      // `json.status` is the enumerated outcome. `askQuestion` is a user string and never leaves.
      trackFunnelOnce("workspace_first_ask", { status: json.status });
      setNotice(json.status === "grounded"
        ? `Answer returned from ${json.citations.length} exact source region(s) in active revision ${activeWorld.revision}.`
        : askAbstentionCopy(json.reason, pageLocale()).notice);
    } catch {
      setNotice("The answer response could not be read. Your question is kept. No answer is shown; retry when the connection is available.");
    } finally {
      setAskBusy(false);
    }
  };

  if (session !== "signed-in") {
    // No shell, no tabs, no numbers. Anything drawn here would be describing a workspace this
    // visitor has not been shown to own.
    return (
      <main id="main" className="auth" tabIndex={-1}>
        <header>
          <Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link>
        </header>
        <div className="auth-body">
          <div className="auth-card">
            <h1>{session === "checking" ? "Checking your session." : "Sign-in required."}</h1>
            <p className="lead" role="status">
              {session === "checking"
                ? "Reading the session for this browser. Your workspace opens on its own if one is active."
                : "This workspace is tenant-scoped and opens only for a signed-in account. Taking you to sign-in."}
            </p>
            {session === "anonymous" ? (
              <div className="auth-actions">
                <Link className="btn" href="/login">Go to sign-in</Link>
                <Link className="btn ghost" href="/">Back to the site</Link>
              </div>
            ) : null}
          </div>
        </div>
      </main>
    );
  }

  /*
    "Ready for compilation" is a resting state, not a running one.

    `compileStage` marks the fourth stage `active` for every source that finished reading and has
    not been compiled yet, so counting all four stages made a workspace of ready sources report
    itself as "N sources are becoming a world" forever, with "Inspect current run" pointing at no
    run. Only the transfer, sanitize and read stages are things actually in flight; a compile that
    is genuinely running arrives as `compileJob`.
  */
  const activePipelineCount = pipelineRows.filter((row) => row.stages.slice(0, 3).some((stage) => stage.state === "active")).length;
  /*
    A compile that is running on the server is activity too. After a reload the pipeline rows
    are at rest (their OCR finished long ago) while the job itself is still `reading` or
    `structuring`; without this the hero said "2 sources are ready to compile" above a panel
    that said the compile was running.
  */
  const compileRunning = Boolean(compileJob && !isCompileJobResting(compileJob.state));
  const activityCount = activePipelineCount || (compileRunning ? Math.max(1, compileJob?.documentsTotal ?? 1) : 0) || (busy ? 1 : 0);
  const candidateReady = Boolean(collectionResult?.coreExecution);
  /*
    D-06. True while the answer to "what became of the latest compile" is still on its way: the first
    reads have not finished, the compile-job list has not answered, a finished run's result is still
    being followed, or a candidate is mid-read. Home waits on this rather than answering from a partial
    picture that the next response contradicts.
  */
  const resultPending =
    !workspaceStartupReady ||
    !(jobsRead || compileJob !== null) ||
    (compileJob !== null && (compileJob.state === "ready" || compileJob.state === "review_required") && !jobsFollowed.includes(compileJob.jobId)) ||
    (candidateReads > 0 && collectionResult === null);
  const candidateNeedsDecision = Boolean(
    collectionResult?.coreExecution && activeWorld?.manifestDigest !== collectionResult.manifestDigest,
  );
  const documentCount = documents?.length ?? 0;
  /*
    B4. Home and the Knowledge census read one tally. A source already in a compile is ready AND compiled,
    on both screens; counting documents with a read result here and the census there split 137 from 136.
    With no census (rows that fit no state, or a sum that does not add up) the old count stands.
  */
  const sourceTally = (() => {
    const census = censusFor(pipelineRows, {
      compiledWorldActive: Boolean(activeWorld && collectionResult && activeWorld.manifestDigest === collectionResult.manifestDigest),
      blocked: compileJob?.blocked,
      blockedResolution: compileJob?.blockedResolution ?? null,
    });
    return census ? tallyCensus(census) : null;
  })();
  const readyDocumentCount = sourceTally ? sourceTally.ready : documents?.filter((document) => document.hasOcrJson).length ?? 0;
  /* Which board rows may be ticked for the next candidate: a source that has been read. The
     board owns the list; this owns the eligibility, from the same document read. */
  const compilableDocumentIds = documents?.filter((document) => document.hasOcrJson).map((document) => document.documentId) ?? [];
  const operatorReviewCount = documents?.filter((document) => document.processingState === "operator_review").length ?? 0;
  /* Held at reading and not in the compile on screen: the part of Home's count the Review queue does not list. Unknown without the compile's document set. */
  const heldOutsideCompile = compileRecord?.documentIds
    ? (documents ?? []).filter((document) => document.processingState === "operator_review" && !compileRecord.documentIds.includes(document.documentId)).length
    : 0;
  /* `activationClosed` is decided once, above, by evaluateActivationGate (lib/review-clearance.ts): the promote route's own function. */
  const collectionReviewRequired = Boolean(
    collectionResult?.coreExecution?.status === "review_required" ||
    collectionResult?.validation.status === "review_required" ||
    (collectionResult?.reviewReasons?.length ?? 0) > 0,
  );
  /*
    Everything the per-document breakdown is derived from, gathered in one place.

    `compileRecord === null` is passed through as a null document set rather than as an empty
    array: the queue treats the two differently and says which one it got.
  */
  const reviewQueueInput: ReviewQueueInput = {
    documentIds: compileRecord?.documentIds ?? null,
    blocked: compileRecord?.blocked ?? [],
    compileSettledAt: compileRecord?.settledAt ?? null,
    documents: (documents ?? []).map((document) => ({
      documentId: document.documentId,
      hasOcrJson: document.hasOcrJson,
      processingState: document.processingState,
      ocrReviewReasonCode: document.ocrReviewReasonCode,
    })),
    reviewReasons: collectionResult?.reviewReasons ?? [],
    evidence: (worldReadModel?.evidence ?? []).map((item) => ({ id: item.id, sourceId: item.sourceId })),
    evidenceRead,
    ...reviewQueueDecisionInput(reviewLedger),
    names,
  };
  /* Review R3 (MAJOR-3): the count the top bar and Home print is the list the Review queue prints, one set. */
  const reviewCount = reviewReasonsShown(buildReviewQueue(reviewQueueInput)).length;
  /*
    One derivation, in `lib/workspace-onboarding.ts`, for what state this workspace is in.

    Everything below reads from it: the state hero, the next action, the needs-attention queue,
    the getting-started rows and whether intake is the first-run hero or a compact bar. The
    ladders it replaced each treated `documents === null` as zero sources, which is what made
    the first paint claim an empty workspace and then collapse (§13.4).
  */
  const workspaceStateInput: WorkspaceStateInput = {
    customerDataAccess,
    inventoryState: documentInventoryState,
    inventoryRefusalCode: documentInventoryState === "unavailable" ? documentInventoryRefusal : null,
    sourcePending,
    // A marker from an earlier load says nothing once the inventory is unavailable again.
    inventoryPartial: documentInventoryState === "ready" ? documentInventoryPartial : null,
    documentCount,
    readyDocumentCount,
    operatorReviewCount,
    activityCount,
    hasCandidate: candidateReady,
    candidateNeedsDecision,
    collectionReviewRequired,
    resultPending,
    reviewCount,
    activeRevision: activeWorld?.revision ?? null,
    compileErrorCode: compileJob?.errorCode ?? null,
    compileJobState: compileJob?.state ?? null,
    blockedSourceCount: compileJob?.blocked.length ?? 0,
    hasGroundedAnswer: askResult?.status === "grounded",
    hasAiConnection: isAiConnectionVerified(aiReceipt, activeWorld?.revision ?? null),
    accessFailureSentence: accessFailure,
  };
  const workspaceState = deriveWorkspaceState(workspaceStateInput);
  // WSR PR1: the three-step first-screen model (pure, from the same server-state input) marks the shell with
  // the recommended stage; its single recommended action is workspaceState.nextAction, so the existing
  // active/disabled branch priority is unchanged.
  const firstScreen = deriveFirstScreen(workspaceStateInput);
  const onboardingSteps = deriveOnboardingSteps(workspaceStateInput);
  const attentionItems = deriveAttentionItems(workspaceStateInput);
  // A package whose collection is the one open here is the one on screen, not an earlier one. Nothing else is left out (founder decision 2026-11-26, row 2).
  const pendingEarlierReviews = earlierReviews.filter((item) => item.collectionId === null || item.collectionId !== collectionResult?.collectionId);
  const runIntent = (intent: WorkspaceIntent | undefined) => {
    if (intent === "upload") {
      if (activationPolicy.customerIntake.enabled && intakeOpen) fileRef.current?.click();
      else setNotice(intakeClosedCopy);
      return;
    }
    if (intent === "refresh") void loadDocuments();
    if (intent === "contact") window.location.assign("/contact");
  };
  const { stateTitle, stateDescription } = workspaceState;
  const nextAction: { label: string; surface?: WorkspaceSurface; run?: () => void } = {
    label: workspaceState.nextAction.label,
    surface: workspaceState.nextAction.surface,
    run: workspaceState.nextAction.intent
      ? () => runIntent(workspaceState.nextAction.intent)
      : undefined,
  };
  /*
    One line of facts under the state sentence, for a workspace that has some. The source
    inventory carries no timestamps, so it is summarised by state; activation history with its
    real receipts lives on Changes (World history), not in a second card here.
  */
  const readingCount = sourceTally ? sourceTally.processing : Math.max(0, documentCount - readyDocumentCount - operatorReviewCount);
  const workspaceFacts = workspaceState.mode === "returning"
    ? [
      `${readyDocumentCount} ready`,
      `${readingCount} being read`,
      `${sourceTally ? sourceTally.needReview : operatorReviewCount} need review`,
      homeWorldFact(activeWorld?.revision ?? null, workspaceWorlds),
    ].join(" · ")
    : undefined;
  /*
    The compile, drawn and counted, in one block.

    The canvas is the thing to watch -- the same four columns the public film uses, fed only by
    this visitor's own uploads, pipeline rows and streamed OCR progress. The panel under it is
    the thing to act on: where the run is, what is stuck, and what can be done about it. They
    travel together so Home never shows a progress row without its picture or a picture without
    its counts.
  */
  const showCompileStage = Boolean(compileJob || hasActiveSourceWork(pipelineRows) || sourceObservationForDisplay);
  const compileBlock = showCompileStage ? (
    <div className="workspace-compile-block">
      {showCompileStage ? (
        <CompileStage rows={pipelineRows} reading={readingForCurrentVersions} sourceObservation={sourceObservationForDisplay}
          selectedSourceVersion={focusedObservationSourceId && selectedObservationVersion ? { documentId: focusedObservationSourceId, versionKey: selectedObservationVersion } : null}
          selectedSourceState={selectedObservationState}
          names={names} world={worldReadModel} state={compileJob?.state ?? null} resultId={compileJob?.collectionId ?? null} runProgress={compileJob ? { jobId: compileJob.jobId, documentsTotal: compileJob.documentsTotal, documentsReady: compileJob.documentsReady } : null} />
      ) : null}
      {compileJob ? (
        <CompileJobPanel
          job={compileJob}
          corpus={corpus}
          names={names}
          busy={busy}
          locale={pageLocale()}
          onResolve={(resolution) => void resolveCompileBlockers(resolution)}
          onCancel={() => void cancelCompileJob()}
          onRetry={() => void retryCompileJob()}
          onOpenPart={(jobId) => {
            const part = corpus?.parts.find((entry) => entry.jobId === jobId);
            setCompileJob((previous) => (previous && previous.jobId === jobId ? previous : {
              jobId,
              state: part?.state ?? "preflight",
              documentsTotal: 0,
              documentsReady: 0,
              blocked: [],
              blockedResolution: null,
              errorCode: null,
              collectionId: null,
              batchIndex: part?.batchIndex ?? null,
            }));
            void followCompileJob(jobId);
          }}
        />
      ) : null}
    </div>
  ) : null;
  const gettingStarted = workspaceStartupReady && intakeOpen ? (
    <WorkspaceGettingStarted
      autoOpenEligible={false}
      steps={onboardingSteps}
      hasActiveWorld={Boolean(activeWorld)}
      next={{
        label: nextAction.label,
        run: () => { if (nextAction.surface) navigateSurface(nextAction.surface); else nextAction.run?.(); },
      }}
      onOpenWorld={() => navigateSurface("world")}
      journey={deriveJourney({ ...workspaceStateInput, purpose, libraryAvailable })}
      purpose={purpose}
      onPurpose={setPurpose}
      onOpenStep={navigateSurface}
    />
  ) : null;

  /*
    Hotfix 2026-11-10. GA has no access request. A closed workspace's Sources and AI-connection tabs
    name the step bootstrap gave as the reason: the terms on Home, the release wait, support for a
    refused workspace, and with no reason (terms accepted, no plan or trial) the plans page.
  */
  const closedGate = sourcePending === "terms_acceptance_required"
    ? { sentence: "Accept the processing terms on Home to open it.", action: <button className="btn" type="button" onClick={() => navigateSurface("home")}>Accept the processing terms</button> }
    : sourcePending === "release_pending"
      ? { sentence: "Your processing terms are accepted and file access is awaiting release.", action: null }
      : sourcePending === "workspace_refused"
        ? { sentence: "File processing is not available for this workspace.", action: <Link className="btn" href="/contact">Contact support</Link> }
        : trialRefusal
          ? { sentence: trialRefusal, action: <><Link className="btn" href="/pricing">See plans</Link><Link className="btn ghost" href="/contact">Contact us</Link></> }
          : { sentence: "This workspace has no active plan. Choose a plan to open it.", action: <Link className="btn" href="/pricing">See plans</Link> };

  return (
    <WorkspaceUltimateShell
      surface={surface}
      activeRevision={activeWorld?.revision ?? null}
      stateMode={workspaceState.mode}
      candidateReady={candidateNeedsDecision}
      reviewCount={candidateReady ? reviewCount : null}
      activityCount={activityCount}
      stateTitle={stateTitle}
      stateDescription={stateDescription}
      stateFacts={workspaceFacts}
      activeWorlds={workspaceWorlds}
      stateHero={workspaceState.mode !== "new" && workspaceState.mode !== "source_pending" && workspaceState.mode !== "plan_required"}
      onAccess={applyAccess}
      accessEpoch={accessEpoch}
      stage={firstScreen.stage}
      nextAction={nextAction}
      onNavigate={navigateSurface}
      onUpload={() => activationPolicy.customerIntake.enabled && intakeOpen ? fileRef.current?.click() : setNotice(intakeClosedCopy)}
      onRefresh={() => void loadDocuments()}
      onSignOut={() => void signOut()}
      headerAction={
        proofMode && intakeOpen ? (
          <div className="proof-actions">
            <button disabled={busy} onClick={() => void uploadPublicProof()}><UploadCloud size={16} /> {busy ? "Running proof…" : "Single proof"}</button>
            <button disabled={busy} onClick={() => void uploadPublicCollectionProof()}><UploadCloud size={16} /> {busy ? "Compiling…" : "3-document proof"}</button>
          </div>
        ) : null
      }
    >
          {confirmRequest ? <ConfirmDialog key={confirmRequest.id} request={confirmRequest} /> : null}
          <input ref={replaceRef} type="file" hidden accept={uploadAcceptAttribute} onChange={(event) => {
            const file = event.target.files?.[0];
            const target = replaceTargetRef.current;
            event.target.value = "";
            if (!file || !target) return;
            void uploadLegacyDocument(file, true, undefined, null, target).then((id) => (id ? startDurableCompile([id]) : undefined));
          }} />
          <input ref={fileRef} type="file" multiple hidden accept={uploadAcceptAttribute} onChange={(event) => { const files = [...(event.target.files ?? [])]; if (files.length > 0) void stageWorkspaceFiles(files); }} />
          <input ref={(node) => { folderRef.current = node; node?.setAttribute("webkitdirectory", ""); }} type="file" multiple hidden onChange={(event) => { const files = [...(event.target.files ?? [])]; if (files.length > 0) void stageWorkspaceFiles(files); }} />
          {/*
            Journey A9 (D-08). Both regions are in the page from the first paint, so a screen
            reader is already listening when a sentence arrives -- a region that mounts together
            with its text is often not read at all. Progress goes to `status`, a refusal to
            `alert`; an empty region takes no room (workspace-states.module.css).
          */}
          {(["status", "alert"] as const).map((region) => (
            <div key={region} className={workspaceStateStyles.noticeRegion} role={region}>
              {/* A refusal a plan can lift is a refusal, so it is read as an alert whichever way it was set. */}
              {notice !== null && (typeof notice === "string" && !noticeUpgrade) === (region === "status") ? (
                <p className="notice static" id={noticeUpgrade ? "workspace-upgrade-notice" : undefined}>
                  <strong>Activity.</strong> {noticeText}
                  {noticeUpgrade ? <> <Link href="/pricing">See plans</Link></> : null}
                  {/*
                    The compensating action for a partly enqueued corpus, beside the sentence that
                    reports it. It re-submits the identical document set: enqueue is idempotent and
                    the corpus id is derived from the set, so the parts that exist come back
                    unchanged and only the empty slots are written.
                  */}
                  {resumeCorpus ? (
                    <> <button type="button" onClick={() => void startDurableCompile(resumeCorpus)}>Resume the missing parts</button></>
                  ) : null}
                </p>
              ) : null}
            </div>
          ))}

          {/*
            Founder 2026-10-27 ("이렇게 되어있는데 어떻게 pdf를 어디에 올리라는거야?"): the way to add a source is the
            first block under the state, in every mode -- a returning workspace, a run in flight, a cancelled
            run. The whole section takes a drop; the attention queue, the compile and the result follow it.
          */}
          {tab === "overview" && surface !== "runs" && surface !== "activity" ? (
          <section
              className="workspace-intake"
              data-compact={workspaceState.mode === "returning" ? 1 : 0}
              data-inventory-state={documentInventoryState}
              data-mode={workspaceState.mode}
              data-existing-documents={workspaceState.mode === "returning" ? "1" : "0"}
              data-active={dropActive && intakeOpen}
              onDragEnter={(event) => { event.preventDefault(); if (intakeOpen) setDropActive(true); }}
              onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = intakeOpen ? "copy" : "none"; }}
              onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false); }}
              onDrop={(event) => {
                event.preventDefault();
                setDropActive(false);
                if (!intakeOpen) { setNotice(intakeClosedCopy); return; }
                const items = Array.from(event.dataTransfer.items);
                void collectDroppedWorkspaceFiles(items).then(stageWorkspaceFiles).catch((error: unknown) => {
                  setNotice(error instanceof Error ? `Source selection blocked (${error.message}).` : "Source selection could not be read.");
                });
              }}
              aria-labelledby="workspace-intake-title"
            >
              {/*
                §13.4. `loading` and `unavailable` are not "empty". The first-run hero -- the
                eyebrow, the large drop invitation, the explanation -- is reachable only from
                `new`, which requires a resolved inventory that is genuinely empty. An inventory
                that failed to load says so instead of describing the workspace either way.
              */}
              {workspaceState.mode === "loading" ? (
                <div className="workspace-intake-copy workspace-intake-loading" role="status" aria-live="polite">
                  <h2 id="workspace-intake-title">Checking your sources…</h2>
                  <p>Loading the workspace state before showing the correct intake controls.</p>
                </div>
              ) : workspaceState.mode === "unavailable" ? (
                <div className="workspace-intake-copy workspace-intake-loading" role="status" aria-live="polite">
                  <h2 id="workspace-intake-title">Your sources could not be loaded</h2>
                  <p>{workspaceState.stateDescription}</p>
                  <div className="workspace-intake-actions">
                    <button type="button" onClick={() => void loadDocuments()}>Retry loading sources</button>
                  </div>
                </div>
              ) : workspaceState.mode === "plan_required" ? (
                /* REVIEW-PR227-R1 B1: terms accepted, no plan or trial. The way forward is a plan, never a dead end. */
                <div className="workspace-intake-copy workspace-intake-closed">
                  {surface === "home"
                    ? <h1 id="workspace-intake-title">{workspaceState.stateTitle}</h1>
                    : <h2 id="workspace-intake-title">{workspaceState.stateTitle}</h2>}
                  <p role="status">{trialRefusal ?? workspaceState.stateDescription}</p>
                  <div className="workspace-intake-gated-actions">
                    <Link className="btn" href="/pricing">See plans</Link>
                    {trialRefusal ? <Link className="btn ghost" href="/contact">Contact us</Link> : null}
                    <Link className="btn ghost" href="/explore">Explore a compiled World</Link>
                  </div>
                </div>
              ) : !intakeOpen ? (
                /*
                  Journey A9 (D-08). This block used to be one polite live region around its h1,
                  the terms form and every action, so any change inside it re-read the whole form.
                  Only the access sentence is announced now; the form and the actions sit outside
                  any live region.
                */
                <div className="workspace-intake-copy workspace-intake-closed">
                  <p className="eyebrow">{sourcePending === "terms_acceptance_required" ? "Your workspace" : "A complete example is ready"}</p>
                  {(workspaceState.mode === "new" || workspaceState.mode === "source_pending") && surface === "home"
                    ? <h1 id="workspace-intake-title">{customerDataAccess === "checking" ? "Checking source access…" : sourcePending === "terms_acceptance_required" ? "Start with your documents" : "See how a source becomes usable knowledge"}</h1>
                    : <h2 id="workspace-intake-title">{customerDataAccess === "checking" ? "Checking source access…" : "See a compiled World"}</h2>}
                  <p role="status">{customerDataAccess === "checking"
                    ? INTAKE_APPROVAL_ROLLOUT_ENABLED ? "We are checking whether this workspace can receive files. This access check does not upload file bytes." : "We are checking whether this workspace can receive files. Nothing is being uploaded."
                    : customerDataAccess === "closed"
                      ? sourcePending === "terms_acceptance_required"
                        ? "Your account is ready. To process your own files, review and accept the processing terms."
                        : sourcePending === "release_pending"
                          ? "Your processing terms are accepted. File access for this workspace is awaiting release; the file drop opens here once it is."
                          : sourcePending === "workspace_refused"
                            ? "File processing is not available for this workspace. Accepting terms does not change this."
                            : trialRefusal ? trialRefusal
                            : accessSource === "unentitled"
                              ? "Your account is ready. File processing is not active for this workspace yet. Start with a finished public example."
                              : "Your workspace is ready. File processing is not active for this workspace yet."
                      : intakeClosedCopy}</p>
                  {/* WO-FIRST5-P1 (#9): a refusal with a code fails the same way on every refresh, so a person is one link away. */}
                  {customerDataAccess === "unavailable" && accessFailure ? (
                    <div className="workspace-intake-gated-actions">
                      <Link className="btn" href="/contact">Contact support</Link>
                      <Link className="btn ghost" href="/explore">Explore a compiled World</Link>
                    </div>
                  ) : null}
                  {customerDataAccess === "closed" && sourcePending !== "terms_acceptance_required" ? (
                    <div className="workspace-example-path" aria-label="Example knowledge path">
                      <span><b>01</b> Files</span><span><b>02</b> Read</span>
                      <span><b>03</b> Organize</span><span><b>04</b> Use with AI</span>
                    </div>
                  ) : null}
                  {/* D-19: the terms review only where the gate reads it (v2); v1 ("legacy") gets the example path. */}
                  {customerDataAccess === "closed" ? (
                    sourcePending === "terms_acceptance_required" ? (
                      <ProcessingConsentPanel getToken={getAuthToken} onAccepted={refreshAccess}>
                        <Link className="btn ghost" href="/explore">Explore a compiled World</Link>
                      </ProcessingConsentPanel>
                    ) : (
                      <div className="workspace-intake-gated-actions">
                        <Link className="btn" href="/explore">Explore a compiled World</Link>
                        {sourcePending === "release_pending" ? (
                          <>
                            <button type="button" className="btn ghost" disabled={accessRecheck === "checking"} onClick={recheckFileAccess}>
                              {accessRecheck === "checking" ? "Checking file access…" : "Check file access again"}
                            </button>
                            {/* WO-FIRST-5-MIN-1: the wait has no time the customer can read, so a person is one link away. */}
                            <Link className="btn ghost" href="/contact">Contact support</Link>
                          </>
                        ) : sourcePending === "workspace_refused" ? (
                          <Link className="btn ghost" href="/contact">Contact support</Link>
                        ) : trialRefusal ? (
                          <>
                            <Link className="btn ghost" href="/pricing">See plans</Link>
                            <Link className="btn ghost" href="/contact">Contact us</Link>
                          </>
                        ) : null}
                      </div>
                    )
                  ) : null}
                  {/* The answer's region is there with the button, before the first press (A9). */}
                  {customerDataAccess === "closed" && sourcePending === "release_pending" ? (
                    <div className={workspaceStateStyles.noticeRegion} role="status">
                      {accessRecheck === "done" ? <p className={workspaceStateStyles.recheck}>Checked just now. File access is still awaiting release.</p> : null}
                    </div>
                  ) : null}
                  {customerDataAccess === "closed"
                    ? <small>{sourcePending === "workspace_refused" ? "Public example. Your files stay on your device." : "Public example. Your files stay on your device until source access is enabled."}</small>
                    : null}
                </div>
              ) : (
              <div className="workspace-intake-copy">
                {/*
                  One h1 per page. The shell prints the surface title as an h1 on every surface
                  except Home, so the drop box may only claim the h1 on Home -- and only on a new
                  workspace, where it is the first and largest thing on the page.
                */}
                {workspaceState.mode === "new" && surface === "home" ? (
                  <h1 id="workspace-intake-title"><UploadCloud size={22} aria-hidden="true" />Drop files, folders or ZIP here</h1>
                ) : (
                  /* Founder 2026-10-27: the returning bar names the drop too (the whole section takes one), in the new box's words. */
                  <h2 id="workspace-intake-title"><UploadCloud size={22} aria-hidden="true" />Drop files, folders or ZIP here</h2>
                )}
                <p>
                  {workspaceState.mode === "new"
                    ? "Upload sources or connect the system where your knowledge already lives."
                    : activeWorld
                      ? "Add more files while your published knowledge stays available."
                      : candidateNeedsDecision
                        ? "Add more files while the prepared version waits for your review."
                      : "Add more files to the knowledge you are preparing."}
                </p>
                <div className="workspace-intake-actions">
                  <button type="button" onClick={() => fileRef.current?.click()}>Choose files</button>
                  <button type="button" onClick={() => folderRef.current?.click()}>Choose folder</button>
                  <button type="button" onClick={() => navigateSurface("connections")}>Connect a source</button>
                </div>
                {/*
                  The sixth copy of the format list, four lines under the `accept` attribute
                  derived from the manifest -- and already wrong: it said "ODF" (a label no MIME
                  row uses) and omitted GIF, which the upload route accepts. Derived now, so the
                  hint under the drop zone and the picker above it cannot disagree.
                */}
                <small>{sourceFamilyChips.join(" · ")}</small>
                {/*
                  The limits belong here, before anything is chosen.

                  Every one of these was previously discovered as an exception thrown after the
                  files were picked — or, worse, after they had been uploaded and read. Someone
                  who knows the ceiling can select within it; someone who does not finds out by
                  losing a batch.
                */}
                <small className="workspace-intake-limits">{intakeLimits}{intakeLimits === compileLimits ? null : <> <Link href="/pricing">See plans</Link></>}</small>
                {/*
                  A batch that ended with files missing is answered where the files were chosen:
                  the notice above says what happened and why, and this offers the same files back
                  as one action. It sits under the picker because that is the control it replaces.
                */}
                {retryable ? (
                  <div role="group" aria-label="Files that did not upload">
                    <p className="fine">{retryPromptSentence(retryable)}</p>
                    <div className="workspace-intake-actions">
                      <button type="button" disabled={busy} onClick={retryFailedUploads}>
                        {busy ? "Uploading…" : retryable.files.length === 1 ? "Retry this file" : `Retry these ${retryable.files.length} files`}
                      </button>
                      <button type="button" disabled={busy} onClick={() => setRetryable(null)}>Dismiss</button>
                    </div>
                  </div>
                ) : null}
                {/*
                  The availability line under each name is WORKSPACE_SOURCE_CHOICES verbatim.
                  Nothing here states a support level the capability manifest does not; the
                  provider-specific limits stay on /connect.
                */}
                <WorkspaceSourceChoices accessSource={accessSource} onChoose={() => navigateSurface("connections")} />
              </div>
              )}
              {staging ? (
                /*
                  What an archive is doing while it is being opened, and a way to stop it.

                  Neither was possible before: expansion held the main thread, so there was no
                  frame in which to draw a number and no event loop in which to hear a click.
                */
                <div className="workspace-archive-progress" role="status" aria-live="polite">
                  <p className="eyebrow">Opening archive</p>
                  <p>{staging.archive}</p>
                  <progress max={staging.total} value={staging.done} aria-label={`${staging.done} of ${staging.total} entries expanded`} />
                  <p className="fine">{staging.done} of {staging.total} entries. {INTAKE_APPROVAL_ROLLOUT_ENABLED ? "This local expansion step does not upload file bytes." : "Nothing has been uploaded."}</p>
                  <button type="button" onClick={() => stagingAbortRef.current?.abort()}>Cancel</button>
                </div>
              ) : null}
              {stagedSelection && intakeOpen ? (
                <div className="workspace-preflight" role="region" aria-label="Compile preflight">
                  <p className="eyebrow">Preflight</p>
                  <p className="workspace-staged-summary">
                    {/* Approval-lineage wording ships with its switch; off is main's sentence (review 2, FE-B2). */}
                    {INTAKE_APPROVAL_ROLLOUT_ENABLED ? <>
                      <strong>{stagedSelection.files.length} file{stagedSelection.files.length === 1 ? "" : "s"} selected.</strong>{" "}
                      Review files and the preliminary estimate below. The preliminary maximum covers every selected file, including files whose pages are unknown. Upload checks and full processing require separate approvals; bounded upload checks do not authorize OCR, parsing, or compile.
                    </> : <>
                      <strong>{stagedSelection.files.length} file{stagedSelection.files.length === 1 ? "" : "s"} staged.</strong>{" "}
                      Nothing has been uploaded yet. Review the estimate, then upload and compile.
                    </>}
                  </p>
                  <h3 ref={inventoryHeadingRef} tabIndex={-1}>Before anything is uploaded</h3>
                  <p className="fine" role="status" data-testid="intake-inventory-headline">{stagedInventory.summary.headline}</p>
                  <p className="sr-only" role="status" aria-live="polite" data-testid="intake-inventory-announcement">{inventoryAnnouncement}</p>
                  {/* The evaluation is refused rather than split, so it is told that instead of a batch count. */}
                  {stagedInventory.summary.batchSentence ? <p className="fine" data-testid="intake-inventory-batches">{accessSource === "trial" ? TRIAL_COMPILE_SENTENCE : stagedInventory.summary.batchSentence}</p> : null}
                  {stagedInventory.rows.length > 0 ? (
                    <ul ref={inventoryListRef} className="workspace-inventory-files" aria-label="What will happen to each chosen file" data-testid="intake-inventory">
                      {stagedInventory.rows.map((row, index) => (
                        <li key={`${row.id}-${index}`} tabIndex={-1} data-status={row.verdict} data-holds={row.holds ? "true" : "false"}>
                          <strong>{row.name}</strong>
                          <span>{row.sentence}</span>
                          <span>{row.pagesNote}</span>
                          {row.holds ? <button type="button" disabled={busy} onClick={() => takeOutOfSelection(new Set([index]), false)}>Remove</button> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {stagedInventory.summary.needDecision > 0 ? (
                    <div className="workspace-inventory-actions">
                      <button type="button" disabled={busy} onClick={() => takeOutOfSelection(new Set(stagedInventory.rows.flatMap((row, index) => row.holds ? [index] : [])), true)}>Skip these files</button>
                    </div>
                  ) : null}
                  {stagedInventory.skipped.length > 0 ? (
                    <>
                      <h3>Skipped, not uploaded</h3>
                      <ul className="workspace-inventory-files" aria-label="Files you skipped" data-testid="intake-skipped">
                        {stagedInventory.skipped.map((file, index) => (
                          <li key={`${file.id}-${index}`} data-status="skipped"><strong>{file.name}</strong><span>{file.sentence}</span></li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  {stagedInventory.excluded.length > 0 ? (
                    <p className="fine" data-testid="intake-excluded">Not a format we read, so not uploaded: {stagedInventory.excluded.join(", ")}.</p>
                  ) : null}
                  <dl>
                    <div><dt>Files</dt><dd>{stagedSelection.files.length}</dd></div>
                    <div>
                      <dt>{stagedCounted.length > 0 ? pageCountLabel(stagedConfidence) : "Pages"}</dt>
                      <dd>{stagedCounted.length > 0 ? stagedPages : !stagedPageCounts ? "Counting…" : "Counted when read"}</dd>
                    </div>
                    <div><dt>Archives</dt><dd>{stagedSelection.archiveCount}</dd></div>
                    <div><dt>Unsupported files</dt><dd>{stagedSelection.unsupported.length}</dd></div>
                    {/* FUNNEL-SIGNED-IN #7: a free evaluation pays nothing inside its limits, so it is
                        shown what it pays rather than what the run would cost on a plan. */}
                    {accessSource === "trial" ? (
                      <div><dt>You pay</dt><dd>Nothing</dd></div>
                    ) : <>
                      <div><dt>Estimated</dt><dd>{stagedQuote ? formatUsd(stagedQuote.estimatedUsd) : "—"}</dd></div>
                      <div><dt>Maximum</dt><dd>{stagedQuote ? formatUsd(stagedQuote.maximumUsd) : "—"}</dd></div>
                    </>}
                  </dl>
                  <p className="fine" aria-live="polite">
                    {stagedSelection.files.length === 0
                      ? "Every chosen file was skipped, so nothing will be uploaded. Choose other files, or clear this selection."
                      : !stagedPageCounts
                      ? INTAKE_APPROVAL_ROLLOUT_ENABLED ? "Counting pages in this browser. This page-count step does not upload file bytes." : "Counting the pages in these files. Nothing has been uploaded."
                      : stagedCounted.length === 0
                        ? "None of these files states a page count before it is read. Pages are counted while the documents are processed, and the estimate appears once there is a number to show."
                        : accessSource === "trial"
                          /* WO-FIRST-5-MIN-1: this said "covers this" for any selection, also one past the
                             evaluation's file allowance, which the upload then refused file by file. */
                          ? "Nothing is charged on your free evaluation. Its file and page allowance is shown at the top of this workspace; a file past it is refused, never charged."
                        : stagedConfidence === "verified"
                          ? "Page counts were counted from the documents themselves. You will never be charged above the maximum shown."
                          : "Some files state their own page count rather than being counted — Word records the number it last saved, which can be out of date. The billed page count is confirmed once the documents are processed, and never exceeds the maximum shown."}
                  </p>
                  {stagedSpreadsheets > 0 ? (
                    <p className="fine">
                      {stagedSpreadsheets === 1 ? "One spreadsheet is" : `${stagedSpreadsheets} spreadsheets are`} not in
                      the page total. A spreadsheet is billed on the pages of the sanitized PDF it is converted to,
                      counted after that conversion — so there is no number to show for it yet, and none is guessed from
                      the file size.
                    </p>
                  ) : null}
                  {stagedPageCounts && stagedUncounted > stagedSpreadsheets ? (
                    <p className="fine">
                      {stagedUncounted - stagedSpreadsheets === 1
                        ? "One other file states no page count"
                        : `${stagedUncounted - stagedSpreadsheets} other files state no page count`} before being read,
                      {INTAKE_APPROVAL_ROLLOUT_ENABLED
                        ? ` each is included in the approved maximum at the full ${PAGE_CEILING_ADJECTIVE} processing ceiling.`
                        : " so they are not in the total either. Their pages are counted while the documents are processed."}
                    </p>
                  ) : null}
                  {stagedPreflight.files.length > 0 ? (
                    <>
                      <h3>Format support and limitations</h3>
                      <p className="fine" role="status">{describePreflightSummary(stagedPreflight)}.</p>
                      <ul className="workspace-preflight-files" aria-label="What each staged file will carry">
                        {stagedPreflight.files.map((file, index) => (
                          <li key={`${file.fileName}-${index}`} data-status={file.status}>
                            <strong>{file.fileName}</strong>
                            <span>{describePreflightFile(file)}</span>
                            {file.reasons.length > 0 ? <span>{file.reasons.map(words).join(" · ")}</span> : null}
                            <span>{file.mime ?? "MIME UNRESOLVED"}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  <p className="fine">{intakeLimits}</p>
                  {stagedVerdict.ok ? null : (
                    <p className="fine workspace-preflight-blocked" role="alert">{stagedVerdict.message}</p>
                  )}
                  {stagedSelection.warnings.map((warning) => <p className="fine" key={warning}>{warning}</p>)}
                  <div className="workspace-intake-actions">
                    {/*
                      The gate is "we have finished trying to count", not "we got a number".

                      It was `!stagedQuote`, which was the same thing while every file had a page
                      count: anything a format did not state was quoted from its size. Nothing is
                      quoted from size any more, so a staged set of spreadsheets -- or of PDFs
                      whose page tree does not parse -- produces no quote at all, and this button
                      stayed disabled forever while the paragraph above it said the pages are
                      counted while the documents are processed. The panel promised the upload and
                      the button refused it.

                      The quote is information, not authorisation: `startStagedCompile` never
                      reads it, the server reserves `reservationPageCeiling` for a source it
                      cannot count, and settlement bills the pages actually produced. What still
                      blocks is a corpus the compile step would refuse and a count still in
                      flight, both of which are answers rather than the absence of one.
                    */}
                    {/*
                      Review 2 (FE-B2): the source review and its cost-approval wording are the approval
                      lineage's, and their words are founder-only. With the switch off this is main
                      dbe22b1e's single control, its copy and its guard.
                    */}
                    {INTAKE_APPROVAL_ROLLOUT_ENABLED ? <>
                    <IntakeTriageReview
                      files={stagedSelection.files.map(({ file }) => ({
                        file,
                        relativePath: (file as WorkspaceUploadFile).tavonelRelativePath || file.webkitRelativePath || file.name,
                        mimeType: resolveUploadMime(file.name, file.type) ?? "",
                      }))}
                      initialEstimate={stagedQuote ? { minimumUsd: stagedQuote.estimatedUsd, maximumUsd: stagedQuote.maximumUsd } : null}
                      selectionRevision={stagedSelectionRevision}
                      disabled={busy || !stagedPageCounts || !stagedQuote || !stagedVerdict.ok || !intakeOpen}
                      getToken={async () => {
                        const client = getSupabaseBrowserClient();
                        const { data } = client ? await client.auth.getSession() : { data: { session: null } };
                        return data.session?.access_token ?? null;
                      }}
                      onLegacyFallback={(approvalLineage) => void startStagedCompile(approvalLineage)}
                      onProcessingApproval={startTriageCompile}
                    />
                    <button type="button" disabled={busy} onClick={() => { setStagedSelection(null); setStagedSelectionRevision(""); }}>Clear</button>
                    </> : <>
                    <button type="button" disabled={busy || !stagedPageCounts || !stagedVerdict.ok || !intakeOpen} onClick={() => void startStagedCompile()}>{busy ? "Uploading & compiling…" : "Upload & compile"}</button>
                    <button type="button" onClick={() => setStagedSelection(null)}>Clear</button>
                    </>}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {/*
            Round 3, placement series (PR #191's compile-timeline capture): an empty workspace shows what a run looks
            like before the first file is chosen -- the compile stage, captured from the dev harness on fixture
            uploads. Labelled as an example; it is a picture, not this workspace's state, and it leaves with the
            first source.
          */}
          {tab === "overview" && surface === "home" && workspaceState.mode === "new" && intakeOpen ? (
            <figure className="workspace-example-run">
              <figcaption>What a run looks like · example files</figcaption>
              {/* Plain markup, not ProductCapture: this page is a client component, and importing the capture
                  manifest would ship all of it in the workspace bundle. The two sizes are MANIFEST.json's pixel
                  size for the pair; lib/workspace-onboarding.test.ts holds them to the manifest. */}
              <picture className="tv-capture" data-capture="compile-timeline">
                <source media="(max-width: 640px)" srcSet="/visuals/compile-timeline-390.webp 684w" sizes="calc(100vw - 32px)" width={684} height={1260} />
                <img src="/visuals/compile-timeline-1440.webp" srcSet="/visuals/compile-timeline-1440.webp 2784w"
                  sizes="(min-width: 1024px) min(1040px, calc(100vw - 340px)), calc(100vw - 32px)" width={2784} height={1082}
                  alt="An example compile stage at its first step: the steps Source, Read, Organize and Review & activate, with example files and a review mark."
                  loading="lazy" decoding="async" />
              </picture>
            </figure>
          ) : null}

          {/*
            §13.6. Review required, operator action, refused and failed each get their own row
            with its own written label -- the state is legible without reading a colour, and a
            second blocked state can no longer hide behind the first one's heading.
          */}
          {/*
            WO-WS-6 (F3): the start-up pick opens one compile job, and an older review package is not it. It is
            still waiting on a person, so Home says so and links each, from the job list already read.
          */}
          {tab === "overview" && surface === "home" && pendingEarlierReviews.length > 0 ? (
            <details className="fine" data-testid="earlier-review-packages">
              <summary>{pendingEarlierReviews.length === 1 ? "1 earlier package still pending" : `${pendingEarlierReviews.length} earlier packages still pending`}</summary>
              <ol>
                {pendingEarlierReviews.map((item, index) => (
                  <li key={item.jobId}>
                    <button type="button" className="btn ghost" onClick={() => window.location.assign(item.href)}>
                      Open review package {index + 1} of {pendingEarlierReviews.length}{item.settledAt ? ` · settled ${formatTimestamp(item.settledAt) ?? item.settledAt}` : ""}
                    </button>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
          {tab === "overview" && surface === "home" && attentionItems.length > 0 ? (
            <Screen title="Needs attention" titleAs="h2" titleId="workspace-attention-title" status={attentionScreenStatus(attentionItems)}
              bodyClassName="workspace-attention" role="alert" aria-labelledby="workspace-attention-title">
              <div>
                <ul className="workspace-attention-items">
                  {attentionItems.map((item) => (
                    <li key={item.id}>
                      <strong>{item.label}</strong>
                      <p>{item.detail}</p>
                      {item.action ? (
                        <button
                          type="button"
                          onClick={() => { if (item.action?.surface) navigateSurface(item.action.surface); else runIntent(item.action?.intent); }}
                        >
                          {item.action.label}
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
              {/*
                A held candidate stays inspectable. When a World is already active the panel
                below is showing that World's actions, so the held candidate's package would
                otherwise have no control of its own on Home.
              */}
              {collectionReviewRequired && activeWorld ? (
                <div className="workspace-attention-actions">
                  <button type="button" disabled={downloading} onClick={() => void downloadCollection()}>{downloading ? "Preparing…" : "Download signed knowledge package"}</button>
                </div>
              ) : null}
            </Screen>
          ) : null}

          {/*
            Home, in flight: the compile follows the intake bar and the attention queue (founder
            2026-10-27). The result block follows the compile.
          */}
          {tab === "overview" && surface === "home" && olderReview && compileJob?.jobId === olderReview.jobId ? (
            <p className="fine" role="status" data-testid="older-review-opened">
              This review package {olderReview.settledAt ? `settled ${formatTimestamp(olderReview.settledAt) ?? olderReview.settledAt}` : "has no recorded settle time"}; a newer compile exists.
            </p>
          ) : null}
          {tab === "overview" && surface === "home" && (compileJob || activePipelineCount > 0) ? compileBlock : null}

          {tab === "overview" && surface === "home" && collectionResult ? (
            /*
              A candidate is not a world yet, and the completion panel now says which one you have.

              It announced "Your Compiled World is ready" for both, including a candidate sitting
              in `review_required` with reasons attached. The Ask button was disabled underneath
              with a tooltip explaining that the candidate had to be activated first — so the
              heading claimed a finished world while the controls contradicted it. The whole
              point of the candidate stage is that automated extraction is not yet organizational
              truth; a heading that skips it undoes the guarantee.
            */
            /* Round 3: the state hero above already says "Ready for your review."; this screen says what the candidate holds. */
            <Screen title={activeWorld ? "Your Compiled World is ready." : "What the candidate holds."} titleAs="h2" titleId="workspace-complete-title"
              status={worldScreenStatus(activeWorld?.revision ?? null)} bodyClassName="workspace-complete" aria-labelledby="workspace-complete-title">
              <div>
                <p>{collectionResult.validation.counts.documents} sources became {collectionResult.validation.counts.entities} entities, {collectionResult.validation.counts.claims} claims, and {collectionResult.validation.counts.relations} relations.</p>
                {noEntitiesNote(collectionResult.validation.counts) ? <p className="fine" data-testid="no-entities-note">{noEntitiesNote(collectionResult.validation.counts)}</p> : null}
                {activeWorld ? null : activationClosed ? (
                  <p className="fine">
                    This result is on hold, so nothing is active and your AI cannot use it yet. Open it to see why
                    and what you can do now.
                  </p>
                ) : (
                  <p className="fine">
                    Nothing is active until you approve it. Review the evidence, then activate the
                    candidate to make it the World that Ask, the API and MCP read.
                  </p>
                )}
              </div>
              <div className="workspace-complete-actions">
                {activeWorld ? (
                  <>
                    <button type="button" onClick={() => navigateSurface("ask")}>Ask your World</button>
                    <button type="button" onClick={() => navigateSurface("world")}>Open World</button>
                    <button type="button" disabled={downloading} onClick={() => void downloadCollection()}>{downloading ? "Preparing…" : "Download signed package"}</button>
                    <button type="button" onClick={() => navigateSurface("review")}>View evidence</button>
                    <button type="button" onClick={() => navigateSettings("trust")}>Verify export</button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => navigateSurface("review")}>{activationClosed ? "See why it is on hold" : "Review items"}</button>
                    <button type="button" onClick={() => navigateSurface("world")}>Inspect candidate</button>
                    <button type="button" disabled={downloading} onClick={() => void downloadCollection()}>{downloading ? "Preparing…" : "Download signed knowledge package"}</button>
                  </>
                )}
              </div>
              {/*
                §16.2/§16.3 in the place the question is actually asked -- beside the result, not
                only behind a docs link. The file list is generated from the same constant the
                exporter writes from, so it cannot advertise an artifact the ZIP does not hold.
              */}
              <WorkspaceUseWithAi
                onOpen={() => {
                  trackFunnel("workspace_ai_connect_opened");
                }}
              />
            </Screen>
          ) : null}

          {/*
            WO-WS-5: the active World, drawn with the renderer the public pages use, from the read model this page already
            holds. Only when that model is the active World's own (same manifest); with no active World the existing empty
            states stand and nothing is drawn. A click opens the evidence reader on Review.
          */}
          {tab === "overview" && surface === "home" && activeWorld && worldReadModel && worldReadModel.world.manifestDigest === activeWorld.manifestDigest ? (
            <Screen title="Your World, drawn" titleAs="h2" titleId="workspace-world-picture-title" status={pictureScreenStatus(worldReadModel, activeWorld)} aria-labelledby="workspace-world-picture-title">
              <WorldPicture
                model={worldReadModel}
                openLabel="Open evidence"
                onOpenEvidence={(evidenceId) => { selectReviewEvidence(evidenceId); navigateSurface("review"); }}
              />
            </Screen>
          ) : null}

          {/* WO-WS-5c: the same picture for a fresh Home visit, from the read `homeWorldRead` holds for the World it names (never another's). */}
          {homeWorld && homeKey === homeWorldRead.key ? (
            homeWorldRead.read.status === "ready" ? (
              <Screen title="Your World, drawn" titleAs="h2" titleId="workspace-world-picture-title" status={pictureScreenStatus(homeWorldRead.read.model, homeWorld)} aria-labelledby="workspace-world-picture-title">
                <WorldPicture
                  model={homeWorldRead.read.model}
                  openLabel="Open this World in Review"
                  onOpenEvidence={(evidenceId) => { void openActiveWorld(homeWorld, "push").then(() => selectReviewEvidence(evidenceId)); navigateSurface("review"); }}
                />
              </Screen>
            ) : (
              <Screen title="Your World, drawn" titleAs="h2" titleId="workspace-world-picture-title" status={{ tone: "waiting", label: "World not opened" }} aria-labelledby="workspace-world-picture-title">
                <p className="notice static" role="status">
                  <strong>The active World could not be opened.</strong> {failureSentence(homeWorldRead.read.code, homeWorldRead.read.httpStatus ?? 503)}
                </p>
              </Screen>
            )
          ) : null}

          {tab === "overview" && surface !== "runs" && surface !== "activity" ? (
          <>
          {/*
            The guide sits under the work, not above it. It is reopenable from here at any time,
            and every step's state comes from workspace facts (lib/workspace-onboarding.ts).
          */}
          {surface === "home" ? gettingStarted : null}
          {surface === "sources" ? <>
          {/*
            Knowledge: the compile as it runs, then the per-source board, then the choice of
            what goes into the next candidate. The per-document breakdown ordered by risk lives
            on Review, from the same derivation, so the two cannot drift.
          */}
          {compileBlock}

          {/*
            BQ-093. The board is the one list of sources on this surface. The include-in-the-next-
            candidate choice used to live in a second list below it that printed every name again;
            it is now a checkbox on the row it applies to, and the card underneath keeps only the
            count and the compile action.
          */}
          <div id="workspace-board">
            <PipelineBoard
              rows={pipelineRows}
              reading={readingForCurrentVersions}
              names={names}
              customerDataAccess={customerDataAccess}
              compiledWorldActive={Boolean(activeWorld && collectionResult && activeWorld.manifestDigest === collectionResult.manifestDigest)}
              blocked={compileJob?.blocked}
              blockedResolution={compileJob?.blockedResolution ?? null}
              sourceAction={intakeOpen ? { token: sessionToken, onStarted: onSourceRunStarted } : undefined}
              deleteAction={roleMayDelete(actingRole) ? { ids: (documents ?? []).map((item) => item.documentId).filter(isDeletableUploadId), token: sessionToken, onDeleted: onSourceDeleted } : undefined}
              replaceAction={intakeOpen && !INTAKE_APPROVAL_ROLLOUT_ENABLED ? { ids: (documents ?? []).map((item) => item.documentId).filter((id) => isDeletableUploadId(id) && !connectorDocumentIds.includes(id)), busy,
                onReplace: (documentId) => { replaceTargetRef.current = documentId; replaceRef.current?.click(); } } : undefined}
              focusId={focusSourceId}
              noComputeAccess={accessSource === "unentitled"}
              selectableIds={intakeOpen ? compilableDocumentIds : []}
              selectedIds={selectedDocumentIds}
              onToggleSelected={(documentId) => setSelectedDocumentIds((current) => current.includes(documentId)
                ? current.filter((id) => id !== documentId)
                : [...current, documentId])}
              onDismiss={uploads.length > 0 ? () => { setUploads([]); setReading({}); setSourceObservation(null); sourceBytesCacheRef.current.clear(); } : undefined}
            />
          </div>
          {documents && documents.length > 0 ? <LibraryPanel documentIds={documents.map((d) => d.documentId)} names={names} onAvailability={setLibraryAvailable} /> : null}
          {(intakeOpen || Boolean(collectionResult && !collectionResult.coreExecution)) ? <div className="workspace-grid">
            {intakeOpen ? (
            <Screen id="workspace-sources" title={documents && documents.length > 0 ? "Sources ready for your next World" : "Bring your first source"}
              titleAs="h2" titleId="workspace-sources-title" aria-labelledby="workspace-sources-title"
              status={readyScreenStatus(readyDocumentCount)} bodyClassName="document-card">
              {documents && documents.length > 0 ? (
                <>
                <p>Compile one or more ready sources into the next candidate. Tick them on the board above; nothing becomes active until you review it.</p>
                <div className="compile-selection-actions">
                  <small>
                    <b>{selectedDocumentIds.length} readable document{selectedDocumentIds.length === 1 ? "" : "s"} selected</b>
                    {" · "}{compileLimits}
                  </small>
                  <button type="button" disabled={busy || !judgeCorpusSet(selectedDocumentIds.length).ok || sizeRefusedSameSet} onClick={() => void compileSelectedDocuments()}>
                    {busy ? "Compiling selected documents..." : "Compile selected documents"}
                  </button>
                </div>
                </>
              ) : (
                <div className="empty">
                  <FileText size={22} />
                  <strong>No sources yet</strong>
                  <p>Add files in the box above, or connect the system where your knowledge already lives.</p>
                </div>
              )}
            </Screen>
            ) : null}
            {/*
              A candidate that exists but was never run through Core is the one case Home cannot
              act on, so the control stays here beside the sources it would read.
            */}
            {collectionResult && !collectionResult.coreExecution ? (
              <section className="card">
                <h2>This candidate has not been run through Core.</h2>
                <p>{collectionResult.validation.counts.documents} documents · {collectionResult.validation.counts.entities} entities · {collectionResult.validation.counts.claims} claims · {collectionResult.validation.counts.relations} relations</p>
                {!intakeOpen ? <p>{customerDataAccess === "checking" ? "Checking source access before this candidate can run through Core." : customerDataAccess === "closed" ? "Source processing is not active for this workspace, so Core cannot run yet. Home shows the step that opens it." : "Source access could not be verified. Refresh before running Core."}</p> : null}
                <div className="billing-actions">
                  {intakeOpen ? <button disabled={busy} onClick={() => void recompileWithCore()}>{busy ? "Running Core..." : "Recompile with separate Core"}</button> : customerDataAccess === "closed" ? <button type="button" onClick={() => navigateSurface("home")}>Open Home</button> : null}
                </div>
              </section>
            ) : null}
          </div> : null}
          </> : null}
          </>
          ) : null}

          {surface === "runs" ? (
            <OperationsUltimate
              mode="runs"
              rows={pipelineRows}
              documents={documents}
              names={names}
              onRefresh={() => void loadDocuments()}
              gates={[
                { label: "Intake", qualified: activationPolicy.customerIntake.enabled, detail: activationPolicy.customerIntake.reason },
                { label: "CDR", qualified: activationPolicy.cdr.enabled, detail: activationPolicy.cdr.reason },
                { label: "OCR", qualified: activationPolicy.ocrGpu.enabled, detail: activationPolicy.ocrGpu.reason },
              ]}
            />
          ) : null}

          {surface === "activity" ? (
            <OperationsUltimate mode="activity" rows={pipelineRows} documents={documents} names={names} gates={[]} />
          ) : null}

          {tab === "knowledge" ? (
            <>
              {surface === "world" ? (
              <div id="workspace-world">
                {/*
                  The four times "current" can mean, and the warning that matters (audit TM04).

                  Read from the World read model's freshness block, which is produced server-side.
                  The component renders nothing at all when the block is absent, so this line is
                  safe before that field ships and never invents a timestamp to fill the space.
                */}
                <SourceSupersededBanner surface="world" locale={pageLocale()}
                  notice={worldReadModel && worldSupersession?.collectionId === worldReadModel.world.id && worldSupersession.manifestDigest === worldReadModel.world.manifestDigest ? worldSupersession.notice : null} />
                <WorldFreshness freshness={(worldReadModel as { freshness?: unknown } | null)?.freshness} />
                {/*
                  Rollback is offered from the Versions lens, where the diff sits directly
                  above the button. A rollback control with only a version number beside it
                  asks somebody to approve a change they cannot see; the reason box below is
                  still required and is still what goes into the ledger.
                */}
                <WorldStudioUltimate
                  names={names}
                  model={worldReadModel}
                  syncUrl
                  onRollback={rollbackReason.trim().length >= 8 ? (digest) => void rollbackWorld(digest) : undefined}
                  rollbackBusy={worldBusy}
                />
                {/* One empty state per surface: World Studio already says there is no World yet. */}
                {collectionResult ? (
                  <WorldExplorer
                    collection={collectionResult}
                    onUpload={activationPolicy.customerIntake.enabled && intakeOpen ? () => fileRef.current?.click() : undefined}
                  />
                ) : null}
              </div>
              ) : null}

              {surface === "changes" ? (
                <ChangeInbox
                  model={worldReadModel}
                  collectionId={collectionResult?.collectionId ?? null}
                  names={names}
                />
              ) : null}
              {surface === "changes" ? (
                <ChangeProposalsPanel collectionId={collectionResult?.collectionId ?? null} />
              ) : null}
              {/*
                This control was lost when the sidebar buttons became tabs: the handler survived
                the refactor and its button did not, so OCR candidate verification silently left
                the product. It belongs on this tab -- the JSON it checks is the raw material the
                architecture above is built from.
              */}
              {surface === "review" ? <>
              {/*
                The order the work should be done in (audit U03).

                Review already had the two things that make a decision possible -- the source
                page beside the extracted claim, and a changed-only comparison before a rollback
                -- and none of the things that make it a job rather than a scavenger hunt. This
                is the queue: safety stops first, then documents waiting on a decision, then the
                rest, filtered by the reasons the compiler actually recorded, with the elapsed
                time from the compile settling to the first decision on each document.

                There is no severity score here on purpose. Ordering is categorical, from
                reasons that already exist; a synthesised number would be an uncalibrated
                threshold dressed up as a measurement.
              */}
              {/* WO-WS-4: the eyebrow is the screen's name now; the tag is the count the top bar prints. */}
              <Screen title="Review queue" status={reviewScreenStatus(reviewCount, Boolean(collectionResult), evidenceRead)} aria-labelledby="review-queue-title">
                <h2 id="review-queue-title">Sources waiting on you, most at risk first.</h2>
                {/* D-07: Home counts every source held at reading; this queue counts the sources in one compile. Both numbers stay, and this says how they relate. */}
                {heldOutsideCompile > 0 ? (
                  <p className="fine" data-testid="held-outside-compile">
                    {heldOutsideCompile === 1 ? "1 other source was" : `${heldOutsideCompile} other sources were`} held when {heldOutsideCompile === 1 ? "it was" : "they were"} read, so {heldOutsideCompile === 1 ? "it is" : "they are"} not in the compile below. {heldOutsideCompile === 1 ? "It is" : "They are"} filed under Review on Knowledge.
                  </p>
                ) : null}
                <ReviewQueue
                  input={reviewQueueInput}
                  locale={pageLocale()}
                  selectedDocumentId={worldReadModel?.evidence.find((item) => item.id === reviewEvidenceId)?.sourceId ?? null}
                  onSelectDocument={(documentId) => selectReviewEvidence(worldReadModel?.evidence.find((item) => item.sourceId === documentId)?.id ?? null)}
                />
              </Screen>
              {worldReadModel ? (
                <Screen title="World map" titleAs="h2" titleId="review-world-picture-title" status={pictureScreenStatus(worldReadModel, activeWorld)} aria-labelledby="review-world-picture-title">
                  <WorldPicture
                    model={worldReadModel}
                    openLabel="Open in the evidence reader"
                    onOpenEvidence={(evidenceId) => {
                      selectReviewEvidence(evidenceId);
                      document.getElementById("review-comparison-title")?.scrollIntoView({ block: "start" });
                    }}
                  />
                </Screen>
              ) : null}
              {/* The blueprint's /evidence frame names this the evidence reader; the tag counts what it can open. */}
              <Screen title="Evidence reader" status={evidenceScreenStatus(worldReadModel?.evidence.length ?? 0, evidenceRead)}
                bodyClassName="review-comparison" aria-labelledby="review-comparison-title">
                <h2 id="review-comparison-title">Compare the compiled result with its source.</h2>
                {worldReadModel?.evidence.length ? (
                  <>
                    <WorldStudioUltimate
                      names={names}
                      model={worldReadModel}
                      initialLens="evidence"
                      selectedEvidenceId={reviewEvidenceId}
                      onEvidenceSelect={(selection) => selectReviewEvidence(selection?.id ?? null)}
                    />
                    {reviewEvidence ? null : <p className="fine" role="status">Select an evidence record above to accept, correct, request a change or reject it.</p>}
                    {/*
                      Two different acts, named differently, because they are.

                      "Request change" files an opinion: the compiled value stays exactly as it
                      is and a note goes into the ledger. "Correct" changes it -- the reviewer
                      types what it should say, a new candidate artifact is compiled, and the
                      receipt binds who did it, what it said before, what it says now and which
                      version resulted. The button used to be labelled Edit and did the first,
                      which set a reviewer up to believe they had corrected something.
                    */}
                    <div className="review-decision-actions" aria-label="Review decision">
                      <button type="button" disabled={evidenceReviewBusy || !reviewEvidence} onClick={() => void recordEvidenceReview("accept", ACCEPTED_WITHOUT_NOTE)}>Accept</button>
                      <button type="button" disabled={evidenceReviewBusy || !reviewEvidence} onClick={() => { setEvidenceReviewAction("accept"); setEvidenceReviewReason(""); }}>Accept with note</button>
                      <button
                        type="button"
                        disabled={evidenceReviewBusy || !reviewEvidence || correctableObjects.length === 0}
                        onClick={() => {
                          setEvidenceReviewAction("edit");
                          setEvidenceReviewReason("");
                          const first = correctableObjects[0];
                          setPatchObjectId(first?.id ?? null);
                          setPatchAfter(first?.label ?? "");
                        }}
                      >
                        Correct
                      </button>
                      <button type="button" disabled={evidenceReviewBusy || !reviewEvidence} onClick={() => { setEvidenceReviewAction("edit"); setEvidenceReviewReason(""); setPatchObjectId(null); setPatchAfter(""); }}>Request change</button>
                      <button type="button" disabled={evidenceReviewBusy || !reviewEvidence} onClick={() => { setEvidenceReviewAction("reject"); setEvidenceReviewReason(""); }}>Reject</button>
                    </div>
                    {evidenceReviewAction && reviewEvidence ? (
                      <form
                        className="review-decision-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void recordEvidenceReview(
                            evidenceReviewAction,
                            evidenceReviewReason,
                            patchTarget && patchAfter.trim().length > 0 && patchAfter.trim() !== patchTarget.label
                              ? { objectId: patchTarget.id, before: patchTarget.label, after: patchAfter.trim() }
                              : undefined,
                          );
                        }}
                      >
                        {evidenceReviewAction === "edit" && patchObjectId !== null ? (
                          <>
                            {/*
                              Only Topic, Entity and Claim labels are offered.

                              A Document label is its title as read from the document, and an
                              Evidence node carries the immutable key it was read from. Letting
                              either be typed over would make the artifact say the source
                              contained something it did not.
                            */}
                            <label htmlFor="evidence-patch-target">What is wrong?</label>
                            <select
                              id="evidence-patch-target"
                              value={patchObjectId}
                              onChange={(event) => {
                                setPatchObjectId(event.target.value);
                                setPatchAfter(correctableObjects.find((object) => object.id === event.target.value)?.label ?? "");
                              }}
                            >
                              {correctableObjects.map((object) => (
                                <option key={object.id} value={object.id}>{object.type} - {object.label.slice(0, 70)}</option>
                              ))}
                            </select>
                            <label htmlFor="evidence-patch-after">What should it say?</label>
                            <input
                              id="evidence-patch-after"
                              type="text"
                              maxLength={500}
                              value={patchAfter}
                              onChange={(event) => setPatchAfter(event.target.value)}
                            />
                            {patchTarget ? <p className="fine">Before: {patchTarget.label}</p> : null}
                            <p className="fine">
                              This compiles a new candidate. The one you are reviewing is not changed, and this
                              correction does not clear a review requirement, and it activates nothing.
                            </p>
                          </>
                        ) : null}
                        <label htmlFor="evidence-review-reason">
                          {evidenceReviewAction === "accept"
                            ? "Note for the record"
                            : evidenceReviewAction === "edit"
                              ? "What needs to change?"
                              : "Why does this not match the source?"}
                        </label>
                        <textarea id="evidence-review-reason" required minLength={8} maxLength={1000} autoFocus value={evidenceReviewReason} onChange={(event) => setEvidenceReviewReason(event.target.value)} />
                        <button type="submit" disabled={evidenceReviewBusy || evidenceReviewReason.trim().length < 8}>
                          {evidenceReviewBusy
                            ? "Recording…"
                            : evidenceReviewAction === "accept"
                              ? "Record acceptance"
                              : evidenceReviewAction === "edit"
                                ? (patchTarget && patchAfter.trim().length > 0 && patchAfter.trim() !== patchTarget.label
                                  ? "Correct and compile a new candidate"
                                  : "Record change request")
                                : "Record rejection"}
                        </button>
                      </form>
                    ) : null}
                  </>
                ) : worldReadState.status === "loading" ? (
                  <p className="world-empty" role="status">Loading the evidence regions for this compile…</p>
                ) : worldReadState.status === "unavailable" ? (
                  /* F2: a refused or unmatched read is said as that, not as an empty World beside a compile that counted claims. */
                  <div className="world-empty" role="status">
                    <p>
                      The evidence regions for this compile could not be loaded
                      {worldReadState.code ? <> (reference <code>{worldReadState.code}</code>)</> : null}.
                      The compile itself reported {collectionResult?.validation.counts.claims ?? 0} claims and {collectionResult?.validation.counts.relations ?? 0} relations;
                      none of them can be opened against a source page until this loads.
                    </p>
                    <button type="button" onClick={() => setWorldReadEpoch((epoch) => epoch + 1)}>Try loading the evidence again</button>
                  </div>
                ) : collectionResult ? (
                  <p className="world-empty" role="status">
                    This compile&apos;s package carries no page-and-region evidence to open: {collectionResult.validation.counts.claims} claims and {collectionResult.validation.counts.relations} relations were counted, and 0 evidence regions.
                  </p>
                ) : <p className="world-empty">Compile a collection to review the page evidence behind it.</p>}
              </Screen>
              {/* WO-WS-4: the activation block's eyebrow names the screen and its status output is the screen's tag. */}
              <Screen id="workspace-review" className="world-studio" title="Activate" status={activationScreenStatus(activeWorld?.revision ?? null)}
                statusAs="output" aria-labelledby="world-studio-title">
                <h2 id="world-studio-title">{collectionResult && activationClosed ? "This version is on hold." : "Make this the version your AI reads."}</h2>
                {!collectionResult ? (
                  <p className="world-empty">Compile or reload a verified collection candidate to begin review.</p>
                ) : (
                  <>
                  {/* R-01: the candidate-vs-previous artifact diff sits with the activation decision. */}
                  {worldReadModel ? (
                    <section className="review-diff" aria-labelledby="review-diff-title">
                      <h3 id="review-diff-title">{activeWorld?.manifestDigest === collectionResult.manifestDigest ? "Changes in this active version" : "What changes if you activate this candidate"}</h3>
                      <WorldVersionDiffPanel model={worldReadModel} />
                    </section>
                  ) : null}
                  <div className="world-layout">
                    <div className="review-panel">
                      <div className="binding-list" aria-label="Candidate bindings">
                        <span><b>Sources</b>{collectionResult.validation.counts.documents}</span>
                        <span><b>Evidence</b>{collectionResult.validation.counts.claims} claims</span>
                        <span><b>Validation</b>{collectionResult.validation.status === "passed" ? "Passed" : "Needs review"}</span>
                        <span><b>Current active</b>{activeWorld ? `Revision ${activeWorld.revision}` : "None"}</span>
                      </div>
                      <dl className="binding-list" aria-label="Review and activation are separate" data-testid="review-activation-split">
                        {reviewActivationRows({ closed: activationClosed, awaitingClearance: clearableHold, candidateActive: activeWorld?.manifestDigest === collectionResult.manifestDigest, activeRevision: activeWorld?.revision ?? null }).map((row) => (
                          <div key={row.key}><dt>{row.label}</dt><dd>{row.value}</dd></div>
                        ))}
                      </dl>
                      {noEntitiesNote(collectionResult.validation.counts) ? <p className="fine" data-testid="no-entities-note-review">{noEntitiesNote(collectionResult.validation.counts)}</p> : null}
                      {clearableHold ? (
                        /* A hold a person can lift: one decision per contradiction, on this exact version. Nothing here activates; Activate stays a separate approval. */
                        <ReviewClearancePanel view={clearance.view} status={clearance.status} busyReason={clearance.busyReason} busyBatch={clearance.busyBatch} record={clearance.record} recordBatch={clearance.recordBatch} />
                      ) : null}
                      {activationClosed ? (clearableHold ? (
                        <p className="fine" role="status" data-testid="review-clearance-hold-note">
                          Activation opens once every reason above has its own review decision. Nothing is active until then, and asking and searching keep using
                          {activeWorld ? ` your active version (revision ${activeWorld.revision}).` : " nothing yet."}
                        </p>
                      ) : (
                        /*
                          D-01. The workspace cannot activate this version, so it does not offer the controls for it.
                          What is true is said instead: what is happening, what can be done now, what happens next.
                          Nothing here changes any rule; the promote route and the review gate decide as before.
                        */
                        <div className="review-hold" role="status" data-testid="review-required-activation-note">
                          <p><strong>What is happening.</strong> {HELD_BACK}</p>
                          <p>
                            <strong>What you can do now.</strong> Open the evidence above and record what you find on each item.
                            Download the signed package from Home to look at it yourself. You can also add or replace files and compile again. The reasons for the hold are listed in Review.
                            {activeWorld
                              ? ` Asking and searching keep using your active version (revision ${activeWorld.revision}).`
                              : " Asking and searching start once a version is active."}
                          </p>
                          <p><strong>What happens next.</strong> This version stays on hold, and nothing about your workspace changes. {REVIEW_REQUIRED_ACTIVATION_NOTE}</p>
                          <p className="fine"><Link href="/contact">Send us this reference</Link> if you want us to look at it: {shortReference(collectionResult.collectionId)}.</p>
                          <details>
                            <summary>Technical details</summary>
                            <p className="fine">Collection {collectionResult.collectionId}</p>
                          </details>
                        </div>
                      )) : (<>
                      <label htmlFor="review-reason">Human review record</label>
                      <textarea
                        id="review-reason"
                        maxLength={500}
                        placeholder="For example: I checked two answers against their source pages."
                        value={reviewReason}
                        onChange={(event) => setReviewReason(event.target.value)}
                      />
                      <div className="world-actions">
                        <small>{reviewReason.trim().length}/500 · minimum 8 characters</small>
                        <button
                          disabled={worldBusy || !worldReadModel?.evidence.length || worldReadModel.world.manifestDigest !== collectionResult.manifestDigest || reviewReason.trim().length < 8 || activationClosed || collectionResult.coreExecution?.runtime !== "tavonel-python-core-v2" || !collectionResult.coreExecution.worldStateId || activeWorld?.manifestDigest === collectionResult.manifestDigest}
                          onClick={() => void promoteCandidate()}
                        >
                          {activeWorld?.manifestDigest === collectionResult.manifestDigest ? "This candidate is active" : worldBusy ? "Recording decision…" : "Activate reviewed candidate"}
                        </button>
                      </div>
                      <p className="fine">If someone changes the active version while this page is open, activation is refused instead of overwriting their decision.</p>
                      </>)}
                    </div>
                    <div className="version-panel">
                      <p className="eyebrow">Retained versions</p>
                      {worldVersions.length === 0 ? (
                        <p>No version of this collection has been activated yet.</p>
                      ) : (
                        <ol className="version-list">
                          {worldVersions.map((version) => (
                            <li key={version.manifest_digest}>
                              <div>
                                <strong>{version.lifecycle_status}</strong>
                                <small title={version.manifest_digest}>Version ref {shortReference(version.manifest_digest)}</small>
                                <small>{version.activation_count === 1 ? "Activated once" : `Activated ${version.activation_count} times`}</small>
                              </div>
                              {activeWorld && version.manifest_digest !== activeWorld.manifestDigest ? (
                                <button
                                  disabled={worldBusy || rollbackReason.trim().length < 8}
                                  onClick={() => void rollbackWorld(version.manifest_digest)}
                                >Rollback to this version</button>
                              ) : null}
                            </li>
                          ))}
                        </ol>
                      )}
                      {activeWorld && worldVersions.some((version) => version.manifest_digest !== activeWorld.manifestDigest) ? (
                        <>
                          <label htmlFor="rollback-reason">Rollback reason</label>
                          <textarea
                            id="rollback-reason"
                            maxLength={500}
                            placeholder="Record why the current active world must be replaced by a retained version."
                            value={rollbackReason}
                            onChange={(event) => setRollbackReason(event.target.value)}
                          />
                        </>
                      ) : null}
                    </div>
                  </div>
                  </>
                )}
              </Screen>
              {/*
                The raw material check, behind a disclosure. It verifies the immutable OCR result
                against its receipt and activates nothing; a reviewer reaches for it when a
                comparison looks wrong, not on every visit.
              */}
              <details className="card workspace-advanced">
                <summary>Advanced · verify the extracted OCR result against its receipt</summary>
                <p>
                  Reloads the immutable OCR result for the most recently processed document and
                  checks its digest and object key against the receipt. It reads; it activates
                  nothing.
                </p>
                <div className="billing-actions">
                  <button type="button" disabled={busy} onClick={() => void verifyLatestCandidates()}>
                    {busy ? "Working..." : "Verify latest candidates"}
                  </button>
                </div>
              </details>
              </> : null}
              {surface === "ask" ? (
              /*
                WO-WS-4: two product screens on one surface, as the blueprint's /connect and /evidence frames
                draw them -- the setup (its tag is what its own foot line says: nothing verified) and the Ask
                panel (its tag is which World it reads). Same controls, same order.
              */
              <div id="workspace-ask" className="ask-studio workspace-screens">
                <Screen title="Connect your AI" titleId="workspace-ai-setup-title" aria-labelledby="workspace-ai-setup-title"
                  status={AI_SETUP_SCREEN_STATUS} bodyClassName="one-path-ai-options">
                  <WorkspaceUseWithAi open onDownload={collectionResult ? () => void downloadCollection() : undefined}
                    downloading={downloading} onOpen={() => trackFunnel("workspace_ai_connect_opened")} trial={accessSource === "trial"}>
                    {aiRequestReadable ? (
                      <p className="fine" role="status">
                        {aiLastRequest === "unconfirmed"
                          ? "Could not confirm a request from your AI. Finish the steps above, then check again."
                          : aiLastRequest && aiLastRequest !== "checking"
                            ? aiLastRequestSentence(aiLastRequest, (iso) => formatTimestamp(iso) ?? iso)
                            : null}{" "}
                        <button type="button" disabled={aiLastRequest === "checking"} onClick={() => void checkAiLastRequest()}>
                          {aiLastRequest === null ? "Check when your AI last asked" : aiLastRequest === "checking" ? "Checking..." : "Check again"}
                        </button>
                      </p>
                    ) : null}
                  </WorkspaceUseWithAi>
                </Screen>
                <Screen title="Ask" status={askScreenStatus(activeWorld?.revision ?? null, askPanel)} aria-labelledby="ask-title">
                <div>
                  <h2 id="ask-title">Ask your knowledge. Check the source.</h2>
                  <p>Answers come only from your active World. If no page in it matches your question, TAVONEL says so.</p>
                </div>
                {askPanel === null ? null : askPanel === "checking" || askPanel === "opening" ? (
                  <p className="notice static" role="status">
                    {askPanel === "checking" ? "Checking this workspace for an active World…" : "Opening the active World…"}
                  </p>
                ) : askPanel !== "none" && askPanel.kind === "several" ? (
                  <ActiveWorldPicker worlds={askPanel.worlds} onChoose={(world) => void openActiveWorld(world, "push")} />
                ) : askPanel !== "none" ? (
                  <p className="notice static" role="status">
                    <strong>{askPanel.kind === "failed" ? discoveryFailureCopy(askPanel).title : "The active World could not be opened."}</strong>{" "}
                    {askPanel.kind === "failed" ? discoveryFailureCopy(askPanel).sentence : "Ask stays closed until it can read it."}
                    <button type="button" onClick={() => {
                      const url = new URL(window.location.href);
                      url.searchParams.delete("collection"); url.searchParams.delete("manifest");
                      window.history.replaceState(null, "", url);
                      ++candidateLoadSequence.current; clearSelection();
                    }}>Check again</button>
                  </p>
                ) : (
                  <p className="notice static" role="status">
                    <strong>No active World yet.</strong> Ask reads the active World only. Review a
                    candidate and activate it, and this becomes answerable.
                    <button type="button" onClick={() => navigateSurface("review")}>Go to Review</button>
                  </p>
                )}
                <form onSubmit={(event) => { event.preventDefault(); void askActiveWorld(); }}>
                  <label htmlFor="ask-question">Question</label>
                  <textarea
                    id="ask-question"
                    maxLength={500}
                    disabled={!activeWorld || askBusy}
                    placeholder="Which contracts renew before March, and which page says so?"
                    value={askQuestion}
                    onChange={(event) => setAskQuestion(event.target.value)}
                  />
                  <button type="submit" disabled={!activeWorld || askBusy || askQuestion.trim().length < 3}>
                    {askBusy ? "Checking evidence…" : "Ask the active World"}
                  </button>
                </form>
                <SourceSupersededBanner surface="ask" locale={pageLocale()}
                  notice={askSupersession(askResult, worldSupersession, { collectionId: collectionResult?.collectionId, manifestDigest: activeWorld?.manifestDigest })} />
                {askResult ? (
                  <div className={`ask-result ${askResult.status}`} role="status">
                    <strong>{askResult.status === "grounded" ? "Grounded answer" : "Abstained"}</strong>
                    <p data-sensitive="content">{askResult.status === "grounded" ? askResult.answer : askAbstentionCopy(askResult.reason, pageLocale()).result}</p>
                    {askResult.citations.length > 0 ? (
                      <ol data-sensitive="content">
                        {askResult.citations.map((citation, index) => {
                          // One strict resolver for both availability and the click; null keeps the button disabled.
                          const regionId = resolveCitationRegion(citation, askWorldModel?.evidence);
                          const sourceCopy = askSourceCopy(pageLocale());
                          return (
                          <li key={`${index}-${citation.evidenceId}`}>
                            <q>{citation.excerpt}</q>
                            {/* WO-FIRST5-P1 (#17): the ids, the box and the score breakdown are for checking, not for reading first. */}
                            <details>
                              <summary>{citation.sourceAnchor ? sourceAnchorLabel(citation.sourceAnchor) : <>Page {citation.pageNumber1 ?? sourceCopy.missing}</>} · source details</summary>
                              <b>{citation.evidenceId}</b>
                              <span>
                                {citation.sourceAnchor ? sourceAnchorLabel(citation.sourceAnchor) : <>Page {citation.pageNumber1 ?? sourceCopy.missing} · bbox {citation.bbox1000 ? `[${citation.bbox1000.join(", ")}]` : sourceCopy.missing}</>} · {citation.authorityTier ?? citation.authority}
                                {citation.claimIds?.length ? ` · ${citation.claimIds.length} claim${citation.claimIds.length === 1 ? "" : "s"}` : ""}
                              </span>
                              {citation.relevanceBreakdown && citation.relevance !== undefined ? (
                                <span>
                                  score {citation.relevance.toFixed(3)} · lexical {citation.relevanceBreakdown.lexical.toFixed(2)} · graph {citation.relevanceBreakdown.graph.toFixed(2)} · time {citation.relevanceBreakdown.temporal.toFixed(2)} · authority {citation.relevanceBreakdown.authority.toFixed(2)}
                                </span>
                              ) : null}
                            </details>
                            <button
                              type="button"
                              onClick={() => { if (regionId !== null) setAskEvidenceId(regionId); }}
                              disabled={regionId === null}
                            >Open source region</button>
                            {regionId === null ? <small>{askWorldModel ? sourceCopy.unavailable : sourceCopy.unverified}</small> : null}
                          </li>
                          );
                        })}
                      </ol>
                    ) : null}
                    <small>Citations verified against the active World revision.</small>
                    {askResult.status === "abstained" && askResult.reason === EVIDENCE_EXCEEDS_ANSWER_LIMIT ? (
                      <div className="workspace-intake-actions">
                        <button type="button" onClick={() => document.getElementById("ask-question")?.focus()}>
                          {askAbstentionCopy(askResult.reason, pageLocale()).action}
                        </button>
                      </div>
                    ) : askResult.status === "abstained" && askResult.reason === CITED_EVIDENCE_NOT_IN_PACKET ? (
                      /* An integrity abstention: a citation did not verify. No source is missing, so nothing is offered. */
                      null
                    ) : askResult.status === "abstained" ? (
                      <div className="workspace-intake-actions">
                        {/* WO-FIRST5-P1 (#18): a free evaluation compiles one World, so a new source is a plan's to add. */}
                        {accessSource === "trial"
                          ? <Link className="btn" href="/pricing">See plans to add more sources</Link>
                          : <button type="button" onClick={() => navigateSurface("sources")}>Add the source that would answer this</button>}
                        <button type="button" onClick={() => navigateSurface("review")}>Check what is waiting for review</button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {/* FUNNEL-SIGNED-IN #3: the plans are offered after the first trusted answer, not before it. */}
                {askResult?.status === "grounded" && accessSource === "trial" ? (
                  <p className="fine">
                    This answer came from your free evaluation World, with its sources. To keep using it after the
                    evaluation ends, and to add API keys, choose a plan. <Link href="/pricing">See plans</Link>
                  </p>
                ) : null}
                {askWorldModel && askEvidenceId !== undefined ? (
                  <WorldStudioUltimate names={names} model={askWorldModel} initialLens="evidence" selectedEvidenceId={askEvidenceId} onEvidenceSelect={(selection) => setAskEvidenceId(selection?.id ?? null)} />
                ) : null}
                </Screen>
              </div>
              ) : null}
            </>
          ) : null}

          {tab === "billing" || tab === "integrity" ? (
            <nav aria-label="Workspace settings" className="billing-actions">
              <button type="button" aria-current={tab === "billing" ? "page" : undefined} onClick={() => navigateSettings("usage")}>Usage &amp; billing</button>
              <button type="button" aria-current={tab === "integrity" ? "page" : undefined} onClick={() => navigateSettings("trust")}>Trust &amp; integrity</button>
            </nav>
          ) : null}

          {tab === "billing" ? (
          <>
          <section className="card billing-card">
            <div>
              {/* workspace-18 (C1): the selected tab directly above already says "Usage & billing",
                  so the card does not repeat it. It is still headed -- by the plan the account is
                  actually on, or, when that has not been read, by a neutral name for the card.
                  Never by a plan name this panel does not have: the held plan comes from `heldOffer`
                  (WO-CAT-3B), so a v2 holder is not named after its level's legacy plan. */}
              <h2>{billingCardHeading(billingAccount)}</h2>
              <p>Included usage is granted only from a signed subscription transaction and settled from observed processing.</p>
            </div>
            {/*
              Never print a number this panel does not have. Falling back to 0 stated a balance
              rather than admitting one had not arrived, which is the same misreport the public
              capability grid is built to make impossible -- reproduced on the side of the product
              where the number is about someone's money.
            */}
            <dl>
              <div>
                <dt>Subscription</dt>
                <dd>
                  {!billingAccount
                    ? UNKNOWN
                    : billingAccount.subscriptionCancelAt
                      ? `active until ${formatTimestamp(billingAccount.subscriptionCancelAt) ?? UNKNOWN}`
                      : billingAccount.subscriptionStatus ?? UNKNOWN}
                </dd>
              </div>
              <div><dt>Standard pages remaining</dt><dd>{billingAccount ? formatCount(Math.floor(billingAccount.creditBalance / 4)) : UNKNOWN}</dd></div>
              <div><dt>Standard processing</dt><dd>$0.04 / page</dd></div>
              <div><dt>Maximum routed cost</dt><dd>$0.06 / page</dd></div>
            </dl>
            {!billingAccount ? (
              <p className="fine">Billing has not been read yet for this session. These are not zeroes &mdash; they are values this panel does not have.</p>
            ) : null}
            <p className="fine">
              See the estimated and maximum charge before processing. Failed or released work returns its unused reservation automatically.
            </p>
            <div className="billing-actions">
              <button disabled={billingBusy} onClick={() => void loadBilling()}>Refresh billing</button>
              {/* One-step buy (2026-11-10): the portal is where a subscription is changed or cancelled, so the label says both. */}
              <button disabled={billingBusy || !billingAccount?.paddleCustomerId} onClick={() => void openBillingPortal()}>
                {billingBusy ? "Opening..." : "Manage or cancel subscription"}
              </button>
            </div>
            {billingAccount?.paddleCustomerId ? <BillingRefund getToken={getAuthToken} /> : null}
            {billingAccount?.billingHold ? <p className="billing-hold" role="alert">Billing hold active. Refunded or disputed usage cannot be processed.</p> : null}
            {billingAccount?.subscriptionCancelAt ? (
              <p className="billing-hold" role="status">
                Cancellation is scheduled. Access remains active through the current paid period.
              </p>
            ) : null}
            {/*
              A pause the processing gate made. Stated as what happened and what is still open:
              nothing here says a refund was issued, and resuming goes through the billing portal
              only after the owner has read that it may charge.
            */}
            {billingNotices === null ? (
              <p className="fine">Billing notices could not be read. This does not mean there are none; refresh billing to check again.</p>
            ) : billingNotices?.length ? (
              <section className={workspaceStateStyles.notices} aria-labelledby="billing-notices-title">
                <h3 id="billing-notices-title">Billing notices</h3>
                <ul>
                  {billingNotices.map((notice) => (
                    <li key={notice.id} className="billing-hold">
                      <strong>Subscription paused on {formatTimestamp(notice.createdAt) ?? UNKNOWN}.</strong>{" "}
                      {notice.reason === "processing_authorization_refused"
                        ? "File processing was not authorized for this workspace, so its subscription was paused."
                        : "File processing authorization for this workspace lapsed, so its subscription was paused."}
                      {notice.refundReviewRequired
                        ? " A refund review is required for this workspace. No refund has been issued automatically; the result of the review will be reported separately."
                        : null}
                    </li>
                  ))}
                </ul>
                {resumeConfirm ? (
                  <div className="billing-resume-confirm" role="group" aria-labelledby="billing-resume-title">
                    <p id="billing-resume-title">
                      Resuming the subscription may charge your payment method for the next billing period. It does not reopen file
                      processing for this workspace by itself. You will confirm the resume in the billing portal.
                    </p>
                    <div className="billing-actions">
                      <button type="button" disabled={billingBusy || !billingAccount?.paddleCustomerId} onClick={() => void openBillingPortal()}>
                        {billingBusy ? "Opening..." : "Continue to billing portal"}
                      </button>
                      <button type="button" onClick={() => setResumeConfirm(false)}>Keep paused</button>
                    </div>
                  </div>
                ) : (
                  <div className="billing-actions">
                    <button type="button" disabled={!billingAccount?.paddleCustomerId} onClick={() => setResumeConfirm(true)}>Resume subscription…</button>
                  </div>
                )}
              </section>
            ) : null}
            {billingAccount?.updatedAt ? <small>Last persisted billing change · {formatTimestamp(billingAccount.updatedAt)}</small> : null}
          </section>
          <FounderTestResetPanel />
          </>
          ) : null}

          {/*
            Free evaluation hides Connections and Developer tools from the rail, the More panel
            and the palette; the URL has to agree with the rail, so the body says why instead of
            rendering the panel to anyone who types the path.
          */}
          {tab === "connections" ? (accessSource !== "owner" && accessSource !== "paid" ? (
            <section className="card workspace-access-gate" role="status">
              <h2>{accessSource === null
                ? customerDataAccess === "unavailable" ? "Workspace access could not be verified." : "Checking workspace access."
                : customerDataAccess === "closed" ? "Source connections are not available for this workspace yet." : "Available on a paid plan."}</h2>
              <p>{accessSource === null
                ? customerDataAccess === "unavailable" ? "No plan state was confirmed. Refresh to retry the access check." : "The access check has not completed."
                : customerDataAccess === "closed"
                ? `Your account is ready, but source processing is closed. ${closedGate.sentence}`
                : accessSource === "trial"
                ? `${LOCAL_FOLDER_AGENT_SENTENCE} The free evaluation works with files you upload directly.`
                : `${LOCAL_FOLDER_AGENT_SENTENCE} This workspace has no active plan.`}</p>
              <div className="billing-actions">{accessSource === null
                ? <button className="btn" type="button" onClick={() => window.location.reload()}>Refresh access</button>
                : customerDataAccess === "closed"
                ? closedGate.action
                : <Link className="btn" href="/pricing">See plans</Link>}</div>
            </section>
          ) : <ConnectionsPanel confirm={confirmInPage} />) : null}

          {tab === "developers" ? (accessSource !== "owner" && accessSource !== "paid" && !(accessSource === "trial" && trialAiAccess) ? (
            <section className="card workspace-access-gate" role="status">
              <h2>{accessSource === null
                ? customerDataAccess === "unavailable" ? "Workspace access could not be verified." : "Checking workspace access."
                : customerDataAccess === "closed" ? "AI connections are not available for this workspace yet." : "API keys are part of every paid plan."}</h2>
              <p>{accessSource === null
                ? customerDataAccess === "unavailable" ? "No plan state was confirmed. Refresh to retry the access check." : "The access check has not completed."
                : customerDataAccess === "closed"
                ? `Your account is ready, but source processing is closed. ${closedGate.sentence}`
                : accessSource === "trial"
                ? "Free evaluation reads the World inside this workspace. Keys, the OpenAPI document and MCP setup open with a paid plan."
                : "This account has no active compute access. API keys and MCP setup require a paid plan."}</p>
              <div className="billing-actions">{accessSource === null
                ? <button className="btn" type="button" onClick={() => window.location.reload()}>Refresh access</button>
                : customerDataAccess === "closed"
                ? closedGate.action
                : <Link className="btn" href="/pricing">See plans</Link>}</div>
            </section>
          ) : <DeveloperPanel confirm={confirmInPage} trial={accessSource === "trial"} />) : null}

          {tab === "integrity" ? (
          <section className="card gates">
            <h2>Processing gates</h2>
            {/* Written labels, not the policy keys: "ocrGpu" split on capitals rendered as
                "ocr Gpu" in the UI. The state marker is the same pill the public capability
                grid uses, and it had the glyphs the wrong way round -- an open circle for an
                *open* gate and a filled one for a closed gate reads as the opposite.
                The heading counted the gates in words ("Four gates") and went stale the moment a
                fifth policy key was added; a heading that cannot drift is the smaller fix than a
                number nobody updates. */}
            <div className="gate-list">
              {Object.entries(activationPolicy).map(([key, value]) => (
                <article key={key}>
                  <strong>{GATE_LABELS[key as ActivationCapability]}</strong>
                  <span className="pill" data-v={value.enabled ? "current" : "held"}>{value.enabled ? "OPEN" : "CLOSED"}</span>
                  <p>{value.reason}</p>
                </article>
              ))}
            </div>
            <p className="fine"><ShieldCheck size={15} /> All capability issuance is server-authorized and tenant-scoped.</p>
          </section>
          ) : null}
    </WorkspaceUltimateShell>
  );
}
