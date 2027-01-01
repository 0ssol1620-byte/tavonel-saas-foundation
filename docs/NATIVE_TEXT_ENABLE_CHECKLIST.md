# Native text 실전 개방 체크리스트 (`NATIVE_TEXT_INPUTS_LIVE` → `true`)

2027-01-02, 기준 `5b9abbd1a`. 설계는 [ADR-native-text-source-anchors](adr/ADR-native-text-source-anchors.md).
`NATIVE_TEXT_INPUTS_LIVE`는 `false`다. 아래 "배포" 항목이 끝나기 전에는 켜지 않는다.

## 켜면 동작하는 것 (게이트 뒤에 배선됨)

- 업로드 confirm·Connect confirm·triage의 바이트 검사(`lib/magic-bytes.ts`): UTF-8, NUL 없음, `%PDF`/`MZ`/`ELF`/`PK`와 이미지 head 거부. JSON은 512바이트 미만이면 파싱, 그 이상이면 첫 문자만 본다.
- 파일 선택 `accept`(workspace, pricing), 파일명으로 MIME 추론(빈 `.md`, `application/vnd.ms-excel`인 `.csv`).
- split-plan·inventory·source-fit의 5 MiB 한도, Connect route table의 `cloud_native`, Connect upload capability/confirm.
- `server/foundation/uploadCapability.ts`의 타입. 게이트를 켠 상태에서 루트와 `nextjs`의 `tsc --noEmit`가 통과한다(2027-01-02 로컬).

알려진 오탐: 내용이 `MZ`로 시작하는 텍스트(예: 첫 헤더가 `MZ`인 CSV)는 415로 거절된다.

## 배포 (순서대로)

- [ ] Core `ai-knowledge-compiler` `17c6bb06`(#216) 이상이 실제 배포됐는지 커밋 확인. 머지는 배포가 아니다.
- [ ] `source_anchor` 컬럼·RPC가 프로덕션에 있는지 조회(#834는 migration 이력 `20270101174524`를 보고했다).
- [ ] CDR 이미지 빌드·검증 후 `TAVONEL_CDR_NATIVE_TEXT="1"` 배포. `tests/test_text_source.py`의 `"0"` 핀도 갱신.
- [ ] 그다음 CDR 워커 `"1"` 배포(워커가 먼저면 404 재시도 후 dead-letter). `native-text.test.ts`의 `"0"` 핀도 갱신(#834).
- [ ] `TAVONEL_PAGE_METER_COHORT` 결정. hold 200 page라 600,000 code point 초과분은 과소 청구.
- [ ] #835(읽기·viewer·Ask·MCP, manifest의 native 행) 머지, 두 repo의 locator kind `text`/`delimited`.

## 스위치 PR

- [ ] `shared/nativeTextInputs.ts`의 `true`.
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
#835가 머지된 뒤에는 manifest 행이 늘어 더 깨질 수 있다(예: `mcp-local-discovery.test.ts`). 스위치 PR에서 전체를 다시 돌린다.

- [ ] 아직 manifest만 보는 곳: `app/api/openapi/route.ts`의 `declaredMimeType` enum 2곳, `lib/agent-mcp-tools-workflow.ts`의 `accepts`, 업로드 거절 문구(`acceptedFormatSentence`). #835의 manifest 행이 들어오면 따라오는지 확인.
- [ ] 로컬 도구의 확장자 목록: `packages/tavonel-mcp/local-discovery.mjs`의 `UPLOADABLE_EXTENSIONS`(npm 릴리스 필요), `nextjs/public/developer/tavonel-source-agent.py`의 `MIME_BY_SUFFIX`.

## 켠 뒤

- [ ] 형식별 live fixture 1건씩: 업로드 → confirm → CDR → compile → ledger 행 확인.
- 계속 거절: 전역 컬렉션의 text, `.jsonl`, UTF-8이 아닌 파일(CP949 포함).
- 되돌리기: 게이트를 `false`로 배포. 추가된 컬럼은 남는다.
