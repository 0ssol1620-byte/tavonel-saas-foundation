/*
  One transactional email through the Resend HTTP API, with no SDK: this is the fetch block
  `app/api/contact/route.ts` always used, lifted out so a second sender does not copy it.

  The caller reads its own environment (AKC_RESEND_API_KEY and its own from/to), refuses when a
  value is missing, and decides what a failure means to its user. This only sends, and answers
  whether Resend accepted the message. A network failure and a timeout are `false`, as is any
  non-2xx answer.
*/
export type MailMessage = {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** Resend de-duplicates a retried send that carries the same key. */
  idempotencyKey: string;
};

export async function sendMail(message: MailMessage): Promise<boolean> {
  const delivery = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${message.apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": message.idempotencyKey,
    },
    body: JSON.stringify({
      from: message.from,
      to: [message.to],
      reply_to: message.replyTo,
      subject: message.subject,
      text: message.text,
      html: message.html,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return delivery?.ok === true;
}
