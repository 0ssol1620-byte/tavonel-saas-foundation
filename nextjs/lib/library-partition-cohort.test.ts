import { afterEach, describe, expect, it, vi } from "vitest";
import { organizePartitionedAtIntake } from "./library-partition";

// The workspace cohort check itself is mocked to "admit" so that this file isolates the module's OWN requirement
// that a cohort be named (processingCohortRefusal admits everybody when the cohort is unset and the launch policy is off).
vi.mock("./processing-workspace-grant", () => ({ processingCohortRefusal: () => null }));

const WS = "pilot-w6cohort";
const inputs = [{ documentKey: "d", text: "This Agreement is made between the parties under the governing law." }];

afterEach(() => vi.restoreAllMocks());

describe("an unset cohort never widens the partitioned run", () => {
  it("shadow and on without TAVONEL_PROCESSING_WORKSPACE_COHORT do not run, whatever the cohort check says", async () => {
    for (const mode of ["shadow", "on"]) {
      const classify = vi.fn();
      expect(await organizePartitionedAtIntake(WS, inputs, { TAVONEL_LIBRARY_ORGANIZE_MODE: mode }, { classify })).toEqual({ ran: false, reason: "cohort_not_enabled" });
      expect(classify).not.toHaveBeenCalled();
    }
  });

  it("with a named cohort (and the check admitting) it runs", async () => {
    const out = await organizePartitionedAtIntake(WS, inputs, { TAVONEL_LIBRARY_ORGANIZE_MODE: "shadow", TAVONEL_PROCESSING_WORKSPACE_COHORT: WS });
    expect(out).toMatchObject({ ran: true, complete: true });
  });
});
