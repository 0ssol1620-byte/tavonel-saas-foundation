import { beforeEach, describe, expect, it, vi } from "vitest";

const flag = vi.hoisted(() => ({ forcedOn: false }));
vi.mock("./display-filename-rollout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./display-filename-rollout")>();
  return {
    ...actual,
    displayFilenameField: (name: string) => (flag.forcedOn
      ? actual.displayFilenameField(name, true) : actual.displayFilenameField(name)),
  };
});

import { DISPLAY_FILENAME_SEND_ENABLED, displayFilenameField } from "./display-filename-rollout";
import { uploadApprovedMember, type ApprovedUploadDeps } from "./intake-approval";

const documentId = "22222222-2222-4222-8222-222222222222";
const digest = `sha256:${"a".repeat(64)}`;

/** The body the approved-member path puts on the confirmation. */
async function confirmationBody(): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetch: ApprovedUploadDeps["fetch"] = async (input, init) => {
    if (String(input) !== "/api/uploads/confirm") {
      return reply({
        documentId, uploadUrl: "https://bucket.invalid/put", declaredMimeType: "application/pdf", contentLength: 123,
        computeReservation: {
          reservedCredits: 320, maximumCredits: 480,
          quote: { approvedMaxPages: 80, estimatedUsd: 3.2, maximumUsd: 4.8, pageBasis: "unknown" },
        },
      });
    }
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return reply({ code: "UPLOAD_CONFIRMED", approvedFile: { fileState: "confirmed", documentId } });
  };
  const result = await uploadApprovedMember({
    attempt: { attemptKey: `att_${"0".repeat(32)}`, scopeDigest: digest, pricingFingerprint: digest },
    member: {
      fileKey: `fk_${"0".repeat(40)}`, originalFilename: "manual.pdf", contentSha256: digest, byteLength: 123,
      mimeType: "application/pdf", approvedPageBasis: "unknown", approvedMaxPages: 80,
      approvedReservedCredits: 320, approvedMaximumCredits: 480,
    },
  }, { fetch, token: async () => "test-token", put: async () => ({ ok: true, sourceSha256: digest }) });
  expect(result.status).toBe("confirmed");
  return body;
}

describe("displayFilename send switch", () => {
  beforeEach(() => { flag.forcedOn = false; });

  it("is off by default: the confirmation carries no file name", async () => {
    expect(DISPLAY_FILENAME_SEND_ENABLED).toBe(false);
    const body = await confirmationBody();
    expect(body.documentId).toBe(documentId);
    expect(body).not.toHaveProperty("displayFilename");
  });

  it("sends the name on the confirmation only when on", async () => {
    flag.forcedOn = true;
    expect((await confirmationBody()).displayFilename).toBe("manual.pdf");
    expect(displayFilenameField("")).toEqual({});
  });
});
