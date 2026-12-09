# Email sign-in (a one-time link)

`/login` offers Google and, when this switch is on, an email link:

```
TAVONEL_EMAIL_SIGN_IN=on
```

Unset or anything other than `on` leaves the sign-in page exactly as it is (Google only). The
read is `lib/email-sign-in.ts`; the control is rendered by `app/login/login-client.tsx`.

## Why it is a switch and not a live read

The deployment's Supabase project can issue a one-time link today — `/auth/v1/settings` reports
`external.email: true`. What it cannot be asked is whether the mail *arrives*: until a custom SMTP
provider is configured, the project's built-in mailer delivers only to the project's own team
addresses, and is rate limited. Neither fact is exposed on the public settings endpoint, so the
page cannot read deliverability and does not try to.

Checked on 2026-12-09: a link requested for the founder's address arrived from
`Supabase Auth <noreply@mail.app.supabase.io>`, which is the built-in mailer, not a configured
provider. A customer address would not have received it.

## Opening it

1. **Verify a sending domain at the provider.** Resend requires a domain you own — a subdomain such
   as `mail.tavonel.com` is what Resend itself recommends rather than the root. Add the DNS records
   Resend shows (SPF and DKIM) at the registrar and wait for the domain to read *verified*.
2. **Configure SMTP in Supabase** — Authentication → Emails → SMTP Settings, *Enable custom SMTP*.
   Resend's documented values (checked 2026-12-09, [resend.com/docs/send-with-supabase-smtp](https://resend.com/docs/send-with-supabase-smtp)):

   | Field | Value |
   | --- | --- |
   | Host | `smtp.resend.com` |
   | Port | `465` (implicit TLS; `587` for STARTTLS) |
   | Username | `resend` |
   | Password | a Resend API key |
   | Sender email | an address on the verified domain, e.g. `signin@mail.tavonel.com` |
   | Sender name | `TAVONEL` |

   The sender address and name are both required fields. The provider rejects a send from a
   domain it has not verified, so verify first and set the sender second.
3. **Raise the rate limit** — Supabase starts a custom-SMTP project at 30 emails an hour
   (Authentication → Rate Limits). A reader who retries twice uses one of them.
4. **Edit the magic-link email template** (Authentication → Email Templates → Magic Link) so it
   names the product and the link's single use. The default text is Supabase's.
5. **Prove delivery to an address that is not a team member.** This is the step the switch exists
   for: a team address arrives on the built-in mailer too, and proves nothing. A link that arrives
   with a `From:` on the verified domain, and not `noreply@mail.app.supabase.io`, is the custom
   SMTP path working.
6. **Set the variable** in Vercel for Production (and Preview, if previews should show the control),
   then redeploy so the route re-reads it. `/login` is `force-dynamic`; no rebuild of the pages is
   needed, but the deployment has to pick up the new environment.
7. **Check the live page**: `/login` shows an `or` divider, an address field and
   *Email me a sign-in link*. With the variable unset the three are absent — that is the check for
   the closed state.

## Before opening it to the public

- **Same address, two doors.** A reader who signed in with Google on an address and later asks for
  a link on it must land in the same workspace, not a second one. What Supabase does here depends on
  the project's identity-linking setting; test it with a real address in both orders rather than
  assuming either answer (launch master plan §8-5 Q6).
- **Signup is open to any address** once this is on. The free evaluation's bounds and the abuse gate
  are the cost control — a new account can compile 3 files and 50 pages once. If that is not the
  intended exposure, open this switch together with whatever gate the evaluation needs.
- **Delivery is not signing in.** `login_link_sent` counts accepted addresses, not sessions;
  `signed_in` still fires only from `/auth/callback` after the session and the access bootstrap
  succeed. Watch both: a gap between them is mail that never arrived or a link that was clicked in
  a different browser.

## Rolling back

Unset `TAVONEL_EMAIL_SIGN_IN` (or set it to anything but `on`) and redeploy. The control disappears;
sessions already created with a link stay valid — revoke them in Supabase if that is the intent.
