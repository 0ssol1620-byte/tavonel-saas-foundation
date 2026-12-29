import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadStructureCandidates } from "./retrieval-store";

/*
  loadStructureCandidates takes at most 2,000 units of a run. With no `order` PostgREST returns an
  arbitrary 2,000, so a 6,766-unit World gave the structure channel a subset that could change between
  two identical questions (ADR-incremental-multi-doc-world-compile §1.5). `order=unit_id.asc` makes
  the subset repeatable -- repeatable, not relevant: units past the 2,000th are still never seeded.
  It is sent only with the large-World flag on; off, the request is byte-for-byte what it was.
*/

const RUN = `retrieval-run-${"a".repeat(32)}`;
let urls: URL[];

beforeEach(() => {
  urls = [];
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL) => {
    urls.push(new URL(String(url)));
    return { ok: true, status: 200, json: async () => [] } as unknown as Response;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function unitsQuery(flag: string | undefined) {
  vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", flag);
  urls = [];
  expect((await loadStructureCandidates("pilot-acme01", RUN, 2000)).ok).toBe(true);
  return urls.find((url) => url.pathname.endsWith("/foundation_retrieval_units"))!.searchParams;
}

describe("structure candidate order", () => {
  it("asks for unit_id order only when the flag is exactly true", async () => {
    expect((await unitsQuery("true")).get("order")).toBe("unit_id.asc");
    for (const off of [undefined, "false", "1"]) expect((await unitsQuery(off)).has("order")).toBe(false);
  });

  it("leaves the flag-off query unchanged", async () => {
    expect([...(await unitsQuery(undefined)).keys()]).toEqual(["select", "workspace_key", "compile_run_id", "limit"]);
  });
});
