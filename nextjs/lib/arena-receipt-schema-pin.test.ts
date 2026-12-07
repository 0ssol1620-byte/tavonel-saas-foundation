import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
  WO-RTR-6: Core owns arena-receipt.v1.schema.json (docs/contracts/ in the Core repository). Foundation holds a
  byte-identical copy and pins its sha256 here, so the activation gate can never read a schema that differs from the
  one Core validates receipts against. Any change is a new file (arena-receipt.v2.schema.json), never an edit.
  The file is marked -text in .gitattributes: line-ending conversion would change the digest.
*/

export const ARENA_RECEIPT_V1_SCHEMA_SHA256 =
  "fe7911f591ccb35a31656c1da4e1a0d912e244794f00ee0d7de97f5f3aa1e002";

const SCHEMA_PATH = path.join(import.meta.dirname, "contracts", "arena-receipt.v1.schema.json");

describe("arena-receipt.v1 schema pin", () => {
  const bytes = readFileSync(SCHEMA_PATH);

  it("is byte-identical to the Core copy (sha256 pin)", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(ARENA_RECEIPT_V1_SCHEMA_SHA256);
  });

  it("is the v1 contract and parses as JSON Schema 2020-12", () => {
    const schema = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(String(schema.$id)).toContain("arena-receipt.v1");
  });

  it("a one-byte change would be refused", () => {
    const tampered = Buffer.concat([bytes, Buffer.from(" ")]);
    expect(createHash("sha256").update(tampered).digest("hex")).not.toBe(ARENA_RECEIPT_V1_SCHEMA_SHA256);
  });
});
