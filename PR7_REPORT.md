# PR-7 보고서 — WorldThumb for C archetype routes (2026-12-11)

- 브랜치: `feat/overhaul-pr7-worldthumb` (베이스 `origin/main` 382fcacf)
- 구현 커밋: `0d82580a` — `feat(v34): PR-7 WorldThumb for C archetype routes (8 routes)`
- 이 보고서는 구현 커밋 바로 위의 후속 커밋으로 들어간다(보고서가 자기 SHA를 담을 수 없기 때문). 최종 SHA는 `git log -2`로 확인.
- push / PR 생성 / merge 안 함. 로컬 커밋만.

## 1. 한 일

공개 코퍼스(567 레코드 · 1,513 관계 · 31 출처 · sha256 d630a531…)의 부분집합을 그리는 정적 서버 렌더 SVG `WorldThumb`를 만들고, C 원형 8개 라우트의 히어로 art 슬롯에 넣었다. 각 라우트의 `Figure` 그림(Illustration 알약 + 손으로 그린 SVG)과 `Tag` 알약은 삭제했다.

| 라우트 | 이전 | 이후 | 부분집합(`THUMB_VIEWS`) | 그린 레코드 / 매치 / 관계 |
|---|---|---|---|---|
| /world | `Tag` 알약, 히어로 art 없음 | 히어로 art에 thumb | 전 도메인 | 59 / 567 / 80 |
| /federation | Figure+Illustration | thumb | Standards 제외 전 도메인 | 44 / 102 / 50 |
| /marketplace | Figure+Illustration | thumb | Creative 도메인 | 70 / 70 / 133 |
| /governance | Figure+Illustration | thumb | Standards 도메인 | 72 / 465 / 209 |
| /teams | Figure + `teams-art.tsx` | thumb (`teams-art.tsx` 삭제) | Science 도메인 | 17 / 17 / 20 |
| /studio | Figure + 알약 2개 | thumb | Entity 레코드와 연결된 레코드 | 28 / 28 / 39 |
| /catalog | Figure+Illustration | thumb | Source 레코드 | 40 / 92 / 18 |
| /outcomes | Figure+Illustration | thumb | Claim·Change와 연결된 레코드 | 19 / 19 / 21 |

- 신규: `nextjs/components/v34/bands/world-thumb.tsx`, `world-thumb.module.css`, `nextjs/lib/v34/world-thumb.test.ts`.
- 데이터는 `readPublicCorpus()`에서만 파생한다. 레이아웃은 홈 히어로와 같은 `layoutWorld` + `projectStatic`(읽기만 함). 가짜 데이터 없음.
- provenance 줄은 `ProofSurface`(`assetClass="compiled-proof"`, `PUBLIC_WORLD_SOURCE`)가 `route-provenance`로 계산한다. 하드코딩 없음. `data-verified="false"`.
- 캡션 숫자(`N of M records and K relations drawn`)는 전부 그린 부분집합에서 센 값이다.
- 상한 72개: 넘으면 도메인마다 쿼터를 나눠 가장 연결이 많은 레코드와 그 이웃을 남긴다. 처음엔 전역 상한이라 /world가 Standards 허브만 그려 "All domains" 캡션이 틀렸다. 도메인별 쿼터로 고쳤고 테스트로 고정했다.
- 클라이언트 JS 0, 애니메이션 0, 새 의존성 0. 라우트별 JS는 0.98–1.5 kB(빌드 출력).

### 변경 파일 (29개, +368 / −387)

- 신규 3: `components/v34/bands/world-thumb.{tsx,module.css}`, `lib/v34/world-thumb.test.ts`
- 삭제 1: `components/v34/routes/teams/teams-art.tsx`
- 수정 — 라우트 본문 8: `routes/{world,federation,marketplace,governance,teams,studio,catalog,outcomes}/*.tsx`
- 수정 — 스타일 7: `{federation,marketplace,governance,catalog,outcomes,teams,studio}.module.css` (art/tag 규칙 삭제)
- 수정 — 콘텐츠 2: `teams-content.ts`(caption 삭제), `studio-content.ts`(`HERO` 삭제, 비어서)
- 수정 — 테스트 8: `lib/v34/routes-{world,federation,marketplace,governance,teams,studio,catalog,outcomes}.test.ts`

## 2. 검증 결과 (nextjs 디렉토리)

| 항목 | 결과 |
|---|---|
| `pnpm install --frozen-lockfile` | 루트와 `nextjs` 두 곳에서 실행(worktree에 node_modules 없었음) |
| typecheck (`tsc --noEmit`) | 통과. `package.json`에 `typecheck` 스크립트는 없고 `pnpm check`가 tsc를 포함 |
| eslint (`components/v34`, `lib/v34`) | 통과 |
| `check-type-floor`, `check-proof-surface` | 통과 (직접 시각 40개 / 33파일, baseline 47) |
| `vitest run lib/v34` | 72파일 1,540 테스트 통과 (신규 40개 포함) |
| `vitest run` 전체 | 802파일 중 799 통과, 5개 실패 — 아래 3번 참고(전부 이번 변경과 무관, 단독 재실행 시 통과) |
| `pnpm test:scripts` | 732 중 730 통과, 0 실패 |
| `pnpm build` | prebuild 단계에서 실패(아래 3번). prebuild를 건너뛰고 `next build`만 직접 실행 → **성공(exit 0)**, 8개 라우트 모두 빌드됨 |

## 3. 실패·예외의 정확한 내용

1. `lib/billing-ledger-replay.test.ts`(2개)와 `lib/v34/tokens.test.ts`(2개), `lib/founder-test-reset-migration.test.ts`(1개)가 병렬 전체 실행에서 5초 기본 타임아웃에 걸렸다. 단독 실행하면 통과한다(billing은 타임아웃 60s로 19/19). 이번 변경은 이 파일들을 건드리지 않는다. 같은 billing 테스트가 `pnpm build`의 hermetic 단계에서도 한 번 더 타임아웃됐다.
2. `lib/source-agent-runtime.test.ts`는 이 셸에 `ProgramFiles` 환경변수가 없어 Python 쪽에서 `KeyError: 'ProgramFiles'`로 실패했다. 변수를 채우면 통과한다. 환경 문제다.
3. 위 두 가지 때문에 `pnpm build` 전체(prebuild의 hermetic vitest 포함)는 이 머신에서 한 번도 녹색으로 끝나지 못했다. gate-surface, brand:verify, type floor, tsc, eslint는 prebuild 안에서 통과했다. CI 같은 한가한 환경에서 `pnpm build`를 한 번 더 돌려 확인해야 한다.
4. 눈으로 본 확인은 하지 못했다. 스크린샷·Lighthouse·데스크톱/모바일 배치는 확인 안 함. 대신 모든 노드가 viewBox 안에 있다는 것은 테스트로 확인했다.

## 4. 범위 대조 (기획서 7.1절 vs 뿡솔 파일)

| | 기획서 7.1절 PR-7 | 뿡솔 `20261211_1855_max_parallel.md` |
|---|---|---|
| 내용 | C 원형 8개 라우트에 WorldThumb, 알약·art 삭제 | `/company`, `/security`, `/pricing` 카피 + footer/header 정렬 |
| 근거 | 원형표 C 원형 | `/company`=E 원형(서사, 그림 없음), `/security`=D 원형(PR-8), `/pricing`=원형표에 없음 |

브리프 결정에 따라 **기획서 범위로 진행**했다. `/company`, `/security`, `/pricing` 카피와 `site-header.tsx` / `site-footer.tsx`는 건드리지 않았다. 뿡솔 파일의 PR-7 설명은 기획서와 맞지 않으므로 코디네이터가 정정하거나 별도 PR로 나눠야 한다.

## 5. 미해결 사항

1. **브리프의 사실이 현재 HEAD와 다르다 — repair-scope.** 브리프는 "repair-scope.mjs에 WorldThumb/bands 등록이 없다(grep 0건)"고 했지만, 382fcacf에서 `git grep`하면 `v34-route-bodies` 그룹의 `paths`(3212행)에 `components/v34/bands/world-thumb.module.css`, `components/v34/bands/world-thumb.tsx`, `lib/v34/world-thumb.test.ts`가 **이미 등록**돼 있다(`compile-band`, `evidence-band`, `persona-samples` 등도 같이). 그래서 신규 파일 이름을 등록된 경로와 똑같이 맞췄다. repair-scope.mjs는 수정하지 않았다. 코디네이터가 확인할 점: 브리프를 쓴 시점과 다른 트리를 본 것으로 보인다.
2. **PR-2 / PR-3 겹침 없음.** `git diff --name-only origin/main feat/overhaul-pr2-world-motion`과 `…pr3-label-cleanup` 둘 다 빈 출력(두 로컬 브랜치 모두 origin/main과 파일 차이 없음). 원격 `origin/feat/overhaul-pr2…`/`pr3…`는 존재하지 않는다. 푸시되면 다시 확인해야 한다.
3. **PR-5 금지 파일은 하나도 건드리지 않았다.** 스테이징 목록에서 금지 경로를 grep해 0건 확인. `check-proof-surface.mjs`의 BASELINE은 현재 47인데 실제는 40이다(내 변경으로 라우트 7곳 -7). BASELINE 갱신은 PR-5 쪽 파일이라 하지 않았다. PR-5가 머지되면 `--print` 결과로 조일 것.
4. **`world-explorer`는 존재한다**(`nextjs/components/world-explorer.tsx`). 워크스페이스 컴포넌트라서 import하지 않았다. WorldThumb는 `world-geometry`/`public-corpus`만 쓴다.
5. **부분집합 선택은 편집 판단이다.** 위 표의 매핑(예: teams=Science, marketplace=Creative)은 라우트 주제와 코퍼스 도메인의 느슨한 대응이지 "이 라우트가 이 데이터를 보증한다"는 뜻이 아니다. 캡션은 무엇을 그렸는지만 말한다. 제품/디자인 쪽 검토가 필요하다. 특히 `/world`의 thumb는 바로 아래 전체 인스트루먼트와 겹친다.
6. **"Business"를 코드에 쓰지 못한다.** `routes.test.ts`의 요금제 이름 게이트가 요금제 라벨 `Business`를 막기 때문에, 코퍼스의 Business 도메인(Apple 공시 중심)은 이름으로 고를 수 없었다. studio는 대신 Entity 기준으로 골랐다.
7. **알약 정리 범위.** "Concept image" 알약을 쓰는 `PhotoSection`은 personal/creators/realestate/research/trading 전용이라 이 8곳에는 원래 없었다. 이번에 지운 것은 `Figure`의 Illustration 알약 + 손그림 SVG, 그리고 /world·/studio의 `Tag` 알약 3개다. `tag.tsx`/`figure.tsx`/`TAG_KINDS`는 다른 라우트가 쓰므로 그대로 둠.
8. **작업 중 새로 생긴 파일.** worktree 루트에 내가 만들지 않은 `PR7_VERIFY.ps1`, `PR7_VERIFY_LOG.txt`가 나타났다(같은 worktree에서 돌린 외부 검증 스크립트로 보임). 커밋에 포함하지 않았고 건드리지 않았다.
9. 홈 "/" 스크립트 래칫(166,912 B)과 Lighthouse 예산은 직접 측정하지 않았다. "/"는 수정하지 않았고, 클라이언트 JS를 추가하지 않았으며, `shell-client-weight` 등 관련 단위 테스트는 통과했다.

## 6. PR을 열려면

1. 코디네이터가 5.1(repair-scope 불일치)과 5.5(부분집합 매핑)를 확인한다.
2. 한가한 환경(CI)에서 `pnpm build` 전체를 한 번 돌려 3번 항목을 닫는다.
3. 데스크톱/모바일에서 8개 라우트의 thumb 배치를 눈으로 확인한다(`/world`는 히어로가 `dense`라 높이가 커졌는지 특히).
4. 허락이 나면 push 후 `gh pr create`(베이스 `main`). 본문에 본 보고서의 4번(범위 충돌)을 그대로 옮길 것.
5. PR-5 머지 후 `check-proof-surface.mjs` BASELINE을 `--print`로 조인다.
