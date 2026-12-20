import { describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => vi.fn(async (_request: Request) => new Response(JSON.stringify({ code: "METADATA_ONLY_ENDPOINT" }), { status: 415 })));
vi.mock("../app/api/collections/compile/route", () => ({ POST: target }));

import { POST } from "../app/api/v1/collections/compile/route";

describe("/api/v1/collections/compile delegation", () => {
  it("forwards POST to app/api/collections/compile unchanged", async () => {
    const request = new Request("https://tavonel.test/api/v1/collections/compile", { method: "POST", body: "{}" });
    const response = await POST(request);
    expect(target).toHaveBeenCalledTimes(1);
    expect(target.mock.calls[0]![0]).toBe(request);
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ code: "METADATA_ONLY_ENDPOINT" });
  });
});
