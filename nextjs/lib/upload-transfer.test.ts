/**
 * `putWithProgress` against a fake XMLHttpRequest: no network, no browser.
 *
 *   vitest run lib/upload-transfer.test.ts
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attemptTimeoutMs,
  PRESIGNED_PUT_WINDOW_MS,
  putWithProgress,
  UPLOAD_MAX_ATTEMPTS,
  UPLOAD_RETRY_DELAY_MS,
  UPLOAD_TIMEOUT_MS,
} from "./upload-transfer";

import { PRESIGNED_PUT_WINDOW_SECONDS, PROCESSING_CEILING } from "../../shared/intakeCeiling";

type Listener = () => void;

class FakeXhr {
  static all: FakeXhr[] = [];
  static get last(): FakeXhr | undefined {
    return FakeXhr.all[FakeXhr.all.length - 1];
  }
  timeout = 0;
  timeoutAtSend: number | undefined;
  status = 0;
  withCredentials = false;
  readonly headers: Array<[string, string]> = [];
  readonly upload = { addEventListener: () => {} };
  private readonly listeners = new Map<string, Listener[]>();

  constructor() {
    FakeXhr.all.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  open() {}

  setRequestHeader(name: string, value: string) {
    this.headers.push([name, value]);
  }

  send() {
    this.timeoutAtSend = this.timeout;
  }

  abort() {
    this.fire("abort");
  }

  fire(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

const PUT_URL = "https://storage.invalid/quarantine/object";
const source = () => new Blob(["%PDF-1.4"]);

/** The request `putWithProgress` just constructed; fails the test if it built none. */
function sentRequest(): FakeXhr {
  const request = FakeXhr.last;
  expect(request).toBeInstanceOf(FakeXhr);
  return request as FakeXhr;
}

describe("putWithProgress", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");

  beforeEach(() => {
    FakeXhr.all = [];
    Object.defineProperty(globalThis, "XMLHttpRequest", { value: FakeXhr, configurable: true, writable: true });
  });

  // Vitest runs afterEach whether the test passed or threw, so the real global always comes back.
  afterEach(() => {
    vi.useRealTimers();
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });

  it("the PUT carries the 43 KiB/s timeout, set before it is sent, and nothing else new", () => {
    putWithProgress(PUT_URL, source(), "application/pdf");
    const request = sentRequest();
    // The bound scales with the ceiling: two minutes for 5 MiB, ten for 25 MiB.
    const expectedSeconds = 120 * (PROCESSING_CEILING.maxSourceBytes / (5 * 1024 * 1024));
    expect(UPLOAD_TIMEOUT_MS).toBe(expectedSeconds * 1000);
    // The documented bound: the ceiling's size in that window is about 43 KiB/s.
    expect(Math.round((PROCESSING_CEILING.maxSourceBytes / 1024) / (UPLOAD_TIMEOUT_MS / 1000))).toBe(43);
    expect(request.timeoutAtSend).toBe(UPLOAD_TIMEOUT_MS);
    expect(request.headers).toStrictEqual([["content-type", "application/pdf"]]);
    expect(request.withCredentials).toBe(false);
  });

  /*
    WO-INTAKE-RETRY: a dropped transfer used to end that file for the visit. The retry is the same
    request, so what these tests hold is the shape of the second attempt -- same URL, same header,
    a bar that starts again at zero -- and the cases that must NOT produce one.
  */
  it("retries a dropped transfer once, from zero bytes, with the same request", async () => {
    vi.useFakeTimers();
    const progress: number[] = [];
    const handle = putWithProgress(PUT_URL, source(), "application/pdf", ({ loaded }) => progress.push(loaded));

    sentRequest().fire("error");
    // A failure is not the end while another attempt fits the presigned URL's window.
    await vi.advanceTimersByTimeAsync(UPLOAD_RETRY_DELAY_MS);

    const second = sentRequest();
    expect(FakeXhr.all).toHaveLength(2);
    expect(second).not.toBe(FakeXhr.all[0]);
    expect(second.headers).toStrictEqual([["content-type", "application/pdf"]]);
    expect(second.timeoutAtSend).toBe(UPLOAD_TIMEOUT_MS);
    // The bar restarted: the first attempt acknowledged nothing, and the second has sent nothing yet.
    expect(progress).toStrictEqual([0]);

    second.status = 200;
    second.fire("load");
    const result = await handle.done;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      // Two attempts, and the result says so: the batch summary reports what happened, not a policy.
      expect(result.attempts).toBe(2);
    }
  });

  it("a stalled PUT is abandoned at its timeout and retried once; the second stall ends the transfer", async () => {
    vi.useFakeTimers();
    const handle = putWithProgress(PUT_URL, source(), "application/pdf");

    sentRequest().fire("timeout");
    await vi.advanceTimersByTimeAsync(UPLOAD_RETRY_DELAY_MS);
    expect(FakeXhr.all).toHaveLength(2);

    sentRequest().fire("timeout");
    // No third attempt: the ceiling is two.
    await vi.advanceTimersByTimeAsync(UPLOAD_RETRY_DELAY_MS * 4);
    expect(FakeXhr.all).toHaveLength(2);
    expect(await handle.done).toStrictEqual({ ok: false, status: 0, reason: "network", attempts: 2 });
  });

  it("does not retry a refusal: a status is an answer about this request", async () => {
    vi.useFakeTimers();
    const handle = putWithProgress(PUT_URL, source(), "application/pdf");
    const request = sentRequest();
    request.status = 403;
    request.fire("load");

    expect(await handle.done).toStrictEqual({ ok: false, status: 403, reason: "http", attempts: 1 });
    await vi.advanceTimersByTimeAsync(UPLOAD_RETRY_DELAY_MS * 4);
    expect(FakeXhr.all).toHaveLength(1);
  });

  it("cancels a waiting retry instead of starting it, and reports the cancel", async () => {
    vi.useFakeTimers();
    const handle = putWithProgress(PUT_URL, source(), "application/pdf");
    sentRequest().fire("error");
    handle.abort();

    expect(await handle.done).toStrictEqual({ ok: false, status: 0, reason: "aborted", attempts: 1 });
    await vi.advanceTimersByTimeAsync(UPLOAD_RETRY_DELAY_MS * 4);
    expect(FakeXhr.all).toHaveLength(1);
  });

  it("an in-flight cancel settles as aborted and is not retried", async () => {
    const handle = putWithProgress(PUT_URL, source(), "application/pdf");
    expect(sentRequest()).toBeInstanceOf(FakeXhr);
    handle.abort();

    expect(await handle.done).toStrictEqual({ ok: false, status: 0, reason: "aborted", attempts: 1 });
    expect(FakeXhr.all).toHaveLength(1);
  });

  it("a retry can never outlive the presigned URL it is sent to", () => {
    expect(attemptTimeoutMs(0, 0)).toBe(UPLOAD_TIMEOUT_MS);
    // Two attempts at the ceiling's own timeout fit inside the window at every stage.
    expect(attemptTimeoutMs(1, 0)).toBe(UPLOAD_TIMEOUT_MS);
    expect(UPLOAD_MAX_ATTEMPTS * UPLOAD_TIMEOUT_MS).toBeLessThan(PRESIGNED_PUT_WINDOW_MS);
    // A retry started late gets only what is left of the window, so it times out honestly.
    expect(attemptTimeoutMs(1, PRESIGNED_PUT_WINDOW_MS - 20_000)).toBe(20_000);
    expect(attemptTimeoutMs(1, PRESIGNED_PUT_WINDOW_MS - 5_000)).toBeNull();
    expect(attemptTimeoutMs(UPLOAD_MAX_ATTEMPTS, 0)).toBeNull();
    expect(attemptTimeoutMs(1, Number.NaN)).toBeNull();
    expect(attemptTimeoutMs(-1, 0)).toBeNull();
  });

  it("states the presigned window the capability route signs", () => {
    const route = readFileSync(new URL("../app/api/uploads/capability/route.ts", import.meta.url), "utf8");
    // Both read the one number in shared/intakeCeiling.ts, so a stage change moves both together.
    expect(route).toContain("expiresInSeconds: PRESIGNED_PUT_WINDOW_SECONDS");
    expect(PRESIGNED_PUT_WINDOW_SECONDS).toBe(300 * (PROCESSING_CEILING.maxSourceBytes / (5 * 1024 * 1024)));
  });
});
