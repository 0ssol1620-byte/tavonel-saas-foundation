/*
  WO-CN-12A — Korean for the text lib/connect/host-setup.ts writes in English: artifact labels, notes and numbered steps, and
  each host's capability notes. A translation of the builder's own sentence, keyed by its id, so a verified step stays verified
  and an unverified one stays unverified (the page takes `verification` from the builder, never from here).

  Not translated, on purpose: commands, JSON, TOML and links (language-neutral), and the host's own plan statements
  (PREREQUISITES), which are quotes and are shown in the host's language with the date they were read.

  lib/connect/ui/agent-page.test.ts (the Korean parity test) fails when the builder gains an artifact, a step or a note this table does not cover, or when a step
  loses the address placeholder its English sentence carries, so the two cannot drift apart silently.
*/

import type { HostId } from "@/lib/connect/host-setup";

export type ArtifactKo = { readonly label: string; readonly note?: string; readonly steps?: readonly string[]; readonly fileHint?: string };

/** `{url}` and `{name}` are filled with the server address and the display name, as the English builder does. */
export const ARTIFACT_KO: Readonly<Record<string, ArtifactKo>> = {
  "chatgpt-steps": {
    label: "ChatGPT에 TAVONEL 추가",
    steps: [
      "웹에서 ChatGPT를 열고 \"Plugins\"로 이동합니다.",
      "더하기 버튼을 누르고 \"Add custom MCP server\"를 고릅니다.",
      "이름에 {name}을 입력하고, \"Connection\"에 {url}을 입력합니다.",
      "인증 방식을 OAuth로 설정합니다.",
      "위험 안내를 읽고 \"I understand and want to continue\"를 선택한 뒤 \"Create as a plugin\"을 누릅니다.",
      "ChatGPT가 보여 주는 도구 목록을 확인하고, 요청하면 TAVONEL에 로그인합니다.",
    ],
  },
  "claude-steps": {
    label: "Claude에 TAVONEL 추가",
    steps: [
      "Claude에서 \"Customize\"로 이동한 뒤 \"Connectors\"를 엽니다.",
      "\"+ Add\"를 누르고 \"Add custom connector\"를 고릅니다.",
      "이름에 {name}, 서버 주소에 {url}을 입력하고 \"Continue\"를 누릅니다.",
      "감지된 로그인 설정을 그대로 두고 \"Add\"를 누릅니다.",
      "\"Connect\"를 누르고 TAVONEL에 로그인합니다.",
      "대화에서 + 버튼, \"Connectors\" 순서로 눌러 TAVONEL을 켭니다.",
    ],
  },
  "claude-connector-link": {
    label: "Claude의 커넥터 추가 화면 열기",
    note: "검색 요약에서만 본 링크입니다. 읽은 Claude 페이지에는 이 링크가 설명되어 있지 않습니다. 누군가 직접 열어 입력란이 채워지는지 확인하기 전까지는 위의 순서를 따르세요.",
  },
  "claude-code-add": { label: "Claude Code에 TAVONEL 추가" },
  "claude-code-login": {
    label: "로그인",
    note: "브라우저가 열립니다. 브라우저가 없는 컴퓨터에서는 --no-browser를 붙이면 주소를 대신 출력합니다. Claude Code 안에서는 /mcp가 같은 일을 합니다.",
  },
  "codex-add": {
    label: "Codex에 TAVONEL 추가",
    note: "Codex 페이지의 예시에는 --url이 다른 옵션과 함께 나옵니다. 이 옵션 자체는 문서에 있습니다.",
  },
  "codex-login": { label: "로그인", note: "브라우저가 없는 컴퓨터에서는 --no-browser를 붙이세요." },
  "codex-toml": { label: "또는 Codex 설정 파일에 추가" },
  "cursor-link": { label: "Cursor에 TAVONEL 추가", note: "Cursor가 열리고, 무엇이든 추가하기 전에 먼저 확인을 요청합니다." },
  "cursor-json": {
    label: "또는 mcp.json에 추가",
    fileHint: "~/.cursor/mcp.json, 프로젝트 하나에만 적용하려면 .cursor/mcp.json",
  },
  "claude-desktop-json": {
    label: "Claude 데스크톱 앱: 로컬 서버 항목",
    note: "읽은 Claude 페이지에는 설정 파일의 위치가 나와 있지 않으며, 이 브리지는 아직 .mcpb 원클릭 설치를 지원하지 않습니다.",
  },
  "claude-code-bridge": { label: "Claude Code에 로컬 브리지 추가" },
  "codex-bridge": { label: "Codex에 로컬 브리지 추가" },
  "codex-bridge-toml": { label: "또는 Codex 설정 파일에 추가" },
  "cursor-bridge-link": { label: "Cursor에 로컬 브리지 추가" },
  "cursor-bridge-json": { label: "또는 mcp.json에 추가" },
};

/** Each host's capability notes, in the builder's order. */
export const CAPABILITY_NOTES_KO: Readonly<Record<HostId, readonly string[]>> = {
  chatgpt: [
    "ChatGPT는 원격 MCP 서버에만 연결됩니다. 내 컴퓨터의 서버에 연결하려면 터널이 필요하며, TAVONEL은 터널을 쓰지 않습니다.",
    "ChatGPT는 데이터를 쓰거나 바꾸는 작업 전에 자체 권한 설정에 따라 확인을 요청할 수 있습니다. 도구가 호출 도중에 질문할 수 있는지는 문서에 나와 있지 않습니다.",
  ],
  claude: [
    "원격 커넥터는 claude.ai, 데스크톱 앱, 모바일 앱에서 작동합니다.",
    "로컬 MCP 서버는 Claude 데스크톱 앱에서만 실행되며 브라우저 탭이나 휴대폰에서는 실행되지 않습니다.",
  ],
  "claude-code": ["터미널에서 실행됩니다. 큰 도구 결과는 대화에 붙여 넣지 않고 파일로 저장됩니다."],
  codex: ["서버는 10초 안에 시작되어야 하고, 설정에서 한도를 늘리지 않으면 각 도구 호출은 60초 뒤에 끊깁니다."],
  cursor: ["클라우드 에이전트는 내 컴퓨터의 mcp.json을 읽지 않습니다."],
};
