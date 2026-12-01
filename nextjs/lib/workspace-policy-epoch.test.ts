import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_POLICY_EPOCH_TIMEOUT_MS, MAX_POLICY_EPOCH_CACHE_MS, POLICY_EPOCH_RPC, type PolicyEpochReadFailure, type PolicyEpochRpcClient, createPolicyEpochReader, parsePolicyEpoch,
} from "./workspace-policy-epoch";

/*
  W35-08d: the policy-epoch reader, against a scripted database client. Every test names what a wrong reader would do: answer a default, answer the last
  value after a failure, keep an answer for longer than the stated cache, send one workspace's key and answer another's number.
*/

type Answer = { data: unknown; error: { code?: string; message?: string } | null };
function scripted(answer: (key: string, call: number) => Answer | Promise<Answer>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const client: PolicyEpochRpcClient = { rpc: async (fn, args) => { calls.push({ fn, args }); return answer(String(args.p_workspace_key), calls.length); } };
  return { client, calls };
}
const failures: Array<[PolicyEpochReadFailure, string]> = [];
const quiet = (reason: PolicyEpochReadFailure, detail: string) => { failures.push([reason, detail]); };
const ok = (data: unknown): Answer => ({ data, error: null });
afterEach(() => { failures.length = 0; vi.useRealTimers(); });

describe("the answer: a positive safe integer from the one reader function, and nothing else is an epoch", () => {
  it("returns the epoch the database holds, asking only read_foundation_workspace_policy_epoch with the exact key", async () => {
    const { client, calls } = scripted(() => ok(7));
    expect(await createPolicyEpochReader({ client, onFailure: quiet })("pilot-alpha")).toBe(7);
    expect(calls).toEqual([{ fn: "read_foundation_workspace_policy_epoch", args: { p_workspace_key: "pilot-alpha" } }]);
    expect(POLICY_EPOCH_RPC).toBe("read_foundation_workspace_policy_epoch");
    expect(failures).toEqual([]);
  });

  it("accepts a bigint within the safe range (a driver may give one), and 1 is a real epoch", async () => {
    expect(await createPolicyEpochReader({ client: scripted(() => ok(5n)).client, onFailure: quiet })("pilot-a")).toBe(5);
    expect(await createPolicyEpochReader({ client: scripted(() => ok(1)).client, onFailure: quiet })("pilot-a")).toBe(1);
  });

  it.each([
    ["zero", 0], ["negative", -3], ["fractional", 1.5], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["beyond 2^53", 2 ** 53], ["a numeric string", "5"], ["an empty string", ""],
    ["an object", { epoch: 5 }], ["an array", [5]], ["true", true], ["bigint zero", 0n], ["a bigint beyond 2^53", 2n ** 60n], ["a negative bigint", -1n],
  ])("a malformed value (%s) is null, never coerced into an epoch", async (_name, data) => {
    const read = createPolicyEpochReader({ client: scripted(() => ok(data)).client, onFailure: quiet });
    expect(await read("pilot-alpha")).toBeNull();
    expect(failures).toEqual([["malformed", expect.any(String)]]);
  });

  it("no row (the function answers null or nothing) is null, not 1 and not 0", async () => {
    for (const data of [null, undefined]) {
      expect(await createPolicyEpochReader({ client: scripted(() => ok(data)).client, onFailure: quiet })("pilot-ghost")).toBeNull();
    }
    expect(failures.map((f) => f[0])).toEqual(["no_row", "no_row"]);
  });

  it("parsePolicyEpoch is the single definition of 'an epoch'", () => {
    expect([1, 2, 41, Number.MAX_SAFE_INTEGER, 9n].map(parsePolicyEpoch)).toEqual([1, 2, 41, Number.MAX_SAFE_INTEGER, 9]);
    for (const bad of [0, -1, 0.5, "1", null, undefined, {}, [], 2 ** 53, 0n, Number.MAX_SAFE_INTEGER + 2]) expect(parsePolicyEpoch(bad), String(bad)).toBeNull();
  });
});

describe("failure is null (revoke), never a default and never the last value", () => {
  it("a database error answer, a thrown transport failure and a timeout are each null", async () => {
    const dbError = createPolicyEpochReader({ client: scripted(() => ({ data: 7, error: { code: "57P01", message: "terminating connection" } })).client, onFailure: quiet });
    expect(await dbError("pilot-alpha")).toBeNull(); // even when the answer ALSO carries data: an error is an error
    const thrown = createPolicyEpochReader({ client: { rpc: async () => { throw new Error("ECONNRESET"); } }, onFailure: quiet });
    expect(await thrown("pilot-alpha")).toBeNull();
    vi.useFakeTimers();
    const hung = createPolicyEpochReader({ client: { rpc: () => new Promise<Answer>(() => undefined) }, timeoutMs: 50, onFailure: quiet });
    const pending = hung("pilot-alpha");
    await vi.advanceTimersByTimeAsync(49);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await pending).toBeNull();
    expect(failures.map((f) => f[0])).toEqual(["database_error", "unavailable", "unavailable"]);
  });

  it("after a good read, the next failing read is null: the last value is not served (cache off, and cache on)", async () => {
    for (const cacheMs of [0, 1000]) {
      let healthy = true;
      let t = 0;
      const { client } = scripted(() => (healthy ? ok(7) : { data: null, error: { code: "08006" } }));
      const read = createPolicyEpochReader({ client, cacheMs, now: () => t, onFailure: quiet });
      expect(await read("pilot-alpha")).toBe(7);
      healthy = false;
      t += 1000; // the cached entry (if any) has just expired
      expect(await read("pilot-alpha")).toBeNull();
      healthy = true;
      expect(await read("pilot-alpha")).toBe(7); // recovers on its own: nothing is latched
    }
  });

  it("a failure drops the cached entry: the very next read goes to the database, not to the old value", async () => {
    let step = 0;
    const { client, calls } = scripted(() => (++step === 2 ? { data: null, error: { code: "08006" } } : ok(7)));
    let t = 0;
    const read = createPolicyEpochReader({ client, cacheMs: 5000, now: () => t, onFailure: quiet });
    expect(await read("pilot-a")).toBe(7);
    t = 5000; // exactly the limit: expired, so it goes to the database, which fails
    expect(await read("pilot-a")).toBeNull();
    t = 5001;
    expect(await read("pilot-a")).toBe(7);
    expect(calls).toHaveLength(3);
  });

  it("a workspace key that is not a plain key never reaches the database", async () => {
    const { client, calls } = scripted(() => ok(7));
    const read = createPolicyEpochReader({ client, onFailure: quiet });
    for (const bad of ["", " ", "pilot alpha", "pilot-alpha\n", "x".repeat(129), "pilot-\u0000", "pilot-é", undefined as never, null as never, 5 as never, {} as never]) {
      expect(await read(bad), String(bad)).toBeNull();
    }
    expect(calls).toEqual([]);
    expect(failures.every((f) => f[0] === "invalid_key")).toBe(true);
  });

  it("the default failure sink logs a reason code and the detail only, never the workspace key or the database's message", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const read = createPolicyEpochReader({ client: { rpc: async () => ({ data: null, error: { code: "42501", message: "permission denied for pilot-secretkey" } }) } });
    expect(await read("pilot-secretkey")).toBeNull();
    const line = String(spy.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({ event: "policy_epoch_read_failed", reason: "database_error", detail: "42501" });
    expect(line).not.toContain("secretkey");
    spy.mockRestore();
  });
});

describe("caching: off by default, a few seconds at most, explicit", () => {
  it("is off by default: every read goes to the database and sees a bump at once", async () => {
    let epoch = 3;
    const { client, calls } = scripted(() => ok(epoch));
    const read = createPolicyEpochReader({ client, onFailure: quiet });
    expect(await read("pilot-a")).toBe(3);
    epoch = 4;
    expect(await read("pilot-a")).toBe(4);
    expect(calls).toHaveLength(2);
  });

  it("with cacheMs the answer is kept for strictly less than cacheMs, then read again; a bump is visible after that and not before", async () => {
    let epoch = 3;
    let t = 10_000;
    const { client, calls } = scripted(() => ok(epoch));
    const read = createPolicyEpochReader({ client, cacheMs: 2000, now: () => t, onFailure: quiet });
    expect(await read("pilot-a")).toBe(3);
    epoch = 4;
    t += 1999;
    expect(await read("pilot-a")).toBe(3); // inside the stated window
    expect(calls).toHaveLength(1);
    t += 1; // age 2000 = cacheMs: expired
    expect(await read("pilot-a")).toBe(4);
    expect(calls).toHaveLength(2);
  });

  it("the age of an entry counts from when its read STARTED: a slow read does not make the answer look younger", async () => {
    let t = 0;
    const { client, calls } = scripted(() => { t += 1500; return ok(3); }); // the database takes 1.5 s
    const read = createPolicyEpochReader({ client, cacheMs: 2000, now: () => t, onFailure: quiet });
    await read("pilot-a"); // started at 0, finished at 1500
    t = 2100; // 600 ms after it arrived, but 2100 ms after the epoch was read
    await read("pilot-a");
    expect(calls).toHaveLength(2);
  });

  it("a clock that goes backwards never extends an entry", async () => {
    let t = 10_000;
    const { client, calls } = scripted(() => ok(3));
    const read = createPolicyEpochReader({ client, cacheMs: 2000, now: () => t, onFailure: quiet });
    await read("pilot-a");
    t = 5_000;
    await read("pilot-a");
    expect(calls).toHaveLength(2);
  });

  it("the limit is MAX_POLICY_EPOCH_CACHE_MS and anything beyond it, negative, fractional or NaN is refused when the reader is built (not clamped)", () => {
    const { client } = scripted(() => ok(1));
    expect(MAX_POLICY_EPOCH_CACHE_MS).toBe(5000);
    expect(() => createPolicyEpochReader({ client, cacheMs: 5000 })).not.toThrow();
    for (const bad of [5001, 60_000, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => createPolicyEpochReader({ client, cacheMs: bad }), String(bad)).toThrow(/cacheMs/);
    for (const bad of [0, -5, 1.5, Number.NaN]) expect(() => createPolicyEpochReader({ client, timeoutMs: bad }), String(bad)).toThrow(/timeoutMs/);
    expect(DEFAULT_POLICY_EPOCH_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it("an entry belongs to ITS workspace: one workspace's cached epoch is never answered for another's key", async () => {
    const epochs: Record<string, number> = { "pilot-a": 3, "pilot-b": 9 };
    const { client, calls } = scripted((key) => ok(epochs[key]));
    const read = createPolicyEpochReader({ client, cacheMs: 3000, now: () => 0, onFailure: quiet });
    expect(await read("pilot-a")).toBe(3);
    expect(await read("pilot-b")).toBe(9);
    expect(await read("pilot-a")).toBe(3);
    expect(await read("pilot-b")).toBe(9);
    expect(calls.map((c) => c.args.p_workspace_key)).toEqual(["pilot-a", "pilot-b"]);
  });

  it("the cache is bounded: thousands of workspaces never grow it past its limit (and stay correct)", async () => {
    const { client, calls } = scripted((key) => ok(Number(key.slice(2)) + 1));
    const read = createPolicyEpochReader({ client, cacheMs: 5000, now: () => 0, onFailure: quiet });
    for (let i = 0; i < 1000; i += 1) expect(await read(`w-${i}`)).toBe(i + 1);
    expect(calls).toHaveLength(1000);
    for (let i = 0; i < 1000; i += 1) expect(await read(`w-${i}`)).toBe(i + 1); // whether it hit the cache or not, the answer is the workspace's own
  });
});

describe("tenant scope and no side effects", () => {
  it("each workspace gets its own number, and the key sent is the key asked, byte for byte", async () => {
    const epochs: Record<string, number> = { "pilot-a": 3, "pilot-b": 9 };
    const { client, calls } = scripted((key) => ok(epochs[key] ?? null));
    const read = createPolicyEpochReader({ client, onFailure: quiet });
    expect(await read("pilot-a")).toBe(3);
    expect(await read("pilot-b")).toBe(9);
    expect(await read("pilot-c")).toBeNull(); // unknown workspace: no epoch, and not a neighbour's
    expect(calls.map((c) => c.args)).toEqual([{ p_workspace_key: "pilot-a" }, { p_workspace_key: "pilot-b" }, { p_workspace_key: "pilot-c" }]);
  });

  it("calls only the reader function, with one argument, whatever the answers are", async () => {
    const answers: Answer[] = [ok(2), ok(null), { data: null, error: { code: "x" } }, ok("junk")];
    let i = 0;
    const { client, calls } = scripted(() => answers[i++ % answers.length]!);
    const read = createPolicyEpochReader({ client, onFailure: quiet });
    for (let n = 0; n < 8; n += 1) await read(`pilot-${n}`);
    expect(new Set(calls.map((c) => c.fn))).toEqual(new Set([POLICY_EPOCH_RPC]));
    expect(calls.every((c) => Object.keys(c.args).join() === "p_workspace_key")).toBe(true);
  });
});
