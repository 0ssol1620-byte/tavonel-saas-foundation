/*
  WO-CN-12A/B — the words of /connect/agent, in English and Korean, as data. The page renders; nothing is written at a call site.

  Rules the copy keeps (components/connect-agent/agent-page.test.tsx holds them):
   - primary text has no protocol or transport word; those live in the "Advanced" disclosure only;
   - no host is called better than another, and no quality, speed or price claim is made;
   - the host's own plan statements are quoted in the host's language with the date they were read, never reworded;
   - what the bridge is today is said as it is: not in the download channel, unsigned when it is, Windows only;
   - a sentence about what the bridge or the sign-in does is one the repository's own code or documents already say.
  There is no figure in this file: counts come from the data they describe.
*/

import type { ConnectLocale } from "@/lib/connect/consent-locale";
import type { CapabilityValue, HostId } from "@/lib/connect/host-setup";

export type AgentCopy = {
  lang: ConnectLocale;
  meta: { title: string; description: string };
  languageSwitch: { label: string; href: string; hreflang: ConnectLocale };
  hero: { eyebrow: string; title: string; lead: string; choose: string; sample: string };
  sample: { title: string; text: string; cta: string };
  start: { title: string; lead: string; pick: string };
  hosts: {
    title: string;
    lead: string;
    checked: (date: string) => string;
    factsLabel: string;
    askRow: string;
    filesRow: string;
    value: Record<CapabilityValue, string>;
    requirements: string;
    requirementsNote: (date: string) => string;
    noRequirements: string;
    steps: string;
    copy: string;
    copied: string;
    copyFailed: string;
    open: string;
    unverifiedTag: string;
    unverifiedTitle: string;
    moreWays: string;
    fileHint: string;
    remoteOff: string;
    chatgptPlans: string;
    chatgptFiles: string;
    webUploader: string;
    firstQuestionLabel: string;
    firstQuestion: string;
    afterSignIn: string;
  };
  bridge: {
    title: string;
    lead: string;
    statusLabel: string;
    notPublished: string;
    published: (version: string) => string;
    requirements: { windows: string; python: (version: string) => string; hosts: string };
    stepsTitle: string;
    steps: {
      python: { title: string; text: string; command: string };
      download: { title: string; textNot: string; textYes: string; digestLink: string; fileLink: string; channelLink: string };
      register: { title: string; textNot: string; textYes: string; replace: string };
      signIn: { title: string; textClosed: string; textOpen: string; link: string };
      folder: { title: string; text: string };
    };
    ctaNot: { primary: string; secondary: string; note: string };
    ctaYes: { primary: string; secondary: string };
    unsigned: string;
  };
  advanced: { summary: string; urlLabel: string; what: string; readOnly: (word: string, count: number) => string; local: string; docs: string; classic: string };
  hostLabel: Record<HostId, string>;
};

const EN: AgentCopy = {
  lang: "en",
  meta: {
    title: "Connect your AI app to your World — TAVONEL",
    description: "Add TAVONEL to Claude, Claude Code, Codex, Cursor or ChatGPT in a few steps, then ask your World a question and get an answer with its source.",
  },
  languageSwitch: { label: "한국어", href: "?lang=ko", hreflang: "ko" },
  hero: {
    eyebrow: "Connect your AI app",
    title: "Ask your World from the AI app you already use",
    lead: "Pick your app below. Copy one line or follow a few steps, sign in to TAVONEL once, and ask.",
    choose: "Choose your AI app",
    sample: "See an answer first",
  },
  sample: {
    title: "See an answer before you connect anything.",
    text: "The sample World is built from Apple's public SEC filings and opens without signing in. Open it to see an answer next to the page it came from.",
    cta: "Open the sample World",
  },
  start: {
    title: "Not sure where to start?",
    lead: "If you have no preference, Claude asks the least of your account: a Free account can add one connector.",
    pick: "Jump to Claude",
  },
  hosts: {
    title: "Add TAVONEL to your AI app.",
    lead: "Each app has its own steps, written from that app's own documentation. Steps we could not confirm are marked as such and are never the first thing shown.",
    checked: (date) => `Checked ${date}`,
    factsLabel: "What this app can do with TAVONEL",
    askRow: "Ask your World",
    filesRow: "Add files from this computer",
    value: { yes: "Yes", no: "No", unknown: "Not documented", desktop_app_only: "Only in the desktop app" },
    requirements: "What the app itself requires",
    requirementsNote: (date) => `Quoted from the app's own page, read ${date}.`,
    noRequirements: "The app's documentation lists nothing extra to switch on.",
    steps: "Steps",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Could not copy. Select the text and copy it.",
    open: "Open",
    unverifiedTag: "Not confirmed",
    unverifiedTitle: "Not confirmed yet",
    moreWays: "Other ways to add it",
    fileHint: "File",
    remoteOff: "TAVONEL's remote connection is not switched on yet, so there is nothing to add to these apps today. You can read a World with the local server on the Connect page, or upload files in your workspace.",
    chatgptPlans: "Custom servers can be added today on Business and Enterprise/Edu workspaces; Pro accounts can add one with read and fetch only. The app's page does not say whether Free or Plus accounts can.",
    chatgptFiles: "ChatGPT cannot start a program on your computer, so it cannot add your files itself. Upload them in your workspace instead.",
    webUploader: "Open your workspace",
    firstQuestionLabel: "After you sign in, try asking",
    firstQuestion: "Which Worlds do I have in TAVONEL?",
    afterSignIn: "TAVONEL asks you to sign in once. After that the app can read the Worlds you have activated.",
  },
  bridge: {
    title: "Add files from this computer.",
    lead: "The TAVONEL bridge is a small program on your computer. This version scans the folders you add, sorts what it finds and prepares a plan. It uploads nothing.",
    statusLabel: "Bridge",
    notPublished: "Not in the download channel yet",
    published: (version) => `In the download channel, version ${version}`,
    requirements: {
      windows: "Windows only for now.",
      python: (version) => `Python ${version} or newer.`,
      hosts: "Runs from Claude (desktop app), Claude Code, Codex or Cursor. ChatGPT cannot start it.",
    },
    stepsTitle: "Setup, in order",
    steps: {
      python: {
        title: "Check Python",
        text: "Open a terminal and run this. It should print a version number at or above the one above.",
        command: "python --version",
      },
      download: {
        title: "Download the bridge",
        textNot: "The bridge is not in the download channel yet, so there is nothing to download today. Upload your files in your workspace in the meantime.",
        textYes: "Download the file from the channel, then check its SHA-256 against the value listed there before you run it. The bridge is not signed; the digest check is how you know the file is the one we published.",
        digestLink: "How to check the digest",
        fileLink: "Download the bridge",
        channelLink: "See the channel record",
      },
      register: {
        title: "Add it to your AI app",
        textNot: "When the bridge is published, this step gives you one line to paste for your app.",
        textYes: "Paste the line for your app, then restart the app.",
        replace: "Replace PATH-TO-BRIDGE with the full path of the file you downloaded.",
      },
      signIn: {
        title: "Sign this computer in",
        textClosed: "Signing a computer in opens after the bridge does. You will approve it in your browser and set how much it may use.",
        textOpen: "The bridge shows a short code. Open the approval page, check the computer's name and choose what it may use.",
        link: "Open the approval page",
      },
      folder: {
        title: "Add a folder",
        text: "You add each folder yourself by typing a command in a terminal. Your AI app cannot add one for you.",
      },
    },
    ctaNot: { primary: "Upload files in your workspace", secondary: "Ask about the bridge", note: "Uploading in the workspace works today and needs no download." },
    ctaYes: { primary: "Download the bridge", secondary: "How to check the digest" },
    unsigned: "The bridge is not signed.",
  },
  advanced: {
    summary: "Advanced: the connection details",
    urlLabel: "Server address",
    what: "TAVONEL speaks MCP, the protocol these apps use to reach outside tools. Sign-in is OAuth in your browser; no key or token is pasted anywhere on this page.",
    readOnly: (word) => `The remote connection serves ${word} read tools. It cannot change a World.`,
    local: "The bridge is a local (stdio) server: your AI app starts it as a program on your computer and talks to it directly.",
    docs: "Full MCP steps",
    classic: "Use an API key instead (local server)",
  },
  hostLabel: { chatgpt: "ChatGPT", claude: "Claude", "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor" },
};

const KO: AgentCopy = {
  lang: "ko",
  meta: {
    title: "AI 앱을 내 World에 연결하기 — TAVONEL",
    description: "Claude, Claude Code, Codex, Cursor, ChatGPT에 TAVONEL을 몇 단계로 추가하고, World에 질문해 출처가 달린 답을 받아 보세요.",
  },
  languageSwitch: { label: "English", href: "?lang=en", hreflang: "en" },
  hero: {
    eyebrow: "AI 앱 연결",
    title: "이미 쓰고 있는 AI 앱에서 내 World에 질문하세요",
    lead: "아래에서 앱을 고르세요. 한 줄을 복사하거나 몇 단계를 따라 하고, TAVONEL에 한 번 로그인하면 바로 질문할 수 있습니다.",
    choose: "AI 앱 고르기",
    sample: "먼저 답변 보기",
  },
  sample: {
    title: "아무것도 연결하기 전에 답변부터 확인해 보세요.",
    text: "샘플 World는 Apple의 공개 SEC 제출 문서로 만들었으며 로그인 없이 열립니다. 열어 보면 답변이 근거가 된 페이지와 나란히 보입니다.",
    cta: "샘플 World 열기",
  },
  start: {
    title: "어디서 시작할지 모르겠다면",
    lead: "특별히 정한 앱이 없다면 Claude가 계정에 요구하는 것이 가장 적습니다. Free 계정도 커넥터를 하나 추가할 수 있습니다.",
    pick: "Claude로 이동",
  },
  hosts: {
    title: "내 AI 앱에 TAVONEL 추가하기.",
    lead: "앱마다 방법이 다르며, 각 앱의 공식 문서를 바탕으로 적었습니다. 확인하지 못한 방법에는 그렇게 표시했고 가장 먼저 보여 주지 않습니다.",
    checked: (date) => `${date} 확인`,
    factsLabel: "이 앱에서 TAVONEL로 할 수 있는 일",
    askRow: "내 World에 질문하기",
    filesRow: "이 컴퓨터의 파일 추가하기",
    value: { yes: "가능", no: "불가능", unknown: "문서에 없음", desktop_app_only: "데스크톱 앱에서만 가능" },
    requirements: "앱 자체에서 요구하는 조건",
    requirementsNote: (date) => `앱의 공식 페이지에서 인용했으며 ${date}에 읽었습니다.`,
    noRequirements: "앱 문서에는 따로 켜야 할 항목이 적혀 있지 않습니다.",
    steps: "순서",
    copy: "복사",
    copied: "복사했습니다",
    copyFailed: "복사하지 못했습니다. 글을 선택해서 직접 복사하세요.",
    open: "열기",
    unverifiedTag: "확인하지 못함",
    unverifiedTitle: "아직 확인하지 못한 방법",
    moreWays: "다른 추가 방법",
    fileHint: "파일",
    remoteOff: "TAVONEL의 원격 연결이 아직 켜져 있지 않아서 지금은 이 앱들에 추가할 것이 없습니다. Connect 페이지의 로컬 서버로 World를 읽거나, 워크스페이스에서 파일을 올릴 수 있습니다.",
    chatgptPlans: "사용자 지정 서버는 지금 Business, Enterprise/Edu 워크스페이스에서 추가할 수 있고, Pro 계정은 읽기와 가져오기만 되는 서버 하나를 추가할 수 있습니다. Free나 Plus 계정이 추가할 수 있는지는 앱 페이지에 나와 있지 않습니다.",
    chatgptFiles: "ChatGPT는 컴퓨터에서 프로그램을 실행할 수 없어서 파일을 직접 추가하지 못합니다. 대신 워크스페이스에서 파일을 올리세요.",
    webUploader: "워크스페이스 열기",
    firstQuestionLabel: "로그인한 뒤 이렇게 물어보세요",
    firstQuestion: "TAVONEL에 내 World가 어떤 것들이 있어?",
    afterSignIn: "TAVONEL이 로그인을 한 번 요청합니다. 그 뒤에는 앱이 활성화한 World를 읽을 수 있습니다.",
  },
  bridge: {
    title: "이 컴퓨터의 파일 추가하기.",
    lead: "TAVONEL 브리지는 내 컴퓨터에서 실행되는 작은 프로그램입니다. 이 버전은 내가 추가한 폴더를 훑어 파일을 분류하고 계획을 준비하며, 아무것도 업로드하지 않습니다.",
    statusLabel: "브리지",
    notPublished: "아직 다운로드 채널에 없음",
    published: (version) => `다운로드 채널에 있음, 버전 ${version}`,
    requirements: {
      windows: "지금은 Windows에서만 쓸 수 있습니다.",
      python: (version) => `Python ${version} 이상이 필요합니다.`,
      hosts: "Claude(데스크톱 앱), Claude Code, Codex, Cursor에서 실행됩니다. ChatGPT는 실행할 수 없습니다.",
    },
    stepsTitle: "설치 순서",
    steps: {
      python: {
        title: "Python 확인",
        text: "터미널을 열고 아래 명령을 실행하세요. 위에 적은 버전 이상이 출력되어야 합니다.",
        command: "python --version",
      },
      download: {
        title: "브리지 내려받기",
        textNot: "브리지가 아직 다운로드 채널에 없어서 지금은 내려받을 파일이 없습니다. 그동안은 워크스페이스에서 파일을 올리세요.",
        textYes: "채널에서 파일을 내려받고, 실행하기 전에 그 파일의 SHA-256을 채널에 적힌 값과 비교하세요. 브리지는 서명되어 있지 않으며, 우리가 공개한 파일이 맞는지는 이 값 비교로 확인합니다.",
        digestLink: "값을 확인하는 방법",
        fileLink: "브리지 내려받기",
        channelLink: "채널 기록 보기",
      },
      register: {
        title: "AI 앱에 추가",
        textNot: "브리지가 공개되면 이 단계에서 앱에 붙여 넣을 한 줄을 알려 드립니다.",
        textYes: "내 앱에 맞는 줄을 붙여 넣은 뒤 앱을 다시 시작하세요.",
        replace: "PATH-TO-BRIDGE는 내려받은 파일의 전체 경로로 바꾸세요.",
      },
      signIn: {
        title: "이 컴퓨터 로그인",
        textClosed: "컴퓨터 로그인은 브리지가 공개될 때 함께 열립니다. 브라우저에서 승인하고 이 컴퓨터가 쓸 수 있는 양을 정하게 됩니다.",
        textOpen: "브리지가 짧은 코드를 보여 줍니다. 승인 페이지를 열어 컴퓨터 이름을 확인하고 쓸 수 있는 양을 정하세요.",
        link: "승인 페이지 열기",
      },
      folder: {
        title: "폴더 추가",
        text: "폴더는 터미널에 명령을 직접 입력해서 하나씩 추가합니다. AI 앱이 대신 추가할 수는 없습니다.",
      },
    },
    ctaNot: { primary: "워크스페이스에서 파일 올리기", secondary: "브리지 문의하기", note: "워크스페이스에서 올리는 방법은 지금 바로 되며 내려받을 것이 없습니다." },
    ctaYes: { primary: "브리지 내려받기", secondary: "값을 확인하는 방법" },
    unsigned: "브리지는 서명되어 있지 않습니다.",
  },
  advanced: {
    summary: "고급: 연결 세부 정보",
    urlLabel: "서버 주소",
    what: "TAVONEL은 이 앱들이 외부 도구에 접속할 때 쓰는 규약인 MCP를 사용합니다. 로그인은 브라우저에서 하는 OAuth이며, 이 페이지 어디에도 키나 토큰을 붙여 넣지 않습니다.",
    readOnly: (_word, count) => `원격 연결은 읽기 도구 ${count}개를 제공하며 World를 바꿀 수 없습니다.`,
    local: "브리지는 로컬(stdio) 서버입니다. AI 앱이 내 컴퓨터에서 프로그램으로 실행해 직접 대화합니다.",
    docs: "전체 MCP 안내",
    classic: "대신 API 키 사용하기(로컬 서버)",
  },
  hostLabel: { chatgpt: "ChatGPT", claude: "Claude", "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor" },
};

export const AGENT_COPY: Readonly<Record<ConnectLocale, AgentCopy>> = { en: EN, ko: KO };
