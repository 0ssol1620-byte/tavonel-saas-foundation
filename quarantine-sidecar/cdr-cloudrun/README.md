# TAVONEL Cloud Run PDF-Raster CDR

## Purpose and activation state

This directory contains a **format-changing Content Disarm and Reconstruction (CDR) service** for the isolated TAVONEL SaaS Foundation. It is an alternative to a managed CDR vendor when customer documents must remain in the APAC deployment boundary. The service accepts a source only after the Cloudflare quarantine sidecar supplies an independent HMAC, short-lived timestamp, request ID, and source SHA-256. It converts qualified Office and text inputs to PDF with LibreOffice, decodes qualified raster images with Pillow under explicit page/pixel ceilings, rasterizes PDF pages with PDFium through pypdfium2, and returns a newly created image-only PDF.

The service is designed for **Google Cloud Run first generation in `asia-northeast3` (Seoul)**. First generation Cloud Run uses gVisor as its container sandbox, while Cloud Run resource data is stored in the selected region. [1] [2] A source-built Cloud Run revision is deployed but has no runtime HMAC configured, so the CDR service itself returns structured fail-closed `503` responses. The active Cloudflare Worker has no CDR runtime configuration and remains HTTP 503 fail-closed; it cannot accept or process customer bytes.

> The PDF-raster pathway intentionally changes every approved source into `application/pdf`. This removes active document content and source metadata but does not preserve editable Office structure, native HWP/HWPX, archives, or original rendering guarantees. Downstream OCR must operate on the reconstructed PDF only.

## Qualified and rejected formats

| Source category | Qualified by this adapter | Sanitized output | Reason |
|---|---:|---|---|
| PDF | Yes | Image-only PDF | Direct page render and rebuild |
| DOCX, XLSX, PPTX, ODT/ODS/ODP | Yes, subject to package inspection | Image-only PDF | LibreOffice conversion, then page rebuild |
| TXT, CSV | Yes | Image-only PDF | LibreOffice conversion with a pinned import filter (UTF-8; CSV comma-separated), then page rebuild |
| HTML/HTM | Yes, subject to reference inspection | Image-only PDF | Writer/Web conversion, then page rebuild. Markup carrying a script, a frame, a stylesheet link, an `@import`, a CSS `url(...)`, a `meta http-equiv` or any `src`/`srcset`/`background` attribute is refused **before** LibreOffice opens it, because Writer/Web resolves linked resources at import time |
| Markdown | No | — | LibreOffice ships a Markdown export filter and no import filter; a `.md` would be refused by `soffice` or imported as untyped text, which is not what "Markdown support" would mean |
| EML / email | No | — | An email is a MIME part tree with headers and attachments; nothing here parses one, and it needs a reader and an `email` locator kind rather than a whitelist entry |
| Legacy DOC/XLS/PPT | No | — | Binary Office macro/password safety is not empirically qualified in this exact container |
| JPEG, PNG, TIFF, GIF | Yes | Image-only PDF | Image renderer, then page rebuild |
| HWP/HWPX | No | — | Not yet empirically qualified in this exact container image |
| ZIP/archive | No | — | Archive expansion requires a separate bounded, per-entry CDR design |
| Executables, scripts, HTML referencing external or active content, password-protected PDFs, macro/embedded-object Office packages, or unsupported files | No | — | Rejected before renderer invocation or conversion |

The whitelist itself is not maintained here. `shared/capabilityManifest.ts` in the site repository emits `shared/capabilityInputs.generated.json`, and `tests/test_text_inputs_and_manifest_parity.py` holds `ALLOWED_INPUTS` to it -- the three lists (this service, the Cloudflare worker, the site manifest) agreed by memory before, which is how a format gets added in one deployable and forgotten in two. Nothing reads that file at runtime; the test is the coupling.

A format reaches this service *before* it reaches the site, never the other way round: `TEXT_INPUTS_LIVE` in the manifest keeps TXT/CSV/HTML off the upload whitelist until an image built from this directory is released, because the reverse order is an upload the customer pays for and a 422 afterwards.

The service accepts at most **5 MiB original input**, **80 pages**, **30 million rendered pixels per page**, **80 million rendered pixels total**, and **18 MiB reconstructed output**. The Cloudflare sidecar enforces the same 5 MiB ceiling and format allowlist before it can mint a browser-to-R2 upload URL for this provider. Any failure leaves the original in quarantine and creates no immutable approval.

Those are the literals a deployment gets by default. A revision deployed with `TAVONEL_INTAKE_CEILING_STAGE=1b` (WO-CEILING-2, the stage the Foundation serves from 2026-12-09) and `TAVONEL_CDR_OUTPUT_BUDGET=1` accepts **25 MiB original input** and still **80 pages / 18 MiB output**; `/health` states both (`intakeCeilingStage`, `outputBudgetBytes`). The literals in `app.py` stay at 5 MiB so a revision that does not name the stage is the stage-0 processor, and `nextjs/lib/intake-ceiling-cross-tree.test.ts` fails if one of them moves.

### Renderer licensing

The renderer path intentionally uses permissive dependencies only. `pypdfium2==5.13.0` is distributed under Apache-2.0 or BSD-3-Clause and bundles PDFium, which uses a BSD-style licence plus dependency notices. Those wheel-provided PDFium/dependency licence files must remain present in the container distribution. `Pillow==12.3.0` uses the MIT-CMU licence. PyMuPDF/MuPDF is not used by this proprietary service.

Every licence name in `NOTICE` is read from the installed distribution's own metadata, never
guessed, and `NOTICE` is copied into the image so it travels with the distribution it describes.
`tests/test_renderer_licensing.py` is the ratchet that keeps this true: it fails if `fitz`/PyMuPDF
reappears in `requirements.txt`, the sources, the Dockerfile or the deploy YAML; if it is importable
in the environment under test — which is how the qualification job proves the *built image* is
clean, not just the source tree; if a direct dependency loses its exact `==` pin; or if a pinned
dependency has no `NOTICE` row. What `NOTICE` still does **not** cover — unpinned transitive
dependencies, and a machine-readable SBOM of the deployed image digest — is stated at the bottom of
that file rather than left implicit.

## Security contract

The sidecar posts to `/v1/disarm` using multipart field `source` and these headers:

| Header | Contract |
|---|---|
| `x-tavonel-input-sha256` | `sha256:<lowercase-hex>` digest of the original browser upload |
| `x-tavonel-cdr-timestamp` | ISO-8601 UTC timestamp, accepted only within 300 seconds |
| `x-tavonel-cdr-request-id` | 16–160 character unique token |
| `x-tavonel-cdr-signature` | Unpadded base64url HMAC-SHA256 of `timestamp.requestId.inputSha256` using `TAVONEL_CDR_HMAC` |

The service recomputes the streamed upload digest before rendering. A mismatch, invalid HMAC, expired request, duplicate request ID within the live instance, unsupported MIME/extension pair, macro/embedded Office package, input limit, conversion failure, rendering-budget breach, or output limit yields no clean verdict. All error and health responses use `cache-control: no-store`. It returns a raw PDF only with all of the following response headers:

| Response header | Required value |
|---|---|
| `content-type` | `application/pdf` |
| `x-tavonel-cdr-status` | `clean` |
| `x-tavonel-input-sha256` | Exact original input digest |
| `x-tavonel-cdr-output-mime` | `application/pdf` |
| `x-tavonel-cdr-output-sha256` | Exact digest of returned reconstructed PDF |
| `x-tavonel-malware-scan` | Scanner verdict bound to the input digest, see "Malware scanning" |
| `cache-control` | `no-store` |

The sidecar independently verifies every header, computes the output digest again, scans the reconstructed PDF with ClamAV, and only then stores the sanitized bytes under the immutable tenant prefix. It records both original and sanitized MIME/digest metadata. Candidate OCR output is still not an active knowledge world.

Cloud Run terminates HTTPS before the container, so direct end-to-end mTLS is not a property of this deployment. The caller presents two independent credentials on every request: the short-lived HMAC contract above, and a Google-signed ID token for this service's audience that the Worker obtains through the Vercel identity broker by workload identity federation (`nextjs/lib/cdr-workload-identity.ts`, `foundation-cdr-worker/src/identity.ts`), with no downloaded service-account key. A process-local guard rejects duplicate request IDs for 300 seconds while the CDR instance that saw them remains alive; it is **not durable across a Cloud Run restart and not shared between instances**, so the endpoint retains a bounded replay residual risk if an authenticated request were captured. Both credentials travel inside the request, so the ID token (valid for about an hour) is **not** an independent defence against capture and replay: whoever captured the request holds it too. With `maxScale` 3 (2026-11-10, general availability) a captured request could be accepted once per instance that is alive at some point inside its 300-second window. Three bounds the instances alive at the same time, not that count: with `minScale` 0 an instance that is replaced inside the window starts with an empty guard. What a replay buys is bounded either way: a render of bytes the captor already holds, returned to the captor, and never a read of another tenant's document, because a request carries its own source. [3]

## Local evidence

The current PDFium/Pillow revision is locally verified on Windows for the runnable Python suites, including PDF, PNG, multi-frame GIF, HMAC/replay/digest, malware adapter, and service-definition contracts. The exact pinned `pypdfium2==5.13.0` + `Pillow==12.3.0` application suite also passes in an isolated dependency target. This machine has neither Docker nor LibreOffice, so the revised Linux/LibreOffice container result is **not yet claimed** here. The required exact-image qualification is encoded in `.github/workflows/malware-scan-qualification.yml` and must pass for the pushed exact SHA before this evidence is promoted. All fixtures are harmless PDFs or synthetic byte strings; no customer data or production secret is used.

```bash
sudo docker build --network=host -t tavonel-pdf-raster-cdr:local .
sudo docker run --rm --network host \
  -e TAVONEL_CDR_HMAC=fixture-cdr-hmac-secret-that-is-long-enough-123 \
  -v "$PWD/tests:/tests:ro" \
  tavonel-pdf-raster-cdr:local \
  python -m unittest discover -v -s /tests
```

The container suite verifies structured no-store health and disarm failure with no HMAC, invalid HMAC rejection, duplicate authenticated-request rejection, source digest mismatch rejection, ZIP rejection, macro-bearing OOXML rejection, legacy binary Office rejection, PNG and multi-frame GIF normalization, empirically generated DOCX/XLSX/PPTX conversion plus TXT/CSV/HTML conversion through the LibreOffice packages installed by the Dockerfile, and successful creation of text-free image-only PDFs with exact output digests. The sidecar contract suite separately verifies provider HMAC generation, output MIME/digest binding, 5 MiB and archive pre-upload rejection, and legacy generic/Cloudmersive fail-closed behavior.

## Text-layer-first reading (`/v1/text-layer`, 기본 꺼짐)

`TAVONEL_CDR_TEXT_LAYER_FIRST`가 `"1"`일 때만 동작한다. 미설정이나 `"0"`이면 서명 검증 뒤 503(서비스 쪽 사정이지 문서의 문제가 아니다)이고, 그 밖의 값이면 서비스가 부팅하지 않는다. `service.yaml`은 `"1"`로 고정한다(2026-12-25부터 라이브 리비전이 켜 둔 상태를 유지). 결정과 경계는 `docs/adr/ADR-2026-11-02-text-layer-first-cdr.md`에 있다.

`/v1/disarm`과 같은 서명 요청, digest 확인, 악성코드 검사, 패키지·HTML 거부, LibreOffice 변환, 쪽·픽셀 상한을 거친 뒤 같은 프로세스에서 네트워크 없이 PDFium으로 원본의 텍스트 레이어를 읽는다(`text_layer.py`). 쪽마다 `textlayer`, `ocr:no-text-layer`, `ocr:geometry-unsupported`, `ocr:hidden-text-suspect`, `ocr:image-content` 중 하나로 정하고 JSON receipt(`tavonel.cdr_text_layer.v1`)를 돌려준다. 아래 휴리스틱 중 하나에 걸리는 글자가 하나라도 있는 쪽은 OCR로 보내고 플래그를 단다: 잉크 없음, 잉크가 글자 픽셀 상자의 0.15 미만(얇은 띠만 남긴 clip·도형), 쪽 밖, Tr 3·7, 텍스트 행렬로 잰 em 크기 5.5 px 미만 또는 글자 상자 높이 2.5 px 미만, 다른 텍스트 객체의 글자와 작은 상자의 0.25 이상 겹침(덜 닿으면 이웃 상자 밖에 자기 잉크 필요), 같은 텍스트 객체의 글자와 작은 상자 면적의 0.5 이상 겹침.

**이것은 적대적 입력에 대한 휴리스틱이고, 완전성은 주장하지 않는다.** 이전 두 판은 실제보다 넓게 적었다(REVIEW-PRODUCT-R2 B1, R3 B1). 시도한 구성과 결과는 ADR §3.2 표에 있다. 요약하면:

| 결과 | 구성 |
|---|---|
| 잡힘 | 보이는 글 위·아래·반 줄 아래의 흰 글자, 보이는 글 위의 Tr 3, 1–2 pt 글자, TJ·Tc·두 객체로 한 자리에 쌓은 문장, 전부 가린 clip·도형, 14 pt 글자에 0.4–3 pt 띠만 남긴 clip·흰 도형(R3부터), 1 pt 글자를 30배 늘리고 90° 돌림(R3부터), 14 pt 글자의 `1`–`20 Tz` |
| 못 잡음 | 14 pt 글자에 4 pt 이상 띠를 남긴 부분 가림, `30 Tz` 이상, 3.7 pt 이상의 작은 검은 글씨, 회색 차이가 48보다 충분히 큰 옅은 글자(흰 바탕 0.70·0.75), 0.5 미만의 같은 객체 겹침, 글자 지도 위조(`/Differences`+`/ToUnicode`, Type3, 모양을 바꾼 임베디드 글꼴) |

예외 두 가지: 끄고 렌더해도 쪽의 픽셀이 하나도 안 바뀌는 텍스트 객체(흰 조판 슬러그)는 쪽의 문자·숫자 5%까지 본문에서 빼고 통과하고, `ff`·`fi`·`fl`·`ffi`·`ffl` 합자의 글자끼리는 겹침으로 세지 않는다.

`textlayer` 쪽의 글은 읽는 순서로 돌려준다. 한 줄 안의 토큰은 왼쪽에서 오른쪽으로 놓고(PDFium은 콘텐츠 스트림 순으로 준다), 숫자·통화 기호에 붙은 작고 올라간 숫자는 `^{n}`으로 적는다(각주 `5` + `13,800`이 `513,800`으로 읽히지 않게). 오른쪽에서 왼쪽으로 쓰는 글자, 회전한 글자, 서로 겹치는 토큰, 기준선이 둘 이상인 줄은 PDFium 순서를 그대로 둔다. 쪽 판정은 바꾸기 전 글자로 한다.

글자 지도 위조는 어떤 기하 규칙으로도 잡을 수 없다. 렌더 차분은 글자 자리에 잉크가 있다는 것만 보여 주고, 그 잉크가 레이어의 글자라는 것은 보여 주지 못한다. OCR 증인만 잡는다. 그래서 **`textlayer`는 경로 우선순위일 뿐 OCR 생략 허가가 아니다.** 같은 문서의 shadow OCR 증인이 그 쪽에서 일치하고 그 일치율이 창업자가 정한 임계값 이상이 되기 전에는, 텍스트 레이어가 어떤 쪽의 OCR 출력도 대신하지 않는다(ADR §3.5, §5, §8). worker 쪽은 구현하지 않았으므로 지금 OCR 생략은 0쪽이다. 깨진 레이어는 문서 전체를 `refused`로 돌려주고 텍스트를 하나도 내보내지 않는다. 문서를 만들지 않으므로 래스터 PDF는 그대로 유일한 하류 문서다. 시험은 `tests/test_text_layer.py`.

## Native text sources (`/v1/sanitize-text`, 기본 꺼짐)

`TAVONEL_CDR_NATIVE_TEXT=1`일 때만 등록된다. `.md`, `.txt`, `.csv`, `.json`, `.jsonl`을 PDF로 렌더하지 않고, 서명 요청 → digest 확인 → ClamAV 검사 → 파싱 순서로 정규화된 UTF-8 bytes(`text/plain; charset=utf-8`)와 `tavonel.sanitized_text.v1` manifest(`x-tavonel-text-manifest` 헤더)를 돌려준다. 규칙은 `shared/textSourceIntake.ts`와 같고 `shared/textSourceFixtures.json`을 두 시험이 함께 돌린다. CDR worker는 worker 쪽 `TAVONEL_CDR_NATIVE_TEXT=1`일 때만 이 경로를 부른다(기본 꺼짐). 프로덕션 정의(`service.yaml`, worker `wrangler.jsonc`)는 둘 다 `"1"`로 배포한다. 시험은 `tests/test_text_source.py`. 설계: `docs/adr/ADR-native-text-source-anchors.md`.

## Native office cell reader (`/v1/native-read`, 기본 꺼짐)

WO-E-TBL-1, `ADR-2026-11-18-structured-table-routes` route A. `TAVONEL_CDR_NATIVE_READ`는 부팅 때 한 번 읽는다. 미설정이나 `"0"`이면 라우트를 등록하지 않고 인증 경로도 늘리지 않으므로 서비스 동작이 바뀌지 않는다(`/v1/native-read`는 다른 없는 경로와 같은 404). 그 밖의 값이면 부팅하지 않는다. `service.yaml`은 `"0"`으로 배포한다.

켜면 `/v1/disarm`과 같은 서명 요청, digest 확인, 악성코드 검사, Office 패키지 거부 뒤에 Core native parser(`parse_non_pdf_to_cir`)를 별도 child 프로세스에서 돌려 `tavonel.native_read.v1`(`shared/nativeReadContract.ts`)을 돌려준다. 표의 셀만 담는다: 컨테이너(시트·슬라이드·본문 순번), 표 번호, 통합문서의 셀 주소, 병합 범위. bbox는 내보내지 않는다. 수식은 원문과 파일에 저장된 캐시 값을 따로 담고 계산하지 않는다. 캐시 값의 상태는 `cached_unverified`, `cached_declared_stale`(통합문서가 `fullCalcOnLoad`로 스스로 낡았다고 선언), `cached_missing` 중 하나이고 "검증됨"은 없다. 배열 수식(동적 배열·CSE)과 데이터 표 수식은 Core parser가 원문 대신 객체 repr을 넘기므로 원문을 `null`로 내고 `formula_source_unreadable`로 표시한다(캐시 값은 그대로 담는다). 숨긴 시트도 읽되 `hidden_sheet`로 표시한다. 외부 링크 파트·외부 관계, 매크로, 경로 탈출 멤버 이름, 압축 폭탄 모양 패키지, 시트당 500,000셀 초과는 parser가 거부한다.

- 대상: DOCX, XLSX, PPTX. **CSV는 읽지 않는다**(Core parser가 받지 않는다). HTML·SRT·VTT는 이 경로로 보내지 않는다. 문단 텍스트·이미지·차트는 이 문서에 없다.
- 실패는 모두 200 응답의 `native_read: "unavailable"`과 닫힌 이유 코드다(`document`/`operational` 구분). 빈 표 목록으로 실패를 감추지 않는다. 요청 경계(인증, digest, 악성코드 검사)만 오류 상태 코드로 거부한다.
- PDF 경로는 이 reader와 무관하다. `/v1/disarm` 출력은 플래그가 꺼졌을 때, reader가 실패할 때, reader가 없을 때 같다(PDFium의 저장 시각 스탬프와 검사 시간만 호출마다 다르고, 이는 플래그와 무관하다). 시험은 `tests/test_native_reader.py`.

**Vendored code.** `vendor/`는 Core `codex/v34-core-int` `783d8d0703878fcd805afb7fd136b6aae694aeb3`에서 `git show`로 바이트 그대로 복사한 47개 파일이고 `vendor/MANIFEST.json`이 파일별 sha256을 고정한다(`vendor/.gitattributes`는 줄바꿈 변환을 막는다). 수정하지 않는다. child가 import 직전에 매번 다시 확인하고, 하나라도 다르거나 목록에 없는 파일이 있으면 `reader_integrity_failed`다. 더 좁은 import 경로: `akc_security/__init__.py`(redis, cryptography, PIL을 import)와 `akc_native_parsers/__init__.py`(pypdf를 import)는 복사하지 않고 실행하지도 않는다. 두 패키지를 `__path__`만 가진 빈 패키지로 등록하고, parser가 `akc_security`에서 가져가는 네 이름은 실제 `__init__`이 가져오는 곳인 `akc_security/files.py`에서 채운다.

**Child bounds.** `python -I -B`, LibreOffice와 같은 최소 환경, 요청 임시 디렉터리, stdin/stdout/stderr 닫음(traceback에 문서 내용이 실릴 수 있다). Kernel 한도: `RLIMIT_AS` 2 GiB, `RLIMIT_CPU` 30 s, `RLIMIT_FSIZE` 입력 상한 + 16 MiB, `RLIMIT_NOFILE` 64, `RLIMIT_NPROC` 0(스레드·프로세스 생성 불가). 각 한도를 설정 뒤 다시 읽어 확인하고, 하나라도 안 되면 `sandbox_unavailable`로 거부한다(`resource`가 없는 Windows 개발 PC가 그렇다). 그다음 Python 수준에서 socket 생성·이름 해석·프로세스 생성을 막는다. 벽시계 한도 40 s는 부모가 건다. 모든 수치는 시작값이고 측정값이 아니다. 단 하나의 로컬 측정(Windows, 이미지 아님, `v34-lanes/receipts/WO-E-TBL-1/measure.out.json`): 셀 100,000개 통합문서의 결과 JSON이 31.7 MB라 결과 상한 16 MiB에 걸려 `output_limit`가 된다. 지금 상한으로는 셀이 대략 5만 개를 넘는 통합문서는 native로 읽히지 않고 PDF 경로만 남는다.

Cloud Run이 이 child에 주지 못하는 것: seccomp 필터나 child 전용 network namespace가 없다. 그래서 C 확장이 OS를 직접 불러 여는 소켓은 Python 수준 차단으로 막히지 않고, 그 경로는 `service.yaml`의 no-NAT VPC egress에 기대는데 production에 그 annotation이 있는지는 확인되지 않았다. Cloud Run(gen1/gVisor)이 위 `setrlimit`을 모두 지키는지도 확인되지 않았다. 지키지 않으면 child가 `sandbox_unavailable`로 거부한다.

**아직 이미지에 없는 것.** reader의 Python 배포본(openpyxl, et-xmlfile, defusedxml, python-docx, python-pptx, XlsxWriter, lxml, beautifulsoup4, soupsieve, pydantic, pydantic-core, annotated-types, typing-inspection, typing-extensions)은 `requirements.txt`에 없다. NOTICE의 라이선스 문자열은 설치된 메타데이터에서 읽어야 하고 intake register 행도 필요하기 때문이다. 그 전까지 이미지에서 플래그를 켜면 `reader_absent`로 답한다.

## 측정 한도와 쪽 범위 래스터 (D1 1단계, 기본 꺼짐)

production 한도는 `app.py`의 리터럴 `MAX_INPUT_BYTES`(5 MiB), `MAX_PAGES`(80), `MAX_OUTPUT_BYTES`(18 MiB) 그대로다. `service.yaml`은 아래 변수를 하나도 설정하지 않으며 `tests/test_service_definition.py`와 `nextjs/lib/intake-ceiling-cross-tree.test.ts`가 그것을 지킨다. 측정용으로만 띄운 **별도 Cloud Run 서비스**에서만 쓴다. production 서비스에 이 변수를 가진 revision이나 tag를 만들지 않는다: 다음 `gcloud run deploy --image`가 env를 물려받고, `latestRevision: true` traffic이면 그 revision이 production이 된다. 측정 전후로 production `/health`에 `measurementLimits`가 없음을 기록하고, 측정이 끝나면 측정 서비스를 지운다.

| 변수 | 범위 | 뜻 |
|---|---|---|
| `TAVONEL_CDR_MAX_INPUT_BYTES` | 1 – 50 MiB | 원본 바이트 상한 |
| `TAVONEL_CDR_MAX_PAGES` | 1 – 500 | 쪽 상한 |
| `TAVONEL_CDR_MAX_OUTPUT_BYTES` | 1 – 128 MiB | 래스터 PDF 상한 |
| `TAVONEL_CDR_RASTER_RANGE_PAGES` | 1 – 64 | 쪽 범위 래스터. N쪽씩 그리고 저장한 뒤 이어 붙인다. 문서 전체 픽셀 상한(80 M)이 범위마다 적용된다. 미설정이면 문서 전체가 한 범위(production 경로) |

설정했는데 범위 밖이거나 정수가 아니면 서비스가 부팅하지 않는다. 기본값과 다른 한도로 뜬 revision은 `/health`에 `measurementLimits`를 싣는다(production 응답은 그대로). 측정은 `measure_limits.py`로 한다(문서별 바이트·쪽·OCR range 수·시간, 후보 한도별 허용 건수와 분모). receipt에는 파일 이름 없이 원본 sha256만 남는다. 실제 한도를 올리는 것은 여전히 세 트리(`shared/intakeCeiling.ts`, worker, GPU reader)의 리터럴을 같이 바꾸는 별도 변경이다.

## 출력 바이트 예산 (WO-CEILING-4, 기본 꺼짐)

래스터 PDF의 크기는 입력 바이트가 아니라 쪽 수 x 픽셀 x 엔트로피를 따른다. 지금은 모든 쪽이 무손실 Flate RGB 비트맵이라, WO-CEILING-3에서 사진형 25 MiB / 80쪽 원본이 213 MiB로 나왔다(18 MiB를 넘으면 이름 있는 거절, Cloud Run의 32 MiB 비스트리밍 응답 상한을 넘으면 플랫폼 HTTP 500이고 worker는 그것을 재시도한다).

`TAVONEL_CDR_OUTPUT_BUDGET=1`이면 쪽마다 "남은 예산을 남은 쪽 수로 나눈 몫"에 들어가는 가장 높은 충실도의 인코딩을 고른다(`RASTER_LADDER`: Flate RGB -> JPEG RGB q85 -> q70 -> q60 -> JPEG 회색 q60 -> 회색 q45 -> 회색 q60 0.75배). 맨 위 단계는 오늘의 출력과 같으므로 몫 안에 들어가는 쪽은 바뀌지 않는다. 마지막 두 단계는 2026-12-08 1b 재측정에서 80쪽 하프톤·노이즈 문서 4건이 다섯 단계로는 예산을 넘겨 이름 있는 422로 거절되자 추가한 것이다(회색 q60 한 쪽이 214~245 KiB인데 몫은 235 KiB). 0.75배 단계는 픽셀만 줄이고 쪽 상자는 그대로다. 예산은 세 트리가 이미 고정한 handoff 상한(`LIMITS.output_bytes`)을 스트리밍 응답 한 번이 싣는 44 MiB로 자른 값이다(2026-12-15 전에는 비스트리밍 응답 상한 32 MiB에서 1 MiB를 뺀 31 MiB였다. `/v1/disarm`은 이제 content-length 없이 청크로 스트리밍하고, 길이는 `x-tavonel-cdr-output-bytes` 헤더에 싣는다. 사다리는 먼저 예전과 같은 31 MiB 목표로 타고, 어떤 단계로도 맞지 않을 때만 44 MiB로 한 번 더 탄다. 그래서 31 MiB에 들어가던 문서는 이전과 바이트까지 같다. Cloud Run에서의 실측은 아직 없다). 마지막 단계로도 맞지 않으면 전과 같은 이름의 422(`CDR sanitized output is outside the controlled-beta size limit`)로 거절하며 잘라서 돌려주지 않는다. 켜진 revision은 `/health`에 `outputBudgetBytes`를, `/v1/disarm` 응답에 `x-tavonel-cdr-raster-budget`(단계별 쪽 수)을 싣는다. `service.yaml`은 이 변수를 설정하지 않는다(production은 계속 꺼짐). 스위치 값은 정확히 `"1"`(켬) 또는 `"0"`(끔)이며, 비어 있거나 설정하지 않으면 `"0"`과 같다. 그 밖의 값(`true`, `yes`, `on`, `2`, `01` 등)은 부팅 자체를 의도적으로 거부한다(`TAVONEL_CDR_OUTPUT_BUDGET must be 0 or 1`, 서비스가 기동하지 않음). 운영자는 `true`를 입력하면 안 된다. 잘못 넣으면 예산이 꺼진 채 돌지 않고 새 revision이 crash-loop에 빠지며, 되돌리는 방법은 트래픽을 이전 revision으로 옮기는 것이다. JPEG 단계의 OCR 영향은 40쪽 비교만 있고 보정된 값이 아니며, 뒤에 붙은 회색 q45·0.75배 단계의 OCR 영향은 **측정한 적이 없다.**

## Deployment gate for Google Cloud Run

The isolated Foundation target has not yet enabled its Cloud Run API or configured billing. A future deployment requires user approval because it creates external Cloud Run, Cloud Build, Artifact Registry, and potentially billed resources. No production or customer key belongs in source control, shell history, image layers, browser storage, or application logs.

The Foundation deployment needs a dedicated, server-only `TAVONEL_CDR_HMAC` value stored in Foundation Google Secret Manager and mirrored as a separate Foundation Cloudflare Worker secret. It must not reuse the sidecar HMAC and must never be printed. The synthetic service should use these settings:

| Setting | Required production value |
|---|---|
| Region | `asia-northeast3` (Seoul) |
| Execution environment | First generation (gVisor sandbox) |
| Authentication/ingress | Cloud Run IAM: the Worker presents a Google ID token for the service audience, minted through the Vercel identity broker by workload identity federation, and the strict app HMAC stays mandatory. `service.yaml` declares `ingress: internal`; the live revision's ingress is whatever `gcloud run services describe` reports, and is read there, not assumed from this table |
| Scaling | min instances `0`, max instances `3` (equal to the Cloudflare consumer `max_concurrency`), concurrency `1` |
| Resources | per `service.yaml`: `cdr` 2 vCPU / 4 GiB and `clamd` 2 vCPU / 4 GiB, 300 second request timeout |
| Logging | No application access log; never log multipart content, name, digest, or authentication headers |
| Egress | Initial synthetic service has no app-level outbound calls but is not yet network-denied; Direct VPC `all-traffic` with **no Cloud NAT** is a separately approved hardening step because it creates network resources |
| Health endpoint | `GET /health`, expected JSON `{"status":"ok", ...}` only after HMAC and renderer are available; do not use paths ending in `z`, which Cloud Run reserves |

Cloud Run allows public `run.app` ingress at the network layer when configured as `all`; its documentation recommends layering ingress restrictions with authentication. [4] The first synthetic revision had no Google IAM caller identity and relied on the application HMAC alone. The Worker now authenticates with a federated Google ID token as well (above), and the endpoint is further bounded by short expiry, digest binding, the source-size cap, the three-instance/single-concurrency cap, in-process duplicate rejection and no application access log. It retains the bounded replay residual described in "Security contract", and the outbound-egress residual until the approved network egress controls (Direct VPC, no Cloud NAT) are in place on the live revision. This route must be rejected if a formal network-private caller identity becomes a requirement.

Before configuring the Cloudflare sidecar with the production CDR URL, verify all items below using only a harmless fixture:

1. The Cloud Run service is in `asia-northeast3`, first generation, with max instances `3`, concurrency `1`, and no application access log. Any Direct VPC/no-NAT egress control is treated as a separate approved hardening action, not assumed present.
2. `/health` returns `status: ok` only with the server-side secret configured; `/v1/disarm` rejects any missing/expired/bad HMAC before rendering.
3. A qualified 5 MiB-or-smaller fixture returns a sanitized PDF with exact response headers and zero extractable source text; a ZIP, HWP/HWPX, legacy DOC/XLS/PPT, macro/embedded OOXML/ODF, password-protected PDF, oversize, malformed PDF, HMAC mismatch, duplicate request ID, and digest mismatch are rejected.
4. The Cloudflare sidecar validates the Cloud Run result, re-scans the reconstructed PDF with ClamAV, writes a sanitized immutable object, and retains original input digest as lineage only.
5. Every test fixture and temporary immutable/quarantine object is deleted after evidence is recorded.

After this synthetic qualification, add `TAVONEL_CDR_PROVIDER=tavonel_pdf_raster`, `TAVONEL_CDR_URL`, `TAVONEL_CDR_HEALTH_URL`, and the separate CDR HMAC as server-only Worker secrets. Vercel direct intake remains disabled until the full R2/sidecar synthetic path succeeds. RunPod remains disabled until independently approved release evidence, endpoint qualification, and callback tests succeed.

## Malware scanning

CDR is not antivirus: rasterizing a document removes active content, but it never says whether the
source was malicious. The service therefore scans the source with ClamAV **after** the authenticated
digest is confirmed and **before** anything parses it — the Office package guard, LibreOffice and the
renderer all run only once a verdict exists.

`malware.py` is a port of the Core API adapter `services/api/src/akc_api/malware.py` (SHA `e03d5bf`),
so both services refuse with the same vocabulary. It uses the standard library only; clamd's INSTREAM
protocol is four socket writes and a client library would add a dependency to the hostile-data path.

### Outcomes

| Condition | HTTP | `detail.code` | Written |
|---|---:|---|---|
| Signature hit | 422 | `MALWARE_DETECTED` (with `signature`, `scannedSha256`) | nothing |
| clamd unreachable, or required and unconfigured | 503 | `SCANNER_UNAVAILABLE` | nothing |
| clamd took the bytes and did not answer inside the read budget | 503 | `SCAN_TIMEOUT` | nothing |
| Reply undecodable, or carried no verdict | 503 | `SCANNER_INVALID_RESPONSE` | nothing |
| Clean | 200 | — | sanitized PDF |

A clean response adds one header to the existing set:

| Response header | Required value |
|---|---|
| `x-tavonel-malware-scan` | Compact JSON `{"engine","signatureVersion","scannedSha256","verdict","durationMs"}` |

`scannedSha256` is the digest the caller authenticated, so the verdict is bound to the exact bytes —
and hence to the SourceVersion the Worker records — rather than being a claim that floats beside them.
`/health` reports `scannerReady`, and returns 503 when scanning is required and the scanner cannot be
pinged, because an instance that would refuse every request is not healthy.

**There is no opt-out and no bypass.** Core's `allow_development_antivirus_bypass` is deliberately
not ported. `scan_stream` has exactly one non-raising outcome — a clean verdict from a reachable
engine — so no caller holds a branch that could promote anything else: an unreachable scanner, an
unconfigured one, a hung one and an undecodable reply all raise, and `/v1/disarm` turns each into a
refusal that writes nothing. `MALWARE_SCAN_REQUIRED` states the invariant rather than switching it:
unset or exactly `1` is the only accepted state, and any other value is a configuration error that
refuses at import (the process does not start), on every request, and on `/health`. A suite with no
clamd uses a fake socket speaking the real protocol (`tests/clamd_stub.py`), never a flag.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MALWARE_SCAN_REQUIRED` | `1` | Must be unset or exactly `1`; anything else refuses at startup and on every request |
| `CLAMD_HOST` / `CLAMD_PORT` | — / `3310` | TCP clamd; localhost in the sidecar deployment |
| `CLAMD_SOCKET` | — | Unix socket path; takes precedence over host/port |
| `CLAMD_CONNECT_TIMEOUT_SECONDS` | `3` | Connect budget; exceeded ⇒ `SCANNER_UNAVAILABLE` |
| `CLAMD_READ_TIMEOUT_SECONDS` | `20` | Reply budget; exceeded ⇒ `SCAN_TIMEOUT` |
| `CLAMD_CHUNK_BYTES` | `1048576` | INSTREAM chunk size |

A value that cannot be a positive number is a refusal, not a silently restored default.

### The sidecar image and its licence

`service.yaml` pins `clamav/clamav:1.5.4` by tag **and** by index digest
`sha256:f0954d679017eb6d48221e2b2be3ac5457bf278a844f39b672376f55a085f591`, observed 2026-09-06.
ClamAV 1.5.4 is **GPL-2.0-only with an OpenSSL linking exception**. It runs as a separate process and
is reached over its documented socket protocol; `libclamav` is not linked into any TAVONEL binary.
That is the ClamAV project's own daemon architecture, not a workaround — but note that no official
ClamAV or FSF statement endorsing this reading for this use case was found, so the licence-scope
conclusion itself is recorded as unconfirmed in
`research/RECEIPT_MALWARE_SCANNING_2026-09-06.md`, which is the source for every fact in this section.

### Scan limits against the intake ceiling

The intake ceiling is `MAX_INPUT_BYTES` = 5 MiB, enforced by `copy_and_digest` and by the Cloudflare
sidecar before an upload URL is minted. The stock `clamd.conf` shipped in the image is above it by
two orders of magnitude, so no override is deployed:

| Option | ClamAV default | Compared against | Margin | Tested? |
|---|---:|---|---|---|
| `StreamMaxLength` | 100 MB | 5 MiB of posted input | 19× on input size | yes — the 4.9 MiB scan |
| `MaxFileSize` | 100 MB | 5 MiB of posted input | 19× on input size | no |
| `MaxScanSize` | 400 MB | data *extracted* while scanning, not the input | 76× **input size vs extracted-data budget**, not a like-for-like margin | no |
| `MaxRecursion` | 17 | ≤ 2 layers (PDF, or one OOXML/ODF ZIP) | 8× on nesting depth | no |

One row of that table is measured: the qualification job scans a 4.9 MiB fixture — just under the
ceiling — and requires a clean verdict, which is the empirical check on `StreamMaxLength` only, because
a stream that exceeds it is refused by clamd (`INSTREAM size limit exceeded. ERROR` ⇒
`antivirus_scan_error`). The other three rows are documented defaults, not test results.

**Residual, and it is not small.** `MaxScanSize`, `MaxFileSize` and `MaxRecursion` are *silent-stop*
limits under the image's shipped default `AlertExceedsMax no`: clamd stops scanning past them and
replies `OK` for what it did scan, flagging `Heuristics.Limits.Exceeded` only when `AlertExceedsMax
yes` is set (ClamAV `rel/1.5` `clamd.conf.sample`). So a ≤5 MiB input whose nested containers or
streams inflate past 400 MB receives a `clean` verdict covering only the scanned portion, and this
adapter cannot see the difference: clamd reports `OK` either way. `service.yaml` mounts no
`clamd.conf` today, so the deployed configuration carries this residual. Closing it means mounting a
`clamd.conf` with `AlertExceedsMax yes` (and then treating `Heuristics.Limits.Exceeded` as a refusal,
not a detection) — a change with its own false-positive cost, so it is recorded rather than assumed.

**If the 5 MiB ceiling is ever raised past 100 MB, or archive inputs are ever qualified,
`StreamMaxLength`, `MaxFileSize`, `MaxScanSize` and `MaxRecursion` must be set explicitly in a mounted
`clamd.conf` before the raise ships** — otherwise a crafted container passes unscanned data through
silently, which is the exact failure the research receipt flags.

### Egress, signatures and the sidecar tag

The signature database is baked into the pinned tag, and `service.yaml` disables `freshclam`
(`CLAMAV_NO_FRESHCLAMD`) because the definition pins all of the revision's traffic to a VPC with no
Cloud NAT: a daemon that cannot reach `database.clamav.net` would fail every two hours and log noise
instead of refreshing anything. The consequence is explicit and must not be described away:

- **Signature freshness equals the age of the pinned image.** A redeploy with a newly observed digest
  is the only refresh mechanism in this configuration. The alternative — allowing egress to the
  ClamAV mirrors — is a network decision for the founder, and even then the project default is 12
  checks a day, i.e. up to ~2 h of signature lag.
- The engine and signature version of the running sidecar are reported on every clean scan
  (`signatureVersion`), so a stale scanner is visible in the receipt rather than invisible.
- If the VPC network and connector do not exist yet, the two network annotations must be removed
  before applying, and the revision then has ordinary Cloud Run egress.

### Deploying this definition

Not an agent action. Applying it is a production deploy, and it belongs to the founder:

```bash
# Build and push the CDR image first, then substitute both placeholders.
gcloud run services replace service.yaml \
  --project "<PROJECT_ID>" --region asia-northeast3
```

The definition is `IMPLEMENTED_NOT_LIVE`: it has never been applied, so nothing here is qualified on a
real Cloud Run revision. The evidence that exists is the container qualification job
`.github/workflows/malware-scan-qualification.yml`, which builds the CDR Dockerfile itself, exercises
PDFium/Pillow and LibreOffice conversion inside that image, and runs the malware adapter against a real
`clamd` of the pinned tag on every push.

## References

[1]: https://cloud.google.com/run/docs/locations "Cloud Run locations"
[2]: https://cloud.google.com/run/docs/container-contract "Cloud Run container runtime contract"
[3]: https://cloud.google.com/run/docs/authenticating/service-to-service "Cloud Run service-to-service authentication"
[4]: https://cloud.google.com/run/docs/securing/ingress "Restrict network endpoint ingress for Cloud Run"
[5]: https://cloud.google.com/run/docs/known-issues#reserved_url_paths "Cloud Run reserved URL paths"
