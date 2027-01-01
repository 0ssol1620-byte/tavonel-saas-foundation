/*
  WO-CN-00B — the Korean text of the Connect consent sentences. Tier A copy; no import at all (same rule as consent.ts).

  A translation, not a second source of facts. Each sentence below is the Korean of the English sentence that sits at the
  same path in consent.ts, and means exactly what that one means: no sentence is added, merged, split or softened here.
  `ConsentMirror` makes the compiler refuse a missing or extra id, and lib/connect/consent-locale.test.ts holds the id
  sets equal at run time, keeps every proper noun, address and quoted slot of the English sentence, and refuses a digit.
  Because the ids are equal, every sentence keeps the fact binding the English one has in consent-facts.ts: there is no
  second binding table to drift.

  Drafted by the lead under the 2026-11-09 founder delegation (no counsel wait, FTO-1 answer 2026-11-18). The English source sits
  beside each Korean sentence in receipts/WO-CN-12A/NOTES.md, generated from this file and consent.ts.

  Kept as in English because the product or the provider names them so: TAVONEL, World, Mistral AI, Cloudflare, Workers AI, Google Cloud,
  tavonel.com/subprocessors. The Bridge is "브리지" ("TAVONEL 브리지" where the English says "the TAVONEL Bridge").
*/

import type {
  BRIDGE_LOGIN_CONSENT,
  CONTRIBUTION_CONSENT,
  QUOTE_CONSENT,
  ROUTE_CONSENT,
  SHARE_WITH_AGENT_CONSENT,
} from "./consent";

/** The same shape as the English object: strings stay strings, the device-label function stays a function. */
type ConsentMirror<T> = T extends (label: string) => string
  ? (label: string) => string
  : T extends string
    ? string
    : { readonly [K in keyof T]: ConsentMirror<T[K]> };

export const BRIDGE_LOGIN_CONSENT_KO: ConsentMirror<typeof BRIDGE_LOGIN_CONSENT> = {
  device: (label: string) => `“${label}”에서 회원님의 TAVONEL 계정에 연결하려고 합니다.`,
  canDo:
    "연결하면 그 컴퓨터의 TAVONEL 브리지는 회원님이 추가한 폴더를 살펴보고, 찾은 파일을 분류하고, 검토할 계획을 준비할 수 있습니다.",
  cannotDo:
    "브리지는 스스로 폴더를 추가하거나, 회원님이 계획을 승인하기 전에 파일을 보내거나, World의 내용을 바꿀 수 없습니다.",
  agentSees: "브리지와 함께 쓰는 AI 어시스턴트는 회원님이 더 허용하지 않는 한 개수와 합계만 봅니다.",
  limits:
    "이 컴퓨터가 쓸 수 있는 파일 수, 데이터 양, 처리량과 기한은 회원님이 정합니다. 이 한도는 브리지가 아니라 TAVONEL이 적용합니다.",
  disconnect: "워크스페이스에서 언제든 이 컴퓨터의 연결을 끊을 수 있으며, 끊는 즉시 이 컴퓨터의 브리지는 동작하지 않습니다.",
};

export const QUOTE_CONSENT_KO: ConsentMirror<typeof QUOTE_CONSENT> = {
  sends:
    "계획의 가격을 계산하려고 브리지는 먼저 각 파일에 대한 설명을 TAVONEL에 보냅니다. 파일 확장자만 남긴 중립적인 이름, 파일 형식, 크기, 내용의 해시값(지문), 페이지 수 또는 추정치입니다.",
  names: "실제 파일 이름은 회원님이 계획을 승인한 뒤에, 그리고 이름 공유를 선택한 경우에만 전송됩니다.",
  noContent: "견적에는 파일 내용이 전혀 포함되지 않습니다. 파일 내용은 회원님이 계획을 승인한 뒤에만 전송됩니다.",
  advisory: "견적은 아무것도 예약하거나 청구하지 않습니다.",
};

export const ROUTE_CONSENT_KO: ConsentMirror<typeof ROUTE_CONSENT> = {
  cloud_native: {
    heading: "이 파일들을 TAVONEL로 보내기",
    what: "이 파일들은 파일 내용으로 TAVONEL에 전송되어 그곳에서 컴파일되며, 결과는 회원님이 검토한 뒤에야 활성 World가 됩니다.",
    when: "파일 내용은 회원님이 계획을 승인한 뒤에만 전송됩니다.",
  },
  cloud_ocr: {
    heading: "스캔한 이 파일들을 TAVONEL로 보내기",
    what: "이 스캔 파일과 이미지로만 된 파일은 파일 내용으로 TAVONEL에 전송되고, TAVONEL이 Mistral AI의 OCR 서비스에서 실행하는 문자 인식으로 읽힌 다음 컴파일됩니다.",
    when: "파일 내용은 회원님이 계획을 승인한 뒤에만 전송되며, 계획에는 이 작업이 쓰는 페이지와 크레딧이 먼저 표시됩니다.",
  },
  /* Shown with either cloud route: where the bytes go, how long they stay, how to remove them. */
  cloud: {
    stored: "파일 내용은 Cloudflare에 저장되며, 읽히기 전에 서울에 있는 Google Cloud 서버에서 검사됩니다.",
    search: "Cloudflare Workers AI에서 실행되는 TAVONEL의 검색 모델은 컴파일된 문서의 일부 구절과 회원님이 하는 질문을 읽습니다.",
    region: "TAVONEL은 이 검색 모델이 실행되는 지역을 정하지 않으므로, 그 처리는 한국 밖에서 이루어질 수 있습니다.",
    kept: "TAVONEL은 회원님이 소스나 워크스페이스를 삭제할 때까지, 또는 법적 의무가 달리 요구할 때까지 파일을 보관합니다.",
    protected: "저장된 파일은 한 번만 쓸 수 있고 생성 후 일정 기간 삭제로부터 보호되므로, 삭제가 즉시 이루어지지는 않습니다.",
    delete:
      "소스를 삭제하려면 워크스페이스 소유자나 관리자가 워크스페이스에서 삭제를 요청해야 하며, 이후 제거는 처리 부속서에 정해진 일정에 따라 진행됩니다.",
    training: "TAVONEL은 회원님의 문서 내용을 공용 모델을 학습시키는 데 사용하지 않습니다.",
    providers: "제공업체 전체 목록과 각 업체가 무엇을 어디에서 받는지는 tavonel.com/subprocessors에 공개되어 있습니다.",
  },
  local_native: {
    heading: "이 파일들을 이 컴퓨터에 두기",
    what: "이 파일들은 이 컴퓨터에 남습니다. World는 여기에서 만들어지며, 브리지는 그 내용을 TAVONEL에 전혀 보내지 않습니다.",
    later: "나중에 어느 파일이든 TAVONEL 클라우드 경로를 선택할 수 있으며, 여기에서 만든 World는 그대로 유지됩니다.",
  },
  local_only: {
    heading: "업로드 없이 만들기",
    what: "브리지는 이 컴퓨터의 어떤 파일도 업로드하지 않습니다. 이 컴퓨터가 직접 읽고 만들 수 있는 파일만 처리됩니다.",
    aiApp: "회원님의 AI 앱은 보도록 허용한 개수나 파일 이름처럼 자신이 읽은 내용을 여전히 자체 제공업체에 보낼 수 있습니다.",
    skipped: "일부 파일은 읽으려면 TAVONEL 클라우드 경로가 필요하기 때문에 건너뜀으로 표시됩니다. 계획에 각 파일과 그 이유가 적혀 있습니다.",
    offer: "그런 파일에는 클라우드 경로를 선택할 수 있습니다. 그러면 회원님이 고른 파일만 옮겨지며, 그 전에 먼저 회원님의 동의를 구합니다.",
  },
  moveToCloud: {
    heading: "이 파일들에 TAVONEL 클라우드 경로 사용하기",
    what: "회원님이 고른 파일만 계획을 승인한 뒤 TAVONEL로 전송됩니다. 나머지 파일은 지금 그대로 둡니다.",
  },
  approve: {
    sends: "승인하면 선택한 파일이 회원님이 동의한 경로로 전송되며, 계획에 표시된 페이지와 크레딧이 사용됩니다.",
    stays: "로컬 경로의 파일은 이 컴퓨터에 남고 크레딧을 쓰지 않습니다.",
    limits: "TAVONEL은 회원님이 이 컴퓨터에 정한 한도를 넘지 않습니다.",
    stop: "남은 작업은 언제든 일시 중지하거나 취소할 수 있습니다. 이미 처리된 파일은 처리된 상태로 남습니다.",
    person: "계획은 로그인한 워크스페이스에서 회원님만 승인할 수 있습니다. 어시스턴트는 승인할 수 없습니다.",
  },
};

export const SHARE_WITH_AGENT_CONSENT_KO: ConsentMirror<typeof SHARE_WITH_AGENT_CONSENT> = {
  aggregates:
    "AI 어시스턴트는 개수와 합계만 봅니다. 종류별 파일 수, 데이터 양, 사용하게 될 양입니다. 파일 이름이나 텍스트는 보지 못합니다.",
  names:
    "AI 어시스턴트는 회원님이 선택한 파일의 이름도 봅니다. AI 제공업체는 그 이름을 대화의 일부로 받습니다.",
  redacted_content:
    "AI 어시스턴트는 한 번에 한 파일의 짧은 발췌문도 읽을 수 있습니다. 비밀번호나 키처럼 보이는 글과 신원 번호는 먼저 이 컴퓨터에서 가려지지만, 최선의 노력으로 하는 것이어서 일부는 놓칠 수 있습니다. AI 제공업체는 각 발췌문을 대화의 일부로 받습니다.",
  change: "이 설정은 여기에서 언제든 바꿀 수 있습니다. 바꾼 내용은 어시스턴트가 다음에 보는 것부터 적용됩니다.",
};

export const CONTRIBUTION_CONSENT_KO: ConsentMirror<typeof CONTRIBUTION_CONSENT> = {
  private: {
    heading: "이 World를 내 워크스페이스에 추가하기",
    what: "이 World를 회원님의 TAVONEL 워크스페이스로 복사하며, 그곳에서는 회원님만 볼 수 있습니다.",
    reuse: "TAVONEL은 이 World를 목록에 올리거나, 공유하거나, 다른 사람을 위해 재사용하거나, 어떤 모델의 학습이나 시험에도 사용하지 않습니다.",
    label: "이곳에서 다시 컴파일되기 전까지는 가져온 World로 표시되며 TAVONEL이 확인하지 않은 것으로 표시됩니다.",
    delete: "언제든 삭제를 요청할 수 있습니다.",
  },
  catalog: {
    heading: "이 World를 TAVONEL 카탈로그에 게시하기",
    grant: "회원님은 TAVONEL에 이 World를 표시하고 구매자에게 배포할 수 있는 비독점적이며 전 세계에서 유효한 사용권을 부여합니다.",
    covers: "이 사용권은 World 패키지에 적용됩니다. 회원님이 추가하지 않는 한 원본 파일은 포함되지 않습니다.",
    withdraw: "World를 철회할 수 있습니다. 철회하면 이후 판매가 중단되며, 이미 받은 사람은 가진 것을 계속 보유합니다.",
    rights: "World에 담긴 모든 것을 사용 허락할 권리가 회원님께 있으며 다른 사람의 개인 정보가 들어 있지 않음을 확인합니다.",
    review: "TAVONEL은 모든 등록을 검토하며, 권리에 의문이 있으면 등록을 내릴 수 있습니다.",
    noTraining: "아래의 별도 상자를 선택하지 않는 한, TAVONEL은 이 World로 모델을 학습시키거나 시험하지 않습니다.",
    trainingBox: "TAVONEL이 이 World를 모델 학습이나 시험에 사용하는 것도 허용합니다.",
  },
};
