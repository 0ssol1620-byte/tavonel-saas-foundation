/*
  Email sign-in: a one-time link, and the deployment setting that opens it.

  The product signs people in with Google and nothing else. A reader whose Google account is
  managed by an organisation that blocks third-party OAuth, or who has no Google account, has no
  way in at all, and that is the largest single gate on the sign-up hop (launch master plan §1-4,
  §8-5 Q6: the second method is an email link, ahead of Microsoft and well ahead of a password).

  Supabase can send the link, but only from a mailer somebody configured. The project's built-in
  mailer delivers to the project's team addresses and is rate limited, and neither fact is visible
  from the public auth settings endpoint -- so this module cannot read deliverability, and does not
  pretend to. It reads the operator's switch instead: `TAVONEL_EMAIL_SIGN_IN=on` is set only after
  a link has arrived at an address that is not a team member. Until then the sign-in page shows no
  email control, because a control that cannot deliver is worse than an absent one.

  Runbook: docs/runbooks/EMAIL_SIGN_IN.md.
*/

export const EMAIL_SIGN_IN_ENV = "TAVONEL_EMAIL_SIGN_IN";

/**
 * Whether this deployment offers the email link.
 *
 * Fail closed: the literal `on` is the only value that opens it. A typo, a blank, "true", "1" or
 * an unset variable all leave the surface exactly as it is today.
 */
export function emailSignInOffered(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[EMAIL_SIGN_IN_ENV]?.trim().toLowerCase() === "on";
}

/**
 * What the page says under the form when the auth service refuses to send the link.
 *
 * The provider's own words are not shown: they name the project's mailer and its limit, and a
 * reader can act on none of that. The three that a reader can act on keep their own sentence --
 * wait, correct the address, or take the other door.
 */
export function emailSignInFailure(message: string): string {
  if (/rate limit|too many|only request this after|security purposes/i.test(message)) {
    return "Too many sign-in emails were requested just now. Wait a minute, then try again.";
  }
  if (/invalid|validate email|email address/i.test(message)) {
    return "That address is not a valid email address. Check it and try again.";
  }
  return "The sign-in email could not be sent. Try again, or continue with Google.";
}

/** What a reader is told once the auth service has accepted the address. */
export function emailSignInSentSentence(address: string): string {
  return `A sign-in link is on its way to ${address}. The link works once and opens your workspace.`;
}
