# Self-service terms: refund amendment (DRAFT, not in force)

- Drafted: 2027-01-02, by an agent. Not reviewed by a lawyer. Not approved by the founder.
- Amends: `nextjs/public/policy/TAVONEL_SELF_SERVICE_TERMS_2026-09-30.md`.
- Nothing here is served or accepted. The published file, its manifest hash and every acceptance receipt are unchanged.

## 문제

게시된 약관(2026-09-30)에는 환불 기간 14일과 사용량 10% 조건이 없습니다. 같은 조건은 `/refunds` 실서비스 템플릿, `/pricing`, 문서와 체크아웃 안내에 이미 표시됩니다. 워크스페이스 소유자가 동의하는 문서에만 빠져 있습니다.

이 개정안은 `/refunds` 에 게시된 규칙을 약관 문장으로 옮깁니다. 수치는 `REFUND_WINDOW_DAYS`, `REFUND_MAX_CONSUMED_FRACTION` (`nextjs/lib/billing-catalog.ts`) 와 같습니다.

## Text to remove

In "Evaluation and paid plans", these three sentences:

<!-- current:start -->
Refund requests can be submitted to support or Paddle. Nothing here limits statutory withdrawal, cancellation or refund rights. An approved refund is confirmed separately; submitting a request does not itself confirm a refund.
<!-- current:end -->

Replace them with: `Refunds follow the "Refunds" section below.`

## Section to add

Insert after "Evaluation and paid plans". Headings and paragraphs only, because `/terms` renders nothing else.

<!-- proposed:start -->
## Refunds

You may request a full refund within 14 calendar days of your latest subscription payment, whether that is the first payment or a renewal, provided fewer than 10% of your plan's included pages have been consumed when you ask. The page count for each plan is published at https://tavonel.com/refunds.

A request made after those 14 days, or when 10% or more of the included pages have been consumed, is not refunded under this rule. Unused pages are not refunded when you cancel. Cancellation stops future renewals and does not by itself refund a completed payment, and neither does a paused renewal.

This rule does not limit your mandatory rights. A service that is defective, was not as described, or was unavailable is refunded regardless of how many pages you processed, and such a claim is assessed on its own facts rather than against the 14 days or the 10%. Where the law that protects you gives a stronger withdrawal, cancellation or refund right, that right applies. If a charge does not match the plan and price you agreed to, contact support@tavonel.com and we will investigate it with the payment provider.

To request a refund, use the refund request on the billing card in your workspace, write to support@tavonel.com, or contact Paddle buyer support. Include the transaction email and order reference. We review the request and tell you the result. Submitting a request does not itself confirm a refund. Paddle, as merchant of record, returns an approved refund to the original payment method. Approved card refunds typically appear within 3-5 working days, and payment-provider timing can vary.
<!-- proposed:end -->

## 법무 검토가 필요한 항목

아래는 이 초안이 결정하지 않은 것입니다. 1–5 는 `REFUND_THRESHOLD_DRAFT.md` §5 에서 열린 상태입니다.

1. 디지털 콘텐츠·용역의 청약철회 제한(한국, EU)에 필요한 결제 단계의 명시적 동의와 고지.
2. 계량 페이지의 일부 사용이 "디지털 콘텐츠 제공 완료"인지 "용역의 일부 이행"인지.
3. 승격된 World(서명된 export)가 제공 완료물인지.
4. 갱신마다 10% 사용량을 새로 계산한다고 명시해야 하는지. 초안과 `/refunds` 모두 계산 기간을 말하지 않습니다.
5. 출시 대상 관할.
6. 전자상거래법상 청약철회 기간·예외와 약관규제법에 비추어, 10% 초과 시 환불 불가 문장이 유효한지.
7. 환불 요청 기한·거절 사유가 Paddle 의 구매자 환불 조건과 충돌하지 않는지. Paddle 조건은 이번에 확인하지 않았습니다.
8. 기존 "Availability" 절의 "applicable refund" 와 새 절의 관계.
9. 플랜 변경, 부분 환불, 세금 처리. 게시된 규칙에 없어 쓰지 않았습니다.

## 운영상 확인할 것

- 결제 이후 사용 페이지를 제품이 계산하지 않습니다(`nextjs/lib/refund-eligibility.ts`). 운영자가 요청마다 직접 확인해야 10% 조건을 적용할 수 있습니다.
- `/refunds` 의 "Subject to the terms as updated." 는 약관 본문에서는 순환 문장이라 뺐습니다.
- `/terms` 의 결제 플랜 문단에 있는 "mandatory refund rights" 문장은 그대로 둡니다.

## 채택 절차 (이 PR 에서는 하지 않음)

1. 법무 검토와 창업자 승인. `TERMS_RATIFICATION_2026-10-17.md` 는 새 법률 문장에 창업자 또는 counsel 원문을 요구합니다.
2. 새 버전 날짜를 정하고 약관과 처리 부속서를 함께 새 파일로 발행합니다. 약관은 "같은 버전의 부속서"를 포함하기 때문입니다.
3. manifest, `processing-terms-acceptance.ts` 의 버전·경로 상수, `/terms` import, `.gitattributes`, 경로를 참조하는 링크와 테스트를 갱신합니다.
4. 약관이 요구하는 30일 사전 고지 기간을 둡니다.
5. 새 버전이 적용되면 기존 동의 receipt 는 새 버전의 동의가 아닙니다. 소유자 재동의 흐름과, 재동의 전 처리 접근이 어떻게 되는지 배포 전에 확인합니다.
