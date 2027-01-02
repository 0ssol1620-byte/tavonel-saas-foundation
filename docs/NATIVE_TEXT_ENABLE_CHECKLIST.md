# Native text 실전 개방 체크리스트 (`NATIVE_TEXT_INPUTS_LIVE` → `true`)

2027-01-02, 기준 `5b9abbd1a`. 설계는 [ADR-native-text-source-anchors](adr/ADR-native-text-source-anchors.md).
**현재 상태: 개방 완료.** `NATIVE_TEXT_INPUTS_LIVE=true`, CDR·워커 `TAVONEL_CDR_NATIVE_TEXT="1"`, `.md/.txt/.csv/.json` 실전 E2E 4/4 PASS (2027-01-02 운영자 확인. 실행 기록은 이 저장소에 없음).
아래 본문은 전환 준비 때의 기록이다. 체크하지 않은 항목은 이 문서에서 따로 확인하지 않았다.

전환 전 주의였던 것: 배포 전에 사이트만 나가면 네 형식의 업로드를 받아 놓고 읽지 못한다(`.txt/.csv`는 LibreOffice 경로로 빠지고 `.md/.json`은 거절된다 — 코드에서 추론, 실측 아님).
공개 문구가 켜짐을 전제하므로 되돌릴 때는 게이트만 끄지 말고 스위치 커밋을 revert한다.

아래 "스위치 PR" 표는 전환 전에 예측한 기록이다.

## 켜면 동작하는 것 (게이트 뒤에 배선됨)

- 업로드 confirm·Connect confirm·triage의 바이트 검사(`lib/magic-bytes.ts`): UTF-8, NUL 없음, `%PDF`/`MZ`/`ELF`/`PK`와 이미지 head 거부. JSON은 512바이트 미만이면 파싱, 그 이상이면 첫 문자만 본다.
- 파일 선택 `accept`(workspace, pricing), 파일명으로 MIME 추론(빈 `.md`, `application/vnd.ms-excel`인 `.csv`).
- split-plan·inventory·source-fit의 5 MiB 한도, Connect route table의 `cloud_native`, Connect upload capability/confirm.
- `server/foundation/uploadCapability.ts`의 타입. 게이트를 켠 상태에서 루트와 `nextjs`의 `tsc --noEmit`가 통과한다(2027-01-02 로컬).

알려진 오탐: 내용이 `MZ`로 시작하는 텍스트(예: 첫 헤더가 `MZ`인 CSV)는 415로 거절된다.

## 배포 (순서대로)

- [ ] Core `ai-knowledge-compiler` `17c6bb06`(#216) 이상이 실제 배포됐는지 커밋 확인. 머지는 배포가 아니다.
- [ ] `source_anchor` 컬럼·RPC가 프로덕션에 있는지 조회(#834는 migration 이력 `20270101174524`를 보고했다).
- [x] CDR 이미지 빌드·검증 후 `TAVONEL_CDR_NATIVE_TEXT="1"` 배포. `service.yaml`과 `tests/test_text_source.py`의 핀도 `"1"`.
- [x] 그다음 CDR 워커 `"1"` 배포(워커가 먼저면 404 재시도 후 dead-letter). `wrangler.jsonc`와 `native-text.test.ts`의 핀도 `"1"`.
- [ ] `TAVONEL_PAGE_METER_COHORT` 결정. hold 200 page라 600,000 code point 초과분은 과소 청구.
- [ ] #835(읽기·viewer·Ask·MCP, manifest의 native 행) 머지, 두 repo의 locator kind `text`/`delimited`.

## 스위치 PR

- [x] `shared/nativeTextInputs.ts`의 `true`.
- [ ] "꺼짐"을 고정한 테스트 갱신. 이 브랜치에서 `true`로 바꿔 `nextjs` 전체를 돌린 결과다(루트 240개는 통과).

| 파일 (`nextjs/lib/`) | 깨지는 것 |
| --- | --- |
| `native-text-intake-billing.test.ts` | "ships off", 5개 MIME "refuses by default" (6건) |
| `native-text-compile-input.test.ts` | "prepares nothing with the gate as shipped" |
| `text-source-intake.test.ts` | "does not open the upload whitelist" |
| `format-census.test.ts` | 판정 matrix 핀 |
| `connect/route-table.test.ts` | md/txt/csv에 cloud 경로가 없다는 핀 (4건) |
| `connect/plan-quote.test.ts` | 같은 핀 (2건) |

앞의 4개가 기존 "꺼짐" 고정 파일이고, 뒤의 2개는 Connect route table이 게이트를 읽게 되면서 추가됐다.
### #835까지 합쳐서 켜면 (2027-01-02 모사: 이 브랜치 + #835 `952adf7d8`, 게이트 `true`)

위 표보다 훨씬 많이 깨진다. 루트 `tsc`는 통과했고 `nextjs` `tsc`는 1건 실패했다.

- `tsc`: `lib/connect/route-table.test.ts:41`의 `readerPlan.includes(OCR_READER_ID)`가 `never`(TS2345). manifest 타입이 넓어진 결과.
- `format-census`: `scripts/format-census.mjs`가 text 형식의 signature family를 몰라 빈 fixture를 만든다(`CENSUS_FIXTURE_BASELINE_REFUSED:csv`). 스크립트에 text fixture가 필요하다.
- 그 밖에 실패가 확인된 파일(출력 앞 60줄까지만 봤으므로 전체 목록이 아니다): `capability-tier-badges`, `cookbook-content`, `landing-v2-*`(문구와 runtime), `mcp-local-discovery`, `mcp-manifest-alignment`, `mcp-server-card`, `remote-mcp-stages`, `production-posture`, `retrieval-sota-flag-off`, 그리고 위 표의 파일.
- 이 PR의 게이트 켬 테스트(`magic-bytes`, `native-text-gate-on`, `connect-ingest-upload-routes`, 108개)는 이 상태에서도 통과했다.

스위치 PR은 #835 머지 뒤에 만들고 전체를 다시 돌린다.

- [ ] 아직 manifest만 보는 곳: `app/api/openapi/route.ts`의 `declaredMimeType` enum 2곳, `lib/agent-mcp-tools-workflow.ts`의 `accepts`, 업로드 거절 문구(`acceptedFormatSentence`). #835의 manifest 행이 들어오면 따라오는지 확인.
- [ ] 로컬 도구의 확장자 목록: `packages/tavonel-mcp/local-discovery.mjs`의 `UPLOADABLE_EXTENSIONS`(npm 릴리스 필요), `nextjs/public/developer/tavonel-source-agent.py`의 `MIME_BY_SUFFIX`.

## 켠 뒤

- [x] 형식별 live E2E 4/4 PASS (2027-01-02). ledger 행 확인 여부는 기록 없음.
- 계속 거절: 전역 컬렉션의 text, `.jsonl`, UTF-8이 아닌 파일(CP949 포함).
- 되돌리기: 스위치 커밋을 revert해 사이트를 먼저 배포한 뒤, 필요하면 워커, CDR 순으로 `"0"`을 배포한다(핀과 시험도 함께). 추가된 컬럼은 남는다.
