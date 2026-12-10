import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
  The MCP Registry domain-auth draft.

  The registry proves tavonel.com belongs to Tavonel by fetching one public
  line from /.well-known/mcp-registry-auth and checking it against the key
  used at `mcp-publisher login` time. The proof is public by design -- it
  is a public key, not a secret -- and the private key lives outside this
  repository, so the only thing these tests can pin is the public half:
  the line's shape, its size, and that its payload is a real 32-byte
  Ed25519 public key.

  server.json is a draft on purpose: the schema asks only for name,
  description and version, and Tavonel has no remote streamable-http MCP
  endpoint and no published npm package for the stdio .mjs, so neither a
  `remotes` URL nor a `packages` entry is invented here. The last test
  pins that absence, with the reason, so a future endpoint or package is
  added deliberately -- by updating this test -- and never by silently
  publishing a URL that 404s.
*/

const proofPath = resolve(import.meta.dirname, "../public/.well-known/mcp-registry-auth");
const serverJsonPath = resolve(import.meta.dirname, "../../server.json");

const proof = () => readFileSync(proofPath, "utf8");
const server = () =>
  JSON.parse(readFileSync(serverJsonPath, "utf8")) as Record<string, unknown>;

describe("the MCP Registry domain-auth proof", () => {
  it("is exactly one public line", () => {
    const raw = proof();
    expect(raw.trim().split(/\r?\n/)).toHaveLength(1);
    expect(raw.trim()).toMatch(/^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]+$/);
  });

  it("fits the registry's size limit", () => {
    // The registry refuses a proof body over 4096 bytes.
    expect(Buffer.byteLength(proof(), "utf8")).toBeLessThanOrEqual(4096);
  });

  it("carries a real 32-byte Ed25519 public key", () => {
    const payload = proof().trim().split("p=")[1];
    expect(payload).toBeDefined();
    expect(Buffer.from(payload, "base64")).toHaveLength(32);
  });
});

describe("the server.json draft", () => {
  it("names the server the registry expects", () => {
    const doc = server();
    expect(doc.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    );
    expect(doc.name).toBe("com.tavonel/tavonel");
    expect(doc.title).toBe("Tavonel");
    expect(doc.version).toBe("0.1.0");
  });

  it("describes the server in at most 100 characters", () => {
    const description = server().description as string;
    expect(typeof description).toBe("string");
    expect(description.trim().length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(100);
  });

  it("points at the real site and repository", () => {
    const doc = server();
    expect(doc.websiteUrl).toBe("https://tavonel.com/developers");
    expect(doc.repository).toEqual({
      type: "git",
      url: "https://github.com/0ssol1620-byte/tavonel-saas-foundation",
    });
  });

  it("invents no remote endpoint and no package", () => {
    // https://tavonel.com/mcp does not exist and the stdio .mjs is not
    // published to npm. Publishing is blocked until the user chooses
    // (a) a /mcp streamable-http endpoint or (b) a published package.
    const doc = server();
    expect(doc.remotes).toBeUndefined();
    expect(doc.packages).toBeUndefined();
  });
});
