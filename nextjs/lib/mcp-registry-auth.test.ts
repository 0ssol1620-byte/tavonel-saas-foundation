import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
  The MCP Registry domain-auth entry.

  The registry proves tavonel.com belongs to Tavonel by fetching one public
  line from /.well-known/mcp-registry-auth and checking it against the key
  used at `mcp-publisher login` time. The proof is public by design -- it
  is a public key, not a secret -- and the private key lives outside this
  repository, so the only thing these tests can pin is the public half:
  the line's shape, its size, and that its payload is a real 32-byte
  Ed25519 public key.

  server.json lists the tavonel-mcp npm package (stdio transport) because
  the package exists in this repo under packages/tavonel-mcp and is
  published to npm as tavonel-mcp@0.1.0 (com.tavonel/tavonel@0.1.0 is
  live in the registry). There
  is still no remote streamable-http MCP endpoint, so no `remotes` URL is
  invented here: the test below pins that absence, with the reason, so a
  future endpoint is added deliberately -- by updating this test -- and
  never by silently publishing a URL that 404s. The packages test pins
  the exact entry and its consistency with the package manifest (version
  and mcpName), so a future package change is deliberate too.
*/

const proofPath = resolve(import.meta.dirname, "../public/.well-known/mcp-registry-auth");
const serverJsonPath = resolve(import.meta.dirname, "../../server.json");
const packageJsonPath = resolve(
  import.meta.dirname,
  "../../packages/tavonel-mcp/package.json",
);

const proof = () => readFileSync(proofPath, "utf8");
const server = () =>
  JSON.parse(readFileSync(serverJsonPath, "utf8")) as Record<string, unknown>;
const npmPackage = () =>
  JSON.parse(readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;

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

describe("the server.json registry entry", () => {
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
    // The 2025-12-11 registry schema requires repository.url and
    // repository.source (the hosting service id); the older
    // repository.type field is not part of that schema, and the registry
    // rejects the document with "missing required fields: 'source'".
    expect(doc.repository).toEqual({
      url: "https://github.com/0ssol1620-byte/tavonel-saas-foundation",
      source: "github",
      subfolder: "packages/tavonel-mcp",
    });
  });

  it("invents no remote endpoint", () => {
    // https://tavonel.com/mcp does not exist. Publishing a remote is
    // blocked until a /mcp streamable-http endpoint is built.
    expect(server().remotes).toBeUndefined();
  });

  it("lists the tavonel-mcp npm package", () => {
    // The stdio server ships as packages/tavonel-mcp. The entry must stay
    // consistent with the package manifest: the same version, and the
    // manifest's mcpName must match server.json's name, or the registry
    // rejects the listing. The package is not published to npm yet
    // (publish is blocked on npm auth), so mcp-publisher publish must
    // still wait until after npm publish.
    const doc = server();
    const packages = doc.packages as Array<Record<string, unknown>>;
    expect(packages).toEqual([
      {
        registryType: "npm",
        identifier: "tavonel-mcp",
        version: "0.1.0",
        transport: { type: "stdio" },
      },
    ]);
    const pkg = npmPackage();
    expect(packages[0].version).toBe(doc.version);
    expect(packages[0].version).toBe(pkg.version);
    expect(pkg.mcpName).toBe(doc.name);
  });
});
