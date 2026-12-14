# Ops gaps follow-up, 2026-12-12

PR #322 shipped the code for six operational gaps and left the decisions open. This record
closes what can be closed without a payment, an external account or a legal filing, and writes
down the exact remaining step for each item that needs the founder. Verified against production
environment variable names only (no values read) and public DNS on 2026-12-12.

## 1. Mail-order business registration number (통신판매업 신고번호)

State: the operator record is live. All six `TAVONEL_LEGAL_*` variables are set in production,
so `/company`, `/contact` and the policy footers render the business name, representative,
business registration number, address, phone and email. The mail-order number had no field
anywhere in the code, so even an issued number could not have been displayed.

Done in this change: optional `TAVONEL_LEGAL_MAIL_ORDER_NUMBER` support in
`nextjs/lib/legal-operator.ts`, rendered as a "Mail-order registration" row on `/company` and in
the shared disclosure when configured, absent otherwise. A malformed value drops only that row.

Founder step: the filing itself. Whether Tavonel must file depends on how the Paddle
merchant-of-record structure interacts with Korean e-commerce law (전자상거래법) for sales to
Korean consumers, which is a legal judgment, not an engineering one. If filing is required or
chosen: 사업자등록 is already in place, then file 통신판매업 신고 through 정부24 or the district
office (구청) for the business address, typically online in under an hour with the business
registration certificate and, where applicable, the purchase-safety service confirmation
(구매안전서비스 이용확인증). On issuance, set `TAVONEL_LEGAL_MAIL_ORDER_NUMBER` in the Vercel
production environment to the issued number exactly as printed (for example
`제2026-서울강남-01234호`) and redeploy. No code change is needed at that point.

## 2. GA4 key event marking

State: `checkout_completed` is sent by the code, consent-gated, with no revenue fields, and
`nextjs/lib/marketing-analytics.ts` already instructs the GA4 admin step in a comment. Whether
it is marked cannot be seen from the repository or the site.

Decision: mark `checkout_completed` only. `explore_proof_completed` is an engagement signal and
stays a plain event, so the key-event count keeps meaning "a checkout completed".

Founder step (about two minutes, needs the Google account that owns the GA4 property
`G-XQ6Z2RJME7`): GA4, Admin, Data display, Events. If `checkout_completed` is listed, switch on
"Mark as key event". If it is not listed yet because no checkout has fired it, Admin, Data
display, Key events, New key event, name `checkout_completed`. Marking applies from that moment
forward. It does not backfill earlier events.

## 3. Real SENTRY_DSN

State: server-only Sentry code is merged and off. `SENTRY_DSN` is absent from the production
environment, and `/subprocessors` lists Sentry as not switched on, with the 30-day change notice
applying before it is enabled. The listing is dated 2026-12-10, so enabling on or after
2027-01-09 satisfies the notice as written. Enabling earlier means updating the notice first
and accepting that the commitment on the page was shortened.

Decision: enable it, on or after 2027-01-09, server-side only as built. Error visibility is
worth more than the residual risk of the scrubbed payload, which is error message, stack trace,
route name and deployment environment, with headers, cookies, query strings, bodies,
breadcrumbs and user identity removed before send.

Founder step: create the Sentry account and a Next.js project (the free tier covers pilot
volume; account creation is the founder's), copy the DSN into the Vercel production environment
as `SENTRY_DSN`, redeploy, then update the `/subprocessors` change note to record the enable
date. Verify with one deliberate server error in a preview deployment first and confirm the
event in Sentry carries no headers, cookies or body. Do not add a browser SDK without revisiting
the subprocessor row, the privacy notice and the script budget.

## 4. Resend sender address

State: the contact route sender is configured (`AKC_RESEND_API_KEY`, `AKC_CONTACT_FROM`,
`AKC_CONTACT_TO` all set in production) and the domain is verified for Resend. Public DNS shows
the `resend._domainkey` DKIM record, the `send.tavonel.com` SPF and feedback MX records, and a
DMARC policy of quarantine at 25 percent with reports to `security@tavonel.com`. Any
`@tavonel.com` sender can send today. The open decision was the sender for trial-expiry and
welcome mail, which are not implemented yet (they also need a dedup migration and an RPC
change).

Decision: product mail sends from `Tavonel <hello@tavonel.com>` with reply-to
`support@tavonel.com`. A named, replyable sender fits mail that asks the reader to act, and
`noreply@` would silently eat replies from exactly the trial users the mail exists to keep. The
contact-form notification keeps its current configured sender. When the trial and welcome mails
are built, read the sender from a new `AKC_PRODUCT_MAIL_FROM` variable defaulting to the decided
address, so the choice stays changeable without a deploy of new copy.

Separate recommendation, founder step in Cloudflare DNS when convenient: after a few weeks of
clean DMARC reports, raise the policy from `p=quarantine; pct=25` to `p=reject; pct=100`. Inbound
mail is Cloudflare Email Routing and outbound is Resend, so both senders are already aligned.
Do it in one step only after the aggregate reports show no legitimate sender failing.

## 5. Sentry card copy on /subprocessors

State: the card's data cell was shortened from 44 to 26 words in PR #322 to satisfy the layout
rule, dropping "deployment environment" and "no browser SDK runs" from the card.

Decision (NOT applied in this change; the public /subprocessors wording is founder-owned and was left out of the landing PR): the purpose cell already says "Server-side error reporting",
which carries the no-browser-SDK fact, so that phrase stays out. The deployment environment is
data Sentry actually receives (`environment` in `nextjs/lib/sentry-server.ts`), so it goes back
into the data cell: "Failed-request error messages, stack traces, route names and the deployment
environment." At 28 words the cell stays well under the length that broke the layout, and the
dated change note below the table is left as the historical record it is.

## 6. Database backup

Decision and runbook: `docs/runbooks/DB_BACKUP.md`. Interim daily `pg_dump` to R2 now, paid plan
as a triggered upgrade. The workflow and script are in this change and stay inert until the
operator adds the five repository secrets and the R2 lifecycle rule, both spelled out in the
runbook. As of 2026-12-15 the five secrets exist by name, so the daily run is live from merge. Neither the daily dump nor Pro's daily backup meets the restore drill's 15-minute RPO
threshold. That gap closes only with point-in-time recovery or a much more frequent dump, and
it should be decided with the first paying customer or enterprise security review, whichever
comes first.
