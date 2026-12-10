import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMail, type MailMessage } from "./send-mail";

const message: MailMessage = {
  apiKey: "test-key",
  from: "TAVONEL <sender@example.com>",
  to: "person@example.com",
  subject: "Subject",
  text: "Plain body",
  html: "<p>Plain body</p>",
  replyTo: "reply@example.com",
  idempotencyKey: "key-1",
};

afterEach(() => vi.restoreAllMocks());

describe("sendMail", () => {
  it("posts one Resend message with the bearer key, idempotency key and a timeout", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    expect(await sendMail(message)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
      "Idempotency-Key": "key-1",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      from: message.from,
      to: ["person@example.com"],
      reply_to: "reply@example.com",
      subject: "Subject",
      text: "Plain body",
      html: "<p>Plain body</p>",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("omits reply_to and html when they are not given", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    await sendMail({ ...message, replyTo: undefined, html: undefined });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["from", "to", "subject", "text"]);
  });

  it("is false on a non-2xx answer and on a network failure, and never throws", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 422 }));
    expect(await sendMail(message)).toBe(false);
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    expect(await sendMail(message)).toBe(false);
  });
});
