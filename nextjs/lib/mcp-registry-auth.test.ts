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
  published to npm (latest is 0.1.4; the manifests here are 0.1.5, not yet published)
  (the registry holds com.tavonel/tavonel 0.1.0 without remotes, 0.1.1,
  the entry that adds them, and 0.1.2, the entry that adds the
  page-seal v2_2 `icons`; this file is 0.1.5).
  It also lists one `remotes` entry, the public
  read-only endpoint at /api/mcp, in the only shape the 2025-12-11 schema
  defines (type and url). The remotes test pins that entry and that the
  route behind it exists, so a URL that 404s is never published by
  accident; the workflow connector at /api/agent-mcp is an owner/admin
  connection behind flags and a cohort, and is deliberately not listed.
  The packages test pins the exact entry and its consistency with the
  package manifest (version and mcpName), so a future package change is
  deliberate too. The registry's own copy changes only at the next
  `mcp-publisher publish`; editing server.json publishes nothing.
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
    // 0.1.2 is already in the registry, which refuses a repeated version.
    expect(doc.version).toBe("0.1.5");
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

  it("lists the page-seal v2_2 icons this repository serves", () => {
    // The schema's Icon is src (https) plus optional mimeType/sizes. Pin the
    // exact set, and that each URL's path is a file under public/brand/, so
    // the listing cannot point at a 404.
    const icons = server().icons as Array<Record<string, unknown>>;
    expect(icons).toEqual([
      { src: "https://tavonel.com/brand/page-seal-v22-1024.png", mimeType: "image/png", sizes: ["1024x1024"] },
      { src: "https://tavonel.com/brand/page-seal-v22-128.png", mimeType: "image/png", sizes: ["128x128"] },
      { src: "https://tavonel.com/brand/page-seal-v22.svg", mimeType: "image/svg+xml", sizes: ["any"] },
    ]);
    for (const icon of icons) {
      const path = new URL(icon.src as string).pathname;
      expect(readFileSync(resolve(import.meta.dirname, `../public${path}`)).length).toBeGreaterThan(0);
    }
  });

  it("lists the public read-only endpoint as its one streamable-http remote, and not the workflow connector", () => {
    // The schema's StreamableHttpTransport is type + url (headers optional); it has no OAuth field, so none is invented.
    expect(server().remotes).toEqual([{ type: "streamable-http", url: "https://tavonel.com/api/mcp" }]);
    // The URL's path is a route this repository serves, so the listing cannot point at a 404.
    const route = resolve(import.meta.dirname, "../app/api/mcp/route.ts");
    expect(readFileSync(route, "utf8")).toContain("export async function POST");
    expect(JSON.stringify(server())).not.toContain("agent-mcp");
  });

  it("lists the tavonel-mcp npm package", () => {
    // The stdio server ships as packages/tavonel-mcp. The entry must stay
    // consistent with the package manifest: the same version, and the
    // manifest's mcpName must match server.json's name, or the registry
    // rejects the listing. npm's latest is 0.1.4, so publish 0.1.5 there first; this file is only
    // the source of the next registry publish.
    const doc = server();
    const packages = doc.packages as Array<Record<string, unknown>>;
    expect(packages).toEqual([
      {
        registryType: "npm",
        identifier: "tavonel-mcp",
        version: "0.1.5",
        transport: { type: "stdio" },
      },
    ]);
    const pkg = npmPackage();
    // packages[].version is the npm version and follows the package manifest; not the entry version, though both are 0.1.5 here.
    expect(packages[0].version).toBe(pkg.version);
    expect(pkg.mcpName).toBe(doc.name);
  });
});
