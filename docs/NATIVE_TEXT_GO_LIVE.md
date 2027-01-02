# Native text 개방 상태 (2027-01-02)

설계는 [ADR-native-text-source-anchors](adr/ADR-native-text-source-anchors.md).

## 현재 라이브

- `NATIVE_TEXT_INPUTS_LIVE`는 `true`다(`shared/nativeTextInputs.ts`, #839).
- CDR과 워커 모두 `TAVONEL_CDR_NATIVE_TEXT="1"`이다. `service.yaml`과 `wrangler.jsonc`가 같은 값을 고정하고 시험이 확인한다.
- `.md/.txt/.csv/.json` 실전 E2E 4/4 PASS (2027-01-02 운영자 확인. 실행 기록은 이 저장소에 없음).
- 이 값을 `"0"`으로 배포하면 업로드는 받는데 네 형식을 읽지 못한다. 끄려면 [NATIVE_TEXT_ENABLE_CHECKLIST](NATIVE_TEXT_ENABLE_CHECKLIST.md)의 되돌리기를 따른다.

계속 거절되는 것: 전역 컬렉션의 text(`NATIVE_TEXT_COMPILE_UNSUPPORTED`), `.jsonl`, UTF-8이 아닌 파일(CP949 포함).

## 이전 기록 (기준 `5b9abbd1a`, 스위치 PR 이전)

아래는 당시 상태이며 지금과 다르다.
**당시에는 스위치 1줄 PR로 켤 수 없었다.** 켜면 `tsc`가 실패하고, 업로드 confirm이 네 형식을 모두 거절했다.

### #834에서 한 것

ADR "Still missing" 체크박스 6개 중 완료 항목은 **0개**다. Live rollout 3단계의 var 선언만 끝났다(값은 꺼짐).

- 워커 `wrangler.jsonc`: `TAVONEL_CDR_NATIVE_TEXT: "0"` 선언, 시험으로 고정.
- CDR `/v1/sanitize-text`: 5 MiB 경계(intake stage "0"은 413, 그 위 stage는 422)와 비 UTF-8·제어 문자 거절 시험.
- 컬렉션 compile: 게이트가 꺼져 있으면 text를 읽지 않고, 전역 컬렉션의 text 거절도 일어나지 않는다(동작 변화 없음).
- 게이트가 켜진 상태의 intake 검증 시험(`.md/.txt/.csv/.json`).

### `true` 전에 남은 코드

스위치를 막는 것 (코드에서 확인):

1. **업로드 confirm.** `lib/magic-bytes.ts`의 `verifySourceSignature`는 text MIME을 모른다(`SOURCE_MIME_UNQUALIFIED`, 415). 호출: `api/uploads/confirm`(2곳), `lib/ingest-upload.ts`, `api/v1/uploads/triage/complete`. ADR에 없던 항목이다. text에는 signature가 없으므로 대신 무엇을 검사할지 정해야 한다.
2. **타입.** 플래그를 켜면 `server/foundation/uploadCapability.ts:57`에서 루트 `tsc`가 실패한다.
3. **파일 선택과 MIME 추론.** `accept`는 manifest에서만 나온다. 브라우저가 MIME을 비워 보내는 `.md`는 `workspace/page.tsx`, `lib/intake/inventory.ts`가 `qualifiedDocumentInputs`에서만 추론해 거절된다.
4. **manifest만 보는 경로.** `ingest-upload.ts`(Connect), `intake/split-plan.ts`, OpenAPI의 MIME enum, MCP 도구의 `accepts` 목록.

ADR 체크리스트에 남은 것:

5. `source_anchor` 되읽기: retrieval store select, `ContextPacketItem`, citation, `contentDigest` 재검증.
6. `parseChunks`(Ask 키워드 폴백, competency coverage)는 native chunk를 건너뛰고, `buildWorldReadModel`은 native chunk가 있으면 `null`이다. label correction은 미검증.
7. Viewer text pane, citation 라벨, MCP `metadata.anchors[]`와 sealed id `v: 3`, OpenAPI.
8. projection이 `canonicalDocuments[].blocks[].sourceRefs`와 knowledge model ref를 재검증하지 않는다.
9. 두 repo의 locator kind `text`, `delimited` 추가, 그다음 manifest row.

### 배포와 확인 (순서대로)

| 항목 | 상태 |
| --- | --- |
| migration `native_text_source_anchor` | 프로덕션 migration 이력에 있음(`20270101174524`, 2027-01-02 조회). 컬럼·RPC는 따로 조회하지 않음. ADR의 "not applied"는 낡음 |
| Core 배포 | `ai-knowledge-compiler` `17c6bb06`(#216, 네이티브 텍스트 + dedupe hotfix) 이상. 실제 배포 커밋 미확인 |
| CDR 이미지 빌드·검증, `service.yaml` `"1"` 배포 | 미완 (founder). `tests/test_text_source.py`의 `"0"` 핀도 함께 변경 |
| 워커 `"1"` 배포 | CDR 다음에. `native-text.test.ts`의 `"0"` 핀도 함께 변경 |
| `TAVONEL_PAGE_METER_COHORT` | 미결정. hold 200 page라 600,000 code point 초과분은 과소 청구 |
| 형식별 live fixture 1건씩 compile, ledger 행 확인 | 미완 |

### 스위치 PR에 들어갈 것

- `shared/nativeTextInputs.ts`의 `true`.
- "꺼짐"을 고정한 시험 갱신: `native-text-intake-billing.test.ts`, `native-text-compile-input.test.ts`, `text-source-intake.test.ts`, `format-census.test.ts`(판정 matrix 핀).

켠 뒤에도 거절되는 것: 전역 컬렉션의 text(`NATIVE_TEXT_COMPILE_UNSUPPORTED`), `.jsonl`, UTF-8이 아닌 파일(CP949 포함).
