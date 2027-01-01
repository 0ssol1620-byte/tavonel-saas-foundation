/*
  One place where a machine code becomes a sentence (BQ-088).

  The workspace printed raw codes at people: `AUTH_REQUIRED`, `INTAKE_DISABLED`, and a dozen
  `(${json.code ?? response.status})` parentheticals hung off the end of an otherwise readable
  line. A code is what a support thread needs and not what a customer reads, so the sentence
  leads and the code follows in one fixed shape -- rather than each call site inventing its own.

  Deliberately not exhaustive, and deliberately not silent about it: an unmapped code still
  reaches the screen as a reference, because pretending an unknown failure is a known one is
  worse than a reference number. Add a row when a code turns out to be one customers meet.
*/

import { PER_FILE_CEILING_PHRASE, TRIAL_COMPILE_SET_REFUSAL } from "./compile-limits";

const FAILURE_COPY: Record<string, string> = {
  AUTH_REQUIRED: "Your session has expired. Sign in again.",
  SESSION_EXPIRED: "Your session has expired. Sign in again.",
  FORBIDDEN: "This workspace does not have access to that.",
  TENANT_MISMATCH: "That record belongs to another workspace.",
  NOT_FOUND: "That record is no longer in this workspace.",
  INTAKE_DISABLED: "Source intake is paused right now. Work already compiled stays available.",
  /* Hotfix 2026-11-10: GA has no access request. What opens processing is the owner accepting the terms. */
  CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE: "File processing is not open for this workspace yet, so nothing was processed or charged. Accept the processing terms in your workspace first.",
  INTAKE_RATE_LIMITED: "Too many source bytes arrived at once. Wait a minute and try again; what was accepted is safe.",
  INTAKE_DAILY_QUOTA_EXCEEDED: "This workspace has reached its 24-hour direct-upload bound. Connect a source system, or retry after the window resets.",
  BILLING_HOLD: "A billing hold is active on this workspace, so new processing cannot start.",
  INSUFFICIENT_CREDITS: "There is not enough remaining balance to start this run.",
  COMPILE_JOB_ALREADY_SETTLED: "This compile has already finished, so there is nothing left to change.",
  /*
    Size refusals are deterministic: the same files give the same output, so a retry pays for the
    compile again and fails the same way (REVIEW-PR192-R1 MAJOR-2). Neither line invites one.
  */
  JSON_TOO_LARGE: "This is larger than its size limit, so it was not stored. Trying the same thing again gives the same result.",
  CUSTOMER_SOURCE_ORIGIN_UNPROVEN: "Some selected files have no upload record we can verify, so nothing was processed. Upload those files again, then select the new uploads.",
  COLLECTION_PACKAGE_TOO_LARGE: "This World was saved, but it is too large to open, download or ask here. Nothing in it was changed, and trying again gives the same result. Compile the same files in smaller groups.",
  CORE_OUTPUT_TOO_LARGE: "The result of compiling these files is larger than one World can hold, so nothing was saved. Running the same files again gives the same result. Select fewer files and compile them in smaller groups. If one file on its own does this, send us the reference below.",
  /* F2 (2026-11-09): the window is BLOCKED_DECISION_EXPIRY_MS in compile-job-worker.ts; a test holds them together. */
  BLOCKED_DECISION_EXPIRED: "This compile waited 7 days for a decision about the files that could not be read, so it stopped. Start a new compile to go on.",
  SECURITY_BLOCKER_REQUIRES_EXPLICIT_REMOVAL: "A file stopped by a safety check cannot be passed over in one click. Remove it from this compile explicitly, or cancel.",
  JOB_SYNC_CONFLICT: "An import is already running for this connection. Check its progress before starting another.",
  PATCH_BEFORE_MISMATCH: "The value changed after you opened it, so the correction was not applied. Reload and look again.",
  /* Review clearances (2026-12-10): one decision per contradiction reason, on one exact version. */
  WORLD_CANDIDATE_REVIEW_OPEN: "This version still has a reason nobody has reviewed. Review each one in turn, then activate. Nothing was activated.",
  WORLD_CANDIDATE_REVIEW_DEFECT: "This version was held back for a problem with how its files were read or put together. No review decision opens it. Fix the files and compile again. Nothing was activated.",
  WORLD_CANDIDATE_REVIEW_UNAVAILABLE: "The review decisions for this version could not be read, so nothing was activated. Wait a moment and try again.",
  CLEARANCE_NOT_REQUIRED: "This version was not held back for review, so there is nothing to accept.",
  CLEARANCE_REASON_UNKNOWN: "That reason is not one of this version's. Reload and look again.",
  CLEARANCE_REASON_NOT_CLEARABLE: "That reason is a problem with the files, not a question about what they say, so a review decision cannot clear it.",
  CLEARANCE_BATCH_TOO_SMALL: "A batch needs at least two reasons. Review them one at a time instead.",
  CLEARANCE_BATCH_TOO_LARGE: "That batch is too large to record at once. Split it and try again.",
  CLEARANCE_BATCH_DUPLICATE_KEYS: "A reason was listed twice in the batch. Reload and look again.",
  CLEARANCE_BATCH_MIXED_GROUPS: "Those reasons do not share one reason, so they cannot be accepted together. Review each group on its own.",
  CLEARANCE_BATCH_PARTIAL: "Some decisions were recorded and some were not. Reload to see which are still open, then try the rest again.",
  REVIEW_CLEARANCE_INVALID: "Write what you checked, in 8 to 500 characters, and try again.",
  REVIEW_CLEARANCE_ROLE_REQUIRED: "Your role in this workspace cannot record review decisions.",
  REVIEW_CLEARANCE_STORE_NOT_CONFIGURED: "Review decisions cannot be recorded right now. Nothing was changed.",
  REVIEW_CLEARANCE_WRITE_FAILED: "The review decision could not be recorded. Nothing was changed. Try again in a moment.",
  RATE_LIMITED: "Too many requests at once. Wait a minute and try again.",
  /*
    Journey A1 (JOURNEY-MAP-2026-10-17 D-03, D-13). The checkout, portal and access refusals a
    customer can meet today. Each checkout refusal says that nothing was charged, because a
    refused purchase reads first as "did I just pay?", and each line points at the one next step
    that can change the answer -- never at a retry that cannot. `PILOT_ACCESS_REQUIRED` and
    `PADDLE_CUSTOMER_NOT_FOUND` used to fall through to the 403 and 409 status lines, which told
    the reader to sign in again and to reload: two retries that never succeed.
  */
  BILLING_LAUNCH_PENDING: "Plan purchase is not open, so nothing was charged. Access is arranged with us through the contact page.",
  BILLING_NOT_CONFIGURED: "Online payment is not configured, so nothing was charged. Access is arranged with us through the contact page.",
  BILLING_PLAN_ALREADY_ACTIVE: "This workspace already has this plan, so nothing was opened or charged. Manage it from Usage & billing in your workspace.",
  BILLING_SUBSCRIPTION_NEEDS_PORTAL: "This workspace's subscription is past due or paused, so nothing was opened or charged. Update the payment method or resume it in the subscription portal.",
  BILLING_RESUBSCRIBE_CONTACT: "This workspace's earlier subscription has ended, and a new one is set up with us so nothing is charged twice. Nothing was opened or charged. Write to support@tavonel.com and we will set it up.",
  BILLING_PLAN_CHANGE_REQUIRED: "This workspace already has a plan, so nothing was opened or charged. A different plan waits until the current one ends, or is arranged with us through the contact page.",
  WORKSPACE_HAS_MEMBERS: "This plan is for one person, and this workspace has other members or open invitations, so nothing was opened or charged. Revoke the other members and any open invitations under Members & invitations, then choose the plan again.",
  /* The checkout counts a workspace's members and invitations before it opens; a count that cannot be read refuses (503), never reads as one person. */
  WORKSPACE_MEMBERSHIP_READ_FAILED: "This workspace's members could not be read right now, so nothing was opened or charged. Try again in a moment.",
  WORKSPACE_INVITE_READ_FAILED: "This workspace's invitations could not be read right now, so nothing was opened or charged. Try again in a moment.",
  BILLING_OFFER_CONTACT_REQUIRED: "This plan is arranged with us rather than bought online, so nothing was charged. Use the contact page to set it up.",
  PROCESSING_QUALIFICATION_NOT_BILLABLE: "This workspace's source access covers a processing check, not paid use, so nothing was charged. Request source access for paid use before retrying.",
  PILOT_ACCESS_REQUIRED: "This account is not admitted to a TAVONEL workspace. Access is arranged with us through the contact page.",
  PADDLE_CUSTOMER_NOT_FOUND: "No payment is linked to this account, so there is no billing to manage. A payment made a moment ago appears here once it is confirmed.",
  /* W1-A1: the processing cohort (uploads, the remote MCP). Excluded is a fact about this workspace; config-invalid is ours to fix. */
  REMOTE_MCP_COHORT_EXCLUDED: "This workspace is not in the current pilot group, so this is not open to it yet. Access is arranged with us through the contact page.",
  REMOTE_MCP_COHORT_CONFIG_INVALID: "This is paused while we correct a configuration on our side. Nothing in your workspace changed.",
  /*
    GA gap 2: the daily processing spend stop. Honest about what happened (a safety limit on our
    side, not the customer's plan or file), what continues (documents already queued) and what was
    charged (nothing). No reset time: the stop lifts at RunPod's billing-day boundary, which this
    sentence cannot state accurately for every reader.
  */
  OCR_DAILY_SPEND_STOP: "New document processing is paused for today by a safety limit on our side. Documents already queued keep processing, and nothing was charged for this file. Please try again later.",
  OCR_SPEND_UNVERIFIED: "New document processing is paused by a safety limit on our side while we confirm today's usage. Documents already queued keep processing, and nothing was charged for this file. Please try again later.",
  /*
    FUNNEL-SIGNED-IN #1 (2026-11-09). The plan and free-evaluation refusals fell through to "This
    request was refused. (Reference ...)" at the exact moment a person reaches a limit. Each one now
    says which limit it was. The notice adds a link to the plans for every code in UPGRADE_CODES.
  */
  SUBSCRIPTION_REQUIRED: "This needs a paid plan. Nothing was changed.",
  STUDIO_SUBSCRIPTION_REQUIRED: "Your current plan does not include this. Nothing was changed.",
  /*
    WO-FIRST-5-MIN-1: these are per-file refusals. "Nothing was uploaded" read as the whole batch, so a
    batch summary said "3 of 5 files uploaded ... Why: ... Nothing was uploaded." about the same run.
  */
  TRIAL_FILE_LIMIT_EXCEEDED: "Your free evaluation has used all of its files, so this file was not uploaded.",
  TRIAL_PAGE_LIMIT_EXCEEDED: "This goes past the pages left in your free evaluation, so it was not uploaded.",
  TRIAL_FILE_TOO_LARGE: "This file is larger than the free evaluation accepts, so it was not uploaded.",
  /*
    The per-file ceiling, as the capability route names it (413 `SOURCE_EXCEEDS_PROCESSING_CEILING`,
    carrying `limit`). It had no row here, so the most ordinary refusal in intake -- a manual larger
    than the deployment processes -- was answered "This request was refused. (Reference
    SOURCE_EXCEEDS_PROCESSING_CEILING.)" with no next step. The numbers are the ceiling's own.
  */
  SOURCE_EXCEEDS_PROCESSING_CEILING: `This file is larger than TAVONEL processes (each file can be up to ${PER_FILE_CEILING_PHRASE}). Split it into shorter files first, or connect the source system instead of uploading it directly.`,
  TRIAL_ARCHIVE_NOT_INCLUDED: "ZIP archives are not part of the free evaluation. Choose the files inside it instead.",
  TRIAL_FEATURE_NOT_INCLUDED: "This is not part of the free evaluation.",
  TRIAL_WORLD_LIMIT_REACHED: "Your free evaluation has already used its one World.",
  TRIAL_COMPILE_SET_TOO_LARGE: TRIAL_COMPILE_SET_REFUSAL,
  /* WO-TRIAL-P0: earlier compiles each ended in a version that needs review, which cannot be activated. A person is the next step, not a plan. */
  TRIAL_COMPILE_ATTEMPTS_EXHAUSTED: "Your free evaluation cannot start another compile: its earlier compiles each need review before they can be used, so nothing new was started. Write to support@tavonel.com and we will look at them with you.",
  TRIAL_LIMIT_REACHED: "Your free evaluation has reached one of its limits.",
  TRIAL_NOT_ACTIVE: "Your free evaluation has ended.",
  /*
    WO-FIRST5-P1 review (P-2): the bootstrap refusals a free evaluation can start with. Their status lines
    said "Wait a minute and try again" (429) and "Sign in again" (403), neither of which changes the answer.
  */
  TRIAL_REVIEW_REQUIRED: "Your free evaluation needs a check by a person on our side before it can start, so it will not clear in a few minutes. Write to us through the contact page and we will look at it.",
  TRIAL_DEVICE_ALREADY_USED: "A free evaluation has already been used on this device, so another one cannot start. Choose a plan to continue, or write to us through the contact page if this is wrong.",
  TRIAL_DISABLED: "Free evaluations are not open right now, so none was started. Choose a plan to continue, or write to us through the contact page.",
  TRIAL_NOT_AVAILABLE: "A free evaluation is not available for this account, so none was started. Choose a plan to continue, or write to us through the contact page.",
  GOOGLE_SIGN_IN_REQUIRED: "The free evaluation starts only for an account created with Google sign-in, so none was started for this one. To evaluate, sign out and use Google with a different address, or write to us through the contact page. You can also choose a plan.",
  TRIAL_AI_ACCESS_CHECK_FAILED: "We could not check your free evaluation limits, so nothing ran. Try again in a minute.",
  /* WO-CAT-8: the plan meters. Each says which allowance it was and what changes the answer; no number is stated here. */
  STORAGE_ALLOWANCE_EXHAUSTED: "This workspace has used its plan's storage allowance, so this file was not added. Delete sources the workspace no longer needs to make room.",
  KQU_ALLOWANCE_EXHAUSTED: "This workspace has used its plan's knowledge queries for this month, so nothing was asked. The allowance renews on the first day of next month (UTC).",
};

/** Refusals a plan can lift. Their sentence is shown with a link to /pricing. */
const UPGRADE_CODES: readonly string[] = [
  "SUBSCRIPTION_REQUIRED", "STUDIO_SUBSCRIPTION_REQUIRED", "TRIAL_FILE_LIMIT_EXCEEDED",
  "TRIAL_PAGE_LIMIT_EXCEEDED", "TRIAL_FILE_TOO_LARGE", "TRIAL_ARCHIVE_NOT_INCLUDED",
  "TRIAL_FEATURE_NOT_INCLUDED", "TRIAL_WORLD_LIMIT_REACHED", "TRIAL_COMPILE_SET_TOO_LARGE", "TRIAL_LIMIT_REACHED", "TRIAL_NOT_ACTIVE",
];

/**
 * Whether a notice carries a refusal a plan can lift. Read off the sentence rather than the code
 * because the workspace composes its notices as text ("Activation failed. <sentence> ..."), and the
 * sentences are this module's own constants, so the match cannot drift from the copy.
 */
export function offersUpgrade(notice: string): boolean {
  return UPGRADE_CODES.some((code) => notice.includes(FAILURE_COPY[code]!));
}

/** What to say when the code is not one we have written a sentence for. */
function byStatus(status: number): string {
  if (status === 401 || status === 403) return "Your session no longer has access to this. Sign in again.";
  if (status === 404) return "That record is no longer in this workspace.";
  if (status === 409) return "Something else changed this first. Reload and look again.";
  if (status === 429) return "Too many requests at once. Wait a minute and try again.";
  if (status >= 500) return "Our servers could not complete this. Nothing was changed.";
  return "This request was refused.";
}

/**
 * The customer-facing sentence for a failed workspace request.
 *
 * `code` is whatever the route returned, or null when it returned none. The reference is
 * appended only when the code is one we have no sentence for -- so a reader sees plain English
 * for everything we understand, and English plus a reference for everything we do not.
 */
export function failureSentence(code: string | null | undefined, status: number): string {
  if (code && FAILURE_COPY[code]) return FAILURE_COPY[code];
  const sentence = byStatus(status);
  return code ? `${sentence} (Reference ${code}.)` : sentence;
}

/** Codes that mean "this file set is too large to compile": deterministic, so never offered as a retry. */
export const SIZE_LIMIT_FAILURE_CODES: readonly string[] = ["JSON_TOO_LARGE", "CORE_OUTPUT_TOO_LARGE"];

export function isSizeLimitFailure(code: string | null | undefined): boolean {
  return Boolean(code && SIZE_LIMIT_FAILURE_CODES.includes(code));
}

export type SizeLimitFailureCopy = {
  sentence: string; measured: string; largest: string; counts: string;
  /** The read stopped at the bound, so only "more than the bound" was measured, never an exact size. */
  exceeded: (bound: string) => string;
  /** Words for the counts an event may carry. A count with no word here is not shown: its key is internal. */
  countLabels: Readonly<Record<string, string>>;
};

/*
  Which language a workspace sentence is written in is the page's, never the browser's.

  These helpers used to take `navigator.languages`, so an English workspace opened in a Korean
  browser printed Korean refusal copy beside English headings (founder, 2026-11-10,
  cjob-fac5555a). The page says what language it is in on `<html lang>`: `en` from the root
  layout, `ko` from `app/ko/document-lang.tsx`. There is no Korean workspace today, so every
  workspace caller gets `en`; the Korean rows stay for the page that will be.
*/
export type PageLocale = "en" | "ko";

/** The language of the page being shown, read from `<html lang>`. English when there is no document. */
export function pageLocale(): PageLocale {
  return typeof document !== "undefined" && document.documentElement.lang.toLowerCase().startsWith("ko") ? "ko" : "en";
}

/** Every code this module has a sentence for, so a test can hold each one to the page's language. */
export const FAILURE_COPY_CODES: readonly string[] = Object.keys(FAILURE_COPY);

const SIZE_LIMIT_COPY: Record<PageLocale, SizeLimitFailureCopy> = {
  en: {
    sentence: FAILURE_COPY.CORE_OUTPUT_TOO_LARGE!,
    measured: "Measured size",
    largest: "Largest parts of the output",
    counts: "What the output held",
    exceeded: (bound) => `exceeded the ${bound} byte limit`,
    countLabels: { documents: "documents", regions: "source regions", evidence: "evidence regions", claims: "statements",
      entities: "entities", relations: "relations", contradictions: "possible conflicts", contradictionPairs: "possible conflicts",
      files: "output files", packageFiles: "output files" },
  },
  ko: {
    sentence: "이 파일들을 컴파일한 결과가 World 하나에 담을 수 있는 크기보다 커서 아무것도 저장하지 않았습니다. 같은 파일로 다시 실행해도 결과는 같습니다. 파일을 더 적게 골라 작은 묶음으로 나누어 컴파일하세요. 파일 하나만으로 이렇게 된다면 아래 참조 번호를 보내 주세요.",
    measured: "측정한 크기",
    largest: "출력에서 가장 큰 부분",
    counts: "출력에 담긴 항목",
    exceeded: (bound) => `${bound} 바이트 상한 초과`,
    countLabels: { documents: "문서", regions: "원문 영역", evidence: "근거 영역", claims: "진술", entities: "개체", relations: "관계",
      contradictions: "충돌 후보", contradictionPairs: "충돌 후보", files: "출력 파일", packageFiles: "출력 파일" },
  },
};

/**
 * The compile panel's copy for a size refusal, in the page's language. The sentence carries no
 * numbers; the measured ones are shown beside it as detail.
 */
export function sizeLimitFailureCopy(locale: PageLocale = "en"): SizeLimitFailureCopy {
  return SIZE_LIMIT_COPY[locale];
}

const ORIGIN_UNPROVEN_COPY: Record<PageLocale, (names: string) => string> = {
  en: (names) => `These files have no upload record we can verify, so nothing was processed: ${names}. Retrying gives the same result. Upload them again, then select the new uploads.`,
  ko: (names) => `다음 파일은 확인할 수 있는 업로드 기록이 없어 처리하지 않았습니다: ${names}. 다시 시도해도 결과는 같습니다. 이 파일을 다시 업로드한 뒤 새로 올린 파일을 선택하세요.`,
};

/** CUSTOMER_SOURCE_ORIGIN_UNPROVEN, naming the files the server listed, in the page's language. */
export function originUnprovenCopy(names: readonly string[], locale: PageLocale = "en"): string {
  return ORIGIN_UNPROVEN_COPY[locale](names.join(", "));
}

/** A blocker no retry can clear: the reader left a review package, and the stored result is immutable (F1). */
export const REUPLOAD_ONLY_BLOCKER_REASONS: readonly string[] = ["READING_NEEDS_OPERATOR_REVIEW"];

export type BlockedPanelCopy = {
  /** The panel title while the job waits on the customer. "Reading the sources." was untrue (F4). */
  title: string;
  /** Said under the Retry button when it is off because every retryable-looking file is reupload-only. */
  reupload: (count: number) => string;
  /** The window BLOCKED_DECISION_EXPIRY_MS sets (F2). */
  expiry: string;
};

const BLOCKED_PANEL_COPY: Record<PageLocale, BlockedPanelCopy> = {
  en: {
    title: "Waiting for your decision.",
    reupload: (count) => count === 1
      ? "Retry does not read this file again. Remove it, then upload it again."
      : `Retry does not read these ${count} files again. Remove them, then upload them again.`,
    expiry: "If nothing is chosen within 7 days, this compile stops.",
  },
  ko: {
    title: "결정을 기다리고 있습니다.",
    reupload: (count) => count === 1
      ? "다시 시도해도 이 파일은 다시 읽지 않습니다. 제거한 뒤 다시 올려 주세요."
      : `다시 시도해도 이 파일 ${count}개는 다시 읽지 않습니다. 제거한 뒤 다시 올려 주세요.`,
    expiry: "7일 안에 선택하지 않으면 이 컴파일은 멈춥니다.",
  },
};

/** The compile panel's copy for a job waiting on the customer's blocker decision, in the page's language. */
export function blockedPanelCopy(locale: PageLocale = "en"): BlockedPanelCopy {
  return BLOCKED_PANEL_COPY[locale];
}

/*
  D0 2026-11-09 R2: a 12-page scan settled review_required and the review queue printed
  `CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_<sha256>:claims=216:pairs=23220` at the customer.
  Core writes these two codes in one shape (akc_product_core/semantics.py,
  `ContradictionGroupOverflow.review_reason`): the group is over its own pair bound, or the compile's
  shared pair budget was spent on other topics first. The only numbers said are the two the string
  carries. Any other code, or a string not in exactly that shape, gets no sentence and is shown raw.
*/
const CONTRADICTION_REASON = /^(CONTRADICTION_GROUP_TOO_LARGE|CONTRADICTION_PAIR_BUDGET_EXCEEDED):[^:\s]+:claims=(\d+):pairs=(\d+)$/;

const REVIEW_REASON_COPY: Record<PageLocale, {
  reference: string;
  CONTRADICTION_GROUP_TOO_LARGE: (claims: string, pairs: string) => string;
  CONTRADICTION_PAIR_BUDGET_EXCEEDED: (claims: string, pairs: string) => string;
}> = {
  en: {
    reference: "Reference",
    CONTRADICTION_GROUP_TOO_LARGE: (claims, pairs) =>
      `${claims} statements on one topic may conflict with each other. Comparing them takes ${pairs} checks, which is more than this compile checks automatically, so a person needs to review them. Open the review to decide.`,
    CONTRADICTION_PAIR_BUDGET_EXCEEDED: (claims, pairs) =>
      `${claims} statements on one topic may conflict with each other. This compile had already used its automatic checks on other topics, so these ${pairs} checks were left for a person. Open the review to decide.`,
  },
  ko: {
    reference: "참조",
    CONTRADICTION_GROUP_TOO_LARGE: (claims, pairs) =>
      `한 주제에 서로 어긋날 수 있는 진술이 ${claims}개 있습니다. 비교에 ${pairs}번의 확인이 필요해 이번 컴파일이 자동으로 확인하는 한도를 넘었으므로 사람이 검토해야 합니다. 검토 화면을 열어 결정하세요.`,
    CONTRADICTION_PAIR_BUDGET_EXCEEDED: (claims, pairs) =>
      `한 주제에 서로 어긋날 수 있는 진술이 ${claims}개 있습니다. 이번 컴파일은 다른 주제에서 자동 확인 한도를 이미 써서 이 ${pairs}번의 확인을 사람이 검토하도록 남겼습니다. 검토 화면을 열어 결정하세요.`,
  },
};

/**
 * The plain sentence for a recorded review reason, or null when the reason is not one we have
 * written a sentence for (the caller then shows the raw string, as before). `reference` labels the
 * raw string, which the caller always keeps on screen beside the sentence.
 */
export function reviewReasonCopy(value: string, locale: PageLocale = "en"): { sentence: string; reference: string } | null {
  const match = CONTRADICTION_REASON.exec(value);
  if (!match) return null;
  const copy = REVIEW_REASON_COPY[locale];
  const format = (digits: string) => Number(digits).toLocaleString(locale === "ko" ? "ko-KR" : "en-US");
  const code = match[1] as "CONTRADICTION_GROUP_TOO_LARGE" | "CONTRADICTION_PAIR_BUDGET_EXCEEDED";
  return { sentence: copy[code](format(match[2]), format(match[3])), reference: copy.reference };
}

/*
  Honest count lines for a compiled World (WO-ENT-UX-1). Both read only counts the payload already
  carries; neither invents a threshold.

  - `topics` is `null` when the engine has no Topic concept (Core V2: `topicConcept: "not_in_engine"`).
    A literal 0 there read as "looked for topics, found none", so the topic phrase is left out
    rather than printed as a number. `undefined` (an older stored candidate) is treated the same.
  - "Validation: Passed" beside zero entities, with claims present, is true and still easy to
    misread as "the engine understood the documents". The note says what the counts say and no more.
*/
export const NO_ENTITIES_NOTE =
  "No entities were identified in this run; the engine may have found none or its patterns did not match.";

export function noEntitiesNote(counts: { claims: number; entities: number }): string | null {
  return counts.claims > 0 && counts.entities === 0 ? NO_ENTITIES_NOTE : null;
}

/*
  WO-FIRST-5-MIN-1. A compile that settles needing review is not active, and for a reason that is a defect of the
  package it cannot be: the promote route and the Activate button both ask `evaluateActivationGate`
  (lib/review-clearance.ts), which opens a `review_required` candidate only for contradiction-family reasons that a
  person has each decided (owner decision 2026-12-10, docs/adr/0011). The notice used to name the collection id and say
  "Download and inspect it", and the Activate button sat disabled with no word about why -- the
  home screen's "Review & activate" led to a control that could never open. No line here advises
  splitting the sources (see the review-reason copy above): separate compiles are never compared.
*/
export function reviewPackageNotice(reasons: number): string {
  if (reasons > 0) {
    return reasons === 1
      ? "This compile finished with 1 reason that needs review, so nothing is active. Open Review to see it."
      : `This compile finished with ${reasons} reasons that need review, so nothing is active. Open Review to see them.`;
  }
  return "This compile finished and needs review, so nothing is active. Open Review to see why.";
}

/*
  Owner decision 2026-12-10 (docs/adr/0011-world-above-one-part.md, Amendment 2026-12-10): a version held back for a
  problem with its files still cannot be activated from the workspace, and one held back only for contradictions can
  be, once a person has reviewed and accepted each of them. This line is shown for either, so it says both.
*/
export const REVIEW_REQUIRED_ACTIVATION_NOTE =
  "A version held back for a problem with its files cannot be activated from the workspace; one held back only for contradictions can be, once you review and accept each one. Its reasons are in the review queue above.";

export function compiledWorldReadyNotice(counts: {
  documents: number; topics?: number | null; entities: number; claims: number; relations: number;
}): string {
  const topics = typeof counts.topics === "number" ? `${counts.topics} topics, ` : "";
  return `Compiled World ready from ${counts.documents} documents: ${topics}${counts.entities} entities, ${counts.claims} claims and ${counts.relations} relations.`;
}

/** The Retry control under a failed compile. */
export function retryPanelCopy(locale: PageLocale = "en"): { action: string; readableOnly: string; grouped: string } {
  return locale === "ko" ? {
    action: "컴파일 다시 시도",
    readableOnly: "다시 시도하면 읽기에 성공한 파일만 컴파일합니다.",
    grouped: "이 컴파일은 더 큰 실행의 일부라서 따로 다시 시도할 수 없습니다.",
  } : {
    action: "Retry compile",
    readableOnly: "Retrying compiles only the sources that were read.",
    grouped: "This compile belongs to a larger run, so it cannot be retried on its own.",
  };
}
