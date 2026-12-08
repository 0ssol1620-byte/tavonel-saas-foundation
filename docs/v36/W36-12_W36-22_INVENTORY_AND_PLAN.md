# V36 UI 이관 — 인벤토리, 갭, 계획 (W36-12 · W36-22)

기준: `origin/main` @ `e4b532ec`, 2026-12-08. 설계 문서이며 구현 영수증이 아니다. 상태는 DESIGN / CODE / TESTED / DEPLOYED / CUSTOMER_VERIFIED 를 분리해서 쓴다(근거 없으면 unknown, pass 아님). 이 저장소에서 확인 가능한 최대 상태는 CODE 또는 TESTED 이다.

## 1. 현재 구조 (재사용 대상)

| 층 | 위치 | 역할 |
|---|---|---|
| 공개 라우트 레지스트리 | `nextjs/lib/v34/routes.ts` (43개 키), `lib/v34/release.ts` | 메타데이터·사이트맵·네비가 한 표에서 파생. `live` / `held` 게이트(held 는 프로덕션 404). |
| 공개 라우트 본문 | `components/v34/routes/<key>/`, `components/v34/ui/*`, `components/v34/shell/*` | V34 토큰·셸. |
| 앱 본체 | `app/workspace/page.tsx`(단일 클라이언트 페이지) + `[surface]`, `components/workspace-ultimate-shell.tsx` | 표면 11개: home, sources, runs, review, changes, world, ask, connections, developer, activity, settings. |
| 진실/능력 상태 | `lib/capabilities.ts`, `lib/activation-policy.ts`, `shared/capabilityManifest.ts` | open/closed/direction/unknown, tier 라벨. 상태 응답 실패 시 unknown(fail-closed). |
| 동의·승인 | `lib/intake-approval*`, `lib/processing-workspace-grant.ts`, `lib/source-grants.ts`, `lib/agent-grants.ts` | 업로드 승인, 소스 grant, 에이전트 grant. |
| 증거 | `components/evidence/`, `components/pdf-evidence-viewer.tsx`, `lib/evidence-regions` | 영역 하이라이트. |

`app/**/page.tsx` 는 89개. V35.1 의 49개 경로는 아래 2절처럼 전부 기존 경로로 귀속되므로 **새 라우트는 필요 없다**.

## 2. W36-22 — 49개 경로 매핑

코드: `nextjs/lib/v36/route-map.ts` (`V36_LEGACY_ROUTES`), 검증: `route-map.test.ts` 가 모든 경로의 실제 존재를 확인한다.

- 이름이 같은 경로 42개: 그대로 사용 (home … billing, markets, trading, realestate, catalog, marketplace).
- 다른 경로가 담당하는 7개(folded):

| V35.1 이름 | 현재 경로 | 비고 |
|---|---|---|
| agent-workflow | `/connect/agent` | |
| local-runtime | `/connect/device` | 기기 승인만 있고 로컬 런타임 UI 는 없음 |
| ontology-studio | `/workspace/world` | 온톨로지 뷰어·이름 변경 미리보기 |
| world-transfer | `/product/compiled-world` | 서명 내보내기만 있음 |
| router-lab | `/benchmarks` | 고객용 라우팅 정책 화면 없음 |
| insights, insight-* (7) | `/journal`, `/journal/*` | |
| exchange-desk | `/marketplace` | V34 레지스트리에서 held |

held 경로(autopilot, creators, teams, governance, federation, catalog, marketplace, steward, skills, outcomes, film, trading, realestate, community, journal-markets, journal-property)는 프로덕션에서 404 이다. 이관 시 held 해제는 별도 증거(해당 capability receipt)가 있을 때만 한다.

## 3. W36-12 — V36 화면 16개 대비 갭

코드: `V36_SCREENS`. 현황은 present 6 / partial 7 / gap 3.

| V36 화면 | 기존 경로 | 판정 | 갭 |
|---|---|---|---|
| connect | `/connect`, `/workspace/ask` | partial | 호스트 능력 매트릭스(verified/limited/unsupported/untested) |
| discovery (grants+census) | `/workspace/sources`, `/workspace/connections` | partial | 업로드 census 는 합계 검증이 이미 있고(`lib/file-states.ts`) 배치 2 에서 held 사유 집계를 추가. 남은 갭: 커넥터 grant 범위를 census 옆에 표시, 커넥터 항목은 census 에 없음 |
| organize | `/workspace/sources` | gap | 가상 컬렉션·중복·판본 후보 제안 |
| ontology (질문) | `/workspace/world` | partial | 귀속되는 질문·답변(accept/defer) |
| preflight | `/workspace`, `/pricing` | partial | plan digest·provider/region·만료를 하나의 승인 계획으로 |
| compile | `/workspace/runs` | present | |
| world | `/workspace/world`, `/world` | present | |
| evidence | `/workspace/ask`, `/evidence` | present | |
| changes | `/workspace/changes`, `/changes` | present | |
| access | `/workspace/connections`, `/workspace/settings` | partial | retrieval/generation/export 시점 강제를 사용자에게 설명 |
| router | `/benchmarks` | gap | 고객용 라우트 정책 화면 |
| transfer | `/product/compiled-world` | partial | import 미리보기(서명·호환성·권리) |
| exchange | `/catalog`, `/marketplace` | partial | 권리·결제 게이트 통과 전 노출 금지(현재 held) |
| trust | `/security`, `/trust` | present | |
| developers | `/developers`, `/workspace/developer` | present | |
| strategy | — | gap | 내부 기획용, 제품 화면 아님(의도적 제외) |

## 4. 계획

원칙: 새 라우트 없음, 새 상태 어휘 없음(라벨은 5단계 + UNKNOWN), 거짓 성공 금지(시뮬레이션 숫자를 실제처럼 표시하지 않음).

**배치 1 (이번, 완료)** — 기반
- `lib/v36/route-map.ts`: 16개 화면·49개 경로 매핑, 존재 검증 테스트.
- `components/v36/truth-label.tsx`: 실시간 진실 라벨(글자 + 도형, 색 단독 의존 없음, UNKNOWN 은 pass 아님).
- 이 문서.

**배치 2 (완료)** — census 의 held 사유
- 정정: 처음 계획한 "5단계 여정"과 "census 영수증"은 이미 있다. 9단계 location rail(`lib/workspace-journey.ts`, 목적 선택이 persona 대신 쓰임)과 합계가 맞아야만 출력되는 census(`lib/file-states.ts`, `components/pipeline-board.tsx`). 중복 구현하지 않음.
- 실제 갭이던 "missing reasons": `heldReasons()` 로 held 를 사유별로 묶어(verbatim, 합 = census.held) 보드의 census 줄 아래에 표시. 테스트 추가.
- 남음: 여정 rail 에 grants/census/질문 단계 반영 여부는 제품 결정이 필요해 배치 3 에서 다룸.

**배치 3 (완료)** — ontology 질문 · 검토/활성화 · 증거 뷰어
- `/workspace/world` 에 질문 카드(accept/defer, 귀속 actor 표시). 서버 계약이 없으면 DESIGN 라벨로 비활성 표시하고 호출하지 않음.
- review→activation: 후보와 활성화를 별도 승인으로 분리 표시(기존 activation-policy 재사용).
- 증거 뷰어: 정확한 locator 가 없으면 이웃 hit 로 대체하지 않고 unavailable 이유를 표시.
- 구현(`lib/v36/world-gaps.ts`, `components/v36/ontology-question-card.tsx`): 질문 카드는 서버 계약(질문 기록 API)이 저장소에 없음을 확인하고 DESIGN 라벨 + 비활성 버튼만(호출 없음). Activate 화면에 검토/활성화 2행 분리(기존 `activationClosed` 조건 재사용, 규칙 추가 없음). 증거 preview 실패를 4가지 사유(로그아웃·소스 거부·PDF 아님·요청 실패)로 구분 표시. 대상 locator 가 이미 없는 경우의 기존 문구("Not in this compiled World; no source is shown")는 유지.

**배치 4** — 반응형·접근성 검증
- Playwright(`qa:launch`) 로 모바일 폭·키보드·reduced-motion, axe 점검. 이 환경에서 실행한 것만 결과로 기록(QA.md 의 "NOT RUN" 구분 유지).

## 5. 검증 (배치 1)

- `pnpm exec vitest run lib/v36 components/v36` — 6 tests pass.
- `pnpm run check` (brand verify · type floor · tsc · eslint) — pass.
- `pnpm run build` — 결과는 PROGRESS 참조.
- 브라우저 렌더 일부는 배치 4 에서 실행(PROGRESS 참조); axe·성능·스크린리더는 미실행. DEPLOYED / CUSTOMER_VERIFIED 근거 없음.
