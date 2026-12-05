/*
  WO-CN-08 — the words of the This-computer, limits, plan and approval screens, in English and Korean, as data.

  What is NOT here: the consent sentences (lib/connect/consent.ts and consent-ko.ts, fixed wording, looked up by id), and any
  figure (every number on a screen is filled from the quote or the grant by the screen). What is here is labels, headings, status
  words and the plain-language form of the failure codes a port can return.

  lib/connect/ui/connect-ui.test.ts holds: the same keys in both locales (the type does it at compile time, the test at run time), a Korean
  line for every error code the sample port can return, and no digit in any fixed string.
*/

import type { ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import { CONNECT_ERRORS } from "@/lib/connect/error-codes";
import type { EnvelopeFieldProblem } from "@/lib/connect/envelope";
import type { Blocker } from "@/lib/connect/approval";
import type { IngestPlanState, ShareWithAgent, RoutePolicy, SkipReason } from "@/lib/connect/contracts";

export type UiCopy = {
  lang: ConnectLocale;
  sample: { badge: string; note: string };
  unavailable: { title: string; text: string; link: string };
  computer: {
    title: string;
    none: string;
    noneLink: string;
    status: { active: string; expired: string; disconnected: string };
    lastSeen: (when: string) => string;
    neverSeen: string;
    folders: string;
    noFolders: string;
    usage: string;
    used: (used: string, limit: string) => string;
    files: string;
    data: string;
    credits: string;
    validUntil: (date: string) => string;
    limits: string;
    changeLimits: string;
    save: string;
    saving: string;
    saved: string;
    cancel: string;
    assistantTitle: string;
    shareLevel: Record<ShareWithAgent, string>;
    policyTitle: string;
    policy: Record<RoutePolicy, string>;
    disconnect: string;
    disconnectConfirm: string;
    disconnectNow: string;
    disconnected: string;
    expiredNote: string;
    loading: string;
  };
  fields: { maxFiles: string; gigabytes: string; maxCredits: string; maxCreditsPerPlan: string; validUntil: string; unitGb: string };
  problems: Record<EnvelopeFieldProblem, string>;
  plans: {
    title: string;
    none: string;
    state: Record<IngestPlanState, string>;
    review: string;
    close: string;
    itemsLine: (items: string, size: string) => string;
  };
  plan: {
    routes: string;
    cloud_native: string;
    cloud_ocr: string;
    local_native: string;
    skipped: string;
    needsDecision: string;
    itemsCount: (n: string) => string;
    pages: (n: string) => string;
    creditsRange: (estimate: string, max: string) => string;
    usdMax: (amount: string) => string;
    noCost: string;
    skipReason: Record<SkipReason, string>;
    allowance: string;
    pagesLeft: (n: string) => string;
    coveredNow: string;
    needsMore: string;
    allFits: string;
    covered: (items: string, pages: string, credits: string) => string;
    more: (items: string, pages: string, credits: string) => string;
    limitedBy: { pages: string; files: string; envelope: string };
    quoteExpires: (when: string) => string;
    quoteExpired: string;
    requote: string;
    requoting: string;
    consentsTitle: string;
    consentCheck: (route: string) => string;
    scopeTitle: string;
    scopeAll: string;
    scopeCovered: (items: string) => string;
    approve: string;
    approving: string;
    approved: string;
    itemsTitle: string;
    itemsMore: (shown: string, total: string) => string;
    neutralNamesNote: string;
    optionTopUp: string;
    optionUpgrade: string;
    optionRaise: string;
    optionSkip: (n: string) => string;
    blocker: (blocker: Blocker, routeLabel: (route: string) => string) => string;
  };
  device: {
    title: string;
    lead: string;
    codeLabel: string;
    codeHelp: string;
    check: string;
    checking: string;
    nameLabel: string;
    unverified: string;
    expiresNote: string;
    chooseTitle: string;
    allow: string;
    deny: string;
    working: string;
    allowed: string;
    denied: string;
    backToWorkspace: string;
    codeShape: string;
    policyFirst: string;
  };
  errors: Partial<Record<ConnectErrorCode, { message: string; next: string }>>;
  genericError: { message: string; next: string };
  technical: string;
};

const EN: UiCopy = {
  lang: "en",
  sample: { badge: "Sample data", note: "These screens show made-up sample data so they can be reviewed. Nothing here is your account." },
  unavailable: {
    title: "Not open for your account yet",
    text: "Connecting a computer is not switched on for your account yet. Nothing is wrong on your side.",
    link: "Back to Connect your AI app",
  },
  computer: {
    title: "This computer",
    none: "No computer is connected to your account.",
    noneLink: "How to connect one",
    status: { active: "Connected", expired: "Connection ended", disconnected: "Disconnected" },
    lastSeen: (when) => `Last heard from ${when}`,
    neverSeen: "Not heard from yet",
    folders: "Folders added on that computer",
    noFolders: "No folder added yet",
    usage: "Used so far",
    used: (used, limit) => `${used} of ${limit}`,
    files: "Files",
    data: "Data",
    credits: "Credits",
    validUntil: (date) => `Connected until ${date}`,
    limits: "Limits for this computer",
    changeLimits: "Change limits",
    save: "Save limits",
    saving: "Saving",
    saved: "Limits saved.",
    cancel: "Cancel",
    assistantTitle: "What your AI assistant sees",
    shareLevel: { aggregates: "Counts and totals only", names: "Names of the files I selected", redacted_content: "Short excerpts, with password-like text masked" },
    policyTitle: "Where files can go",
    policy: { cloud_allowed: "TAVONEL cloud route, after I approve a plan", local_only: "Keep every file on this computer" },
    disconnect: "Disconnect this computer",
    disconnectConfirm: "Disconnect this computer?",
    disconnectNow: "Disconnect now",
    disconnected: "This computer is disconnected.",
    expiredNote: "This computer's connection has run past its end date. Change the limits to extend it.",
    loading: "Loading",
  },
  fields: {
    maxFiles: "Most files",
    gigabytes: "Most data",
    maxCredits: "Most credits",
    maxCreditsPerPlan: "Most credits in one plan",
    validUntil: "Connected until",
    unitGb: "GB",
  },
  problems: {
    required: "Enter a value.",
    not_whole: "Use digits only.",
    too_small: "This has to be more than zero.",
    per_plan_over_total: "One plan cannot use more than the total.",
    date_invalid: "Choose a real date.",
    date_past: "Choose a date that has not passed.",
    too_large: "This number is too large.",
  },
  plans: {
    title: "Plans from this computer",
    none: "No plan yet. A plan appears here after the bridge scans a folder and asks for approval.",
    state: { draft: "Being prepared", proposed: "Waiting for you", approved: "Approved", transferring: "Sending", paused: "Paused", complete: "Done", withdrawn: "Withdrawn", expired: "Expired" },
    review: "Review plan",
    close: "Close",
    itemsLine: (items, size) => `${items} files, ${size}`,
  },
  plan: {
    routes: "Where each file goes",
    cloud_native: "TAVONEL cloud",
    cloud_ocr: "TAVONEL cloud, scanned files",
    local_native: "This computer",
    skipped: "Skipped",
    needsDecision: "Needs your choice",
    itemsCount: (n) => `${n} files`,
    pages: (n) => `${n} pages`,
    creditsRange: (estimate, max) => `${estimate} credits expected, at most ${max}`,
    usdMax: (amount) => `at most ${amount}`,
    noCost: "No credits",
    skipReason: {
      encrypted: "Locked with a password",
      secret: "Looks like a secret or key",
      oversize: "Too large",
      empty: "Empty",
      duplicate: "A copy of another file",
      excluded_by_policy: "Left out by your settings",
      type_not_accepted: "Type not accepted",
      needs_text_recognition_on_this_computer: "Needs text recognition this computer cannot do",
      cloud_route_not_chosen: "Cloud route not chosen",
    },
    allowance: "What your account covers",
    pagesLeft: (n) => `${n} pages left in this period`,
    coveredNow: "Covered now",
    needsMore: "Needs more",
    allFits: "The whole plan fits what your account and your limits allow.",
    covered: (items, pages, credits) => `${items} files, ${pages} pages, ${credits} credits`,
    more: (items, pages, credits) => `${items} files, ${pages} pages, ${credits} credits`,
    limitedBy: { pages: "Your included pages run out first.", files: "Your included files run out first.", envelope: "The limits you set for this computer run out first." },
    quoteExpires: (when) => `This quote is good until ${when}. It reserves nothing and charges nothing.`,
    quoteExpired: "This quote has expired. Get a new one and review it before approving.",
    requote: "Get a new quote",
    requoting: "Getting a new quote",
    consentsTitle: "Agree to each route",
    consentCheck: (route) => `I agree: ${route}`,
    scopeTitle: "What to approve",
    scopeAll: "The whole plan",
    scopeCovered: (items) => `Only the ${items} files that fit now`,
    approve: "Approve plan",
    approving: "Approving",
    approved: "Approved. Nothing is sent until your computer starts the transfer, and you can pause or cancel it.",
    itemsTitle: "Files in this plan",
    itemsMore: (shown, total) => `Showing ${shown} of ${total} files.`,
    neutralNamesNote: "File names are hidden here because your AI assistant does not see names. Change that under This computer.",
    optionTopUp: "Buying extra pages is not available yet.",
    optionUpgrade: "See plans",
    optionRaise: "Raise this computer's limits",
    optionSkip: (n) => `Leave ${n} files for later`,
    blocker: (blocker, routeLabel) => {
      switch (blocker.kind) {
        case "no_quote": return "This plan has no quote yet.";
        case "quote_expired": return "The quote has expired. Get a new one.";
        case "consent_missing": return `Agree to this route first: ${routeLabel(blocker.route)}.`;
        case "requote_needed": return "You agreed to a route after this quote was made. Get a new quote that counts it.";
        case "choose_scope": return "Part of this plan does not fit. Choose what to approve.";
        case "scope_not_allowed": return "That choice does not apply to this plan.";
        case "nothing_to_send": return "There is nothing in this plan to approve.";
        case "plan_not_open": return "This plan is not waiting for approval.";
      }
    },
  },
  device: {
    title: "Connect a computer",
    lead: "Enter the code the computer shows, check the name it gives itself, and choose what it may use.",
    codeLabel: "Code shown on the computer",
    codeHelp: "Letters and digits, with a hyphen.",
    check: "Check code",
    checking: "Checking",
    nameLabel: "Name the computer gave itself",
    unverified: "The computer chose this name; TAVONEL has not verified it.",
    expiresNote: "Approve before this code runs out.",
    chooseTitle: "What this computer may use",
    allow: "Allow this computer",
    deny: "Do not allow",
    working: "Working",
    allowed: "This computer is connected.",
    denied: "You declined. The computer was not connected.",
    backToWorkspace: "Open your workspace",
    codeShape: "Enter the code exactly as the computer shows it.",
    policyFirst: "Choose where files can go before you allow this computer.",
  },
  // Everything else reads the one English table (error-codes.ts); this line is written for a person editing limits, not for a tool.
  errors: { INPUT_INVALID: { message: "TAVONEL could not accept one of the values.", next: "Check the fields above and try again. Nothing was changed." } },
  genericError: { message: "TAVONEL could not finish that.", next: "Wait a moment and try again. Nothing was changed." },
  technical: "Technical details",
};

const KO_ERRORS: Partial<Record<ConnectErrorCode, { message: string; next: string }>> = {
  FLAG_OFF: { message: "이 기능은 아직 회원님 계정에 켜져 있지 않습니다.", next: "계정에는 문제가 없습니다. 지금은 웹 워크스페이스를 사용하세요." },
  UNAVAILABLE: { message: "TAVONEL이 지금은 응답하지 못했습니다.", next: "잠시 뒤에 다시 시도하세요. 바뀐 것은 없습니다." },
  RATE_LIMITED: { message: "지금은 TAVONEL이 허용하는 것보다 빠르게 요청하고 있습니다.", next: "잠시 기다렸다가 다시 시도하세요." },
  INPUT_INVALID: { message: "TAVONEL이 받을 수 없는 내용이 있었습니다.", next: "입력한 값을 확인하고 다시 시도하세요." },
  NOT_FOUND: { message: "TAVONEL이 찾을 수 없었습니다.", next: "이 계정의 항목인지 확인하거나 목록을 새로 불러오세요." },
  GRANT_REVOKED: { message: "이 컴퓨터는 TAVONEL 계정에서 연결이 끊어졌습니다.", next: "더 이상 아무것도 전송되지 않습니다. 다시 연결하려면 Connect 페이지의 로그인 명령을 실행하세요." },
  GRANT_EXPIRED: { message: "이 컴퓨터의 연결이 종료일을 넘었습니다.", next: "워크스페이스에서 연결을 연장한 뒤 계속하세요." },
  PLAN_NOT_FOUND: { message: "그 계획은 더 이상 이 컴퓨터에 없습니다.", next: "폴더를 다시 훑어 새 계획을 만드세요." },
  QUOTE_STALE: { message: "이 계획의 가격이 오래되었습니다.", next: "새 견적을 받아 검토한 뒤 승인하세요." },
  PROPOSAL_PREVIEW_CHANGED: { message: "회원님이 본 뒤에 계획이 바뀌었습니다.", next: "계획을 다시 열어 바뀐 내용을 검토한 뒤 승인하세요." },
  INTAKE_PRICE_STALE: { message: "마지막으로 본 뒤에 가격이 바뀌었습니다.", next: "새 견적을 검토한 뒤 다시 승인하세요." },
  CONSENT_ROUTE_MISSING: { message: "계획에 아직 동의하지 않은 경로가 있습니다.", next: "계획이 쓰는 경로마다 동의한 뒤 다시 제출하세요." },
  NEEDS_ALLOWANCE: { message: "이번 기간에 계정에 포함된 페이지를 모두 사용해서 전송이 멈췄습니다. 이미 보낸 파일은 계속 처리됩니다.", next: "결제 페이지에서 업그레이드한 뒤 계속하세요. 먼저 새 견적이 표시됩니다." },
  ENVELOPE_EXCEEDED: { message: "이 컴퓨터에 정한 한도를 넘게 됩니다.", next: "워크스페이스에서 한도를 올리거나 계획의 일부만 보내세요." },
  NOT_APPROVED: { message: "아직 이 계획을 승인하지 않았으므로 아무것도 전송되지 않았습니다.", next: "워크스페이스에서 계획을 열어 승인하세요." },
  PLAN_APPROVAL_EXPIRED: { message: "파일이 전송되기 전에 이 계획의 승인 시간이 지났습니다.", next: "계획을 열어 다시 승인하세요." },
  DEVICE_CODE_EXPIRED: { message: "승인 코드를 쓰기 전에 시간이 지났습니다.", next: "컴퓨터에서 로그인을 다시 시작해 새 코드를 받으세요." },
  DEVICE_CODE_USED: { message: "이 승인 코드는 이미 사용되었습니다.", next: "컴퓨터에서 로그인을 다시 시작해 새 코드를 받으세요." },
  DEVICE_LOGIN_DENIED: { message: "연결 요청이 거절되었습니다.", next: "실수였다면 컴퓨터에서 로그인을 다시 시작하세요." },
  TRIAL_LOCAL_ONLY: { message: "현재 계정은 이 컴퓨터에서 훑고 만들 수는 있지만 TAVONEL로 파일을 보낼 수는 없습니다.", next: "파일을 보내려면 결제 페이지에서 업그레이드하거나, 이 컴퓨터에서 계속 작업하세요." },
};

const KO: UiCopy = {
  lang: "ko",
  sample: { badge: "샘플 데이터", note: "이 화면은 검토를 위해 만든 샘플 데이터를 보여 줍니다. 여기 있는 것은 회원님의 계정이 아닙니다." },
  unavailable: {
    title: "아직 회원님 계정에는 열려 있지 않습니다",
    text: "컴퓨터 연결이 아직 회원님 계정에 켜져 있지 않습니다. 회원님 쪽에는 문제가 없습니다.",
    link: "AI 앱 연결 페이지로 돌아가기",
  },
  computer: {
    title: "이 컴퓨터",
    none: "계정에 연결된 컴퓨터가 없습니다.",
    noneLink: "연결하는 방법",
    status: { active: "연결됨", expired: "연결 기간 종료", disconnected: "연결 끊김" },
    lastSeen: (when) => `마지막 응답 ${when}`,
    neverSeen: "아직 응답이 없습니다",
    folders: "그 컴퓨터에 추가한 폴더",
    noFolders: "추가한 폴더가 아직 없습니다",
    usage: "지금까지 사용한 양",
    used: (used, limit) => `${limit} 중 ${used}`,
    files: "파일",
    data: "데이터",
    credits: "크레딧",
    validUntil: (date) => `${date}까지 연결`,
    limits: "이 컴퓨터의 한도",
    changeLimits: "한도 바꾸기",
    save: "한도 저장",
    saving: "저장하는 중",
    saved: "한도를 저장했습니다.",
    cancel: "취소",
    assistantTitle: "AI 어시스턴트가 보는 것",
    shareLevel: { aggregates: "개수와 합계만", names: "내가 선택한 파일의 이름", redacted_content: "비밀번호·키처럼 보이는 글을 가린 짧은 발췌문" },
    policyTitle: "파일이 갈 수 있는 곳",
    policy: { cloud_allowed: "계획을 승인한 뒤 TAVONEL 클라우드 경로", local_only: "모든 파일을 이 컴퓨터에만 두기" },
    disconnect: "이 컴퓨터 연결 끊기",
    disconnectConfirm: "이 컴퓨터의 연결을 끊을까요?",
    disconnectNow: "지금 연결 끊기",
    disconnected: "이 컴퓨터는 연결이 끊어졌습니다.",
    expiredNote: "이 컴퓨터의 연결이 종료일을 넘었습니다. 한도를 바꿔서 연장하세요.",
    loading: "불러오는 중",
  },
  fields: {
    maxFiles: "최대 파일 수",
    gigabytes: "최대 데이터 양",
    maxCredits: "최대 크레딧",
    maxCreditsPerPlan: "계획 하나에 쓸 최대 크레딧",
    validUntil: "연결 기한",
    unitGb: "GB",
  },
  problems: {
    required: "값을 입력하세요.",
    not_whole: "숫자만 입력하세요.",
    too_small: "양수여야 합니다.",
    per_plan_over_total: "계획 하나가 전체보다 많이 쓸 수는 없습니다.",
    date_invalid: "실제 있는 날짜를 고르세요.",
    date_past: "지나지 않은 날짜를 고르세요.",
    too_large: "숫자가 너무 큽니다.",
  },
  plans: {
    title: "이 컴퓨터의 계획",
    none: "아직 계획이 없습니다. 브리지가 폴더를 훑고 승인을 요청하면 여기에 나타납니다.",
    state: { draft: "준비 중", proposed: "회원님의 승인 대기", approved: "승인됨", transferring: "전송 중", paused: "일시 중지", complete: "완료", withdrawn: "철회됨", expired: "기한 지남" },
    review: "계획 검토",
    close: "닫기",
    itemsLine: (items, size) => `파일 ${items}개, ${size}`,
  },
  plan: {
    routes: "파일별 경로",
    cloud_native: "TAVONEL 클라우드",
    cloud_ocr: "TAVONEL 클라우드, 스캔 파일",
    local_native: "이 컴퓨터",
    skipped: "건너뜀",
    needsDecision: "선택이 필요함",
    itemsCount: (n) => `파일 ${n}개`,
    pages: (n) => `${n}페이지`,
    creditsRange: (estimate, max) => `예상 ${estimate}크레딧, 최대 ${max}크레딧`,
    usdMax: (amount) => `최대 ${amount}`,
    noCost: "크레딧 없음",
    skipReason: {
      encrypted: "암호로 잠겨 있음",
      secret: "비밀번호나 키로 보임",
      oversize: "너무 큼",
      empty: "비어 있음",
      duplicate: "다른 파일의 사본",
      excluded_by_policy: "설정에 따라 제외됨",
      type_not_accepted: "받지 않는 형식",
      needs_text_recognition_on_this_computer: "이 컴퓨터에서 할 수 없는 문자 인식이 필요함",
      cloud_route_not_chosen: "클라우드 경로를 선택하지 않음",
    },
    allowance: "계정이 포함하는 범위",
    pagesLeft: (n) => `이번 기간에 ${n}페이지 남음`,
    coveredNow: "지금 포함됨",
    needsMore: "더 필요함",
    allFits: "계획 전체가 계정과 회원님의 한도 안에 들어갑니다.",
    covered: (items, pages, credits) => `파일 ${items}개, ${pages}페이지, ${credits}크레딧`,
    more: (items, pages, credits) => `파일 ${items}개, ${pages}페이지, ${credits}크레딧`,
    limitedBy: { pages: "포함된 페이지가 먼저 소진됩니다.", files: "포함된 파일 수가 먼저 소진됩니다.", envelope: "이 컴퓨터에 정한 한도가 먼저 소진됩니다." },
    quoteExpires: (when) => `이 견적은 ${when}까지 유효합니다. 아무것도 예약하거나 청구하지 않습니다.`,
    quoteExpired: "이 견적은 기한이 지났습니다. 새 견적을 받아 검토한 뒤 승인하세요.",
    requote: "새 견적 받기",
    requoting: "새 견적을 받는 중",
    consentsTitle: "경로마다 동의하기",
    consentCheck: (route) => `동의합니다: ${route}`,
    scopeTitle: "승인할 범위",
    scopeAll: "계획 전체",
    scopeCovered: (items) => `지금 들어가는 파일 ${items}개만`,
    approve: "계획 승인",
    approving: "승인하는 중",
    approved: "승인했습니다. 컴퓨터가 전송을 시작하기 전에는 아무것도 보내지지 않으며, 전송은 일시 중지하거나 취소할 수 있습니다.",
    itemsTitle: "이 계획의 파일",
    itemsMore: (shown, total) => `파일 ${total}개 중 ${shown}개를 표시합니다.`,
    neutralNamesNote: "AI 어시스턴트가 이름을 보지 않도록 설정되어 있어서 파일 이름은 여기서 가려집니다. 이 컴퓨터 설정에서 바꿀 수 있습니다.",
    optionTopUp: "페이지 추가 구매는 아직 제공되지 않습니다.",
    optionUpgrade: "요금제 보기",
    optionRaise: "이 컴퓨터의 한도 올리기",
    optionSkip: (n) => `파일 ${n}개는 나중으로 미루기`,
    blocker: (blocker, routeLabel) => {
      switch (blocker.kind) {
        case "no_quote": return "이 계획에는 아직 견적이 없습니다.";
        case "quote_expired": return "견적이 만료되었습니다. 새 견적을 받으세요.";
        case "consent_missing": return `먼저 이 경로에 동의하세요: ${routeLabel(blocker.route)}.`;
        case "requote_needed": return "이 견적을 만든 뒤에 경로에 동의하셨습니다. 그 경로를 반영한 새 견적을 받으세요.";
        case "choose_scope": return "계획의 일부가 들어가지 않습니다. 승인할 범위를 고르세요.";
        case "scope_not_allowed": return "그 선택은 이 계획에 해당하지 않습니다.";
        case "nothing_to_send": return "이 계획에는 승인할 것이 없습니다.";
        case "plan_not_open": return "이 계획은 승인을 기다리고 있지 않습니다.";
      }
    },
  },
  device: {
    title: "컴퓨터 연결하기",
    lead: "컴퓨터에 표시된 코드를 입력하고, 그 컴퓨터가 스스로 붙인 이름을 확인한 뒤, 쓸 수 있는 양을 정하세요.",
    codeLabel: "컴퓨터에 표시된 코드",
    codeHelp: "영문자와 숫자, 하이픈으로 되어 있습니다.",
    check: "코드 확인",
    checking: "확인하는 중",
    nameLabel: "컴퓨터가 스스로 붙인 이름",
    unverified: "이 이름은 컴퓨터가 정한 것이며 TAVONEL이 확인하지 않았습니다.",
    expiresNote: "이 코드가 만료되기 전에 승인하세요.",
    chooseTitle: "이 컴퓨터가 쓸 수 있는 양",
    allow: "이 컴퓨터 허용",
    deny: "허용하지 않음",
    working: "처리하는 중",
    allowed: "이 컴퓨터가 연결되었습니다.",
    denied: "거절했습니다. 컴퓨터는 연결되지 않았습니다.",
    backToWorkspace: "워크스페이스 열기",
    codeShape: "컴퓨터에 표시된 그대로 코드를 입력하세요.",
    policyFirst: "이 컴퓨터를 허용하기 전에 파일이 갈 수 있는 곳을 먼저 고르세요.",
  },
  errors: KO_ERRORS,
  genericError: { message: "TAVONEL이 처리를 마치지 못했습니다.", next: "잠시 뒤에 다시 시도하세요. 바뀐 것은 없습니다." },
  technical: "기술 정보",
};

export const UI_COPY: Readonly<Record<ConnectLocale, UiCopy>> = { en: EN, ko: KO };

/** The sentence and the next step for a failure code, in the person's language. English comes from the one table in error-codes.ts. */
export function errorText(locale: ConnectLocale, code: ConnectErrorCode): { message: string; next: string } {
  if (locale === "en") return UI_COPY.en.errors[code] ?? CONNECT_ERRORS[code];
  return KO.errors[code] ?? KO.genericError;
}
