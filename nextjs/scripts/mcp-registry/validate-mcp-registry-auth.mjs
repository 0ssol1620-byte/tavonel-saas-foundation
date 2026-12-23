#!/usr/bin/env node
/*
  Validate the MCP Registry domain-auth draft in this worktree.

  Checks, and fails (exit 1) on the first one that does not hold:
  - nextjs/public/.well-known/mcp-registry-auth exists, is one line,
    matches ^v=MCPv1; k=ed25519; p=<base64>$, is at most 4096 bytes, and
    the base64 payload decodes to exactly 32 bytes (a raw Ed25519 key).
  - server.json (repo root) parses and carries the 2025-12-11 schema
    fields this draft promises: $schema, name com.tavonel/tavonel,
    title Tavonel, version 0.1.5 (its npm package is also 0.1.5), a non-empty description of at most
    100 characters, websiteUrl, and the repository URL.

  It also checks the shape of `remotes` and `packages` against what the
  2025-12-11 schema defines: a remote is { type: "streamable-http", url }
  with an http(s) URL, a package names its registry, identifier, version and
  transport. Neither needs a network call: the npm package (tavonel-mcp
  0.1.5, not yet published, npm latest is 0.1.4; 0.1.0 published 2026-12-10) and the /api/mcp route it points at are facts this
  repository can only assert, so the script notes them and does not claim
  to have verified them. The registry's own copy changes only at the next
  `mcp-publisher publish`.

  Usage (from nextjs/): node scripts/mcp-registry/validate-mcp-registry-auth.mjs
*/

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const proofPath = resolve(scriptDir, "../../public/.well-known/mcp-registry-auth");
const serverJsonPath = resolve(scriptDir, "../../../server.json");

const failures = [];
const check = (ok, label) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures.push(label);
};

const rawProof = readFileSync(proofPath, "utf8");
const proofBytes = Buffer.byteLength(rawProof, "utf8");
const proof = rawProof.trim();
check(rawProof.trim().split(/\r?\n/).length === 1, "proof file is exactly one line");
check(proofBytes <= 4096, `proof file is at most 4096 bytes (is ${proofBytes})`);
check(
  /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]+$/.test(proof),
  "proof line matches v=MCPv1; k=ed25519; p=<base64>",
);
const payload = proof.split("p=")[1] ?? "";
let decodedBytes = -1;
try {
  decodedBytes = Buffer.from(payload, "base64").length;
} catch {
  decodedBytes = -1;
}
check(decodedBytes === 32, `proof payload decodes to exactly 32 bytes (is ${decodedBytes})`);

const server = JSON.parse(readFileSync(serverJsonPath, "utf8"));
check(
  server.$schema === "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "$schema is the 2025-12-11 server schema",
);
check(server.name === "com.tavonel/tavonel", 'server.json name is "com.tavonel/tavonel"');
check(server.title === "Tavonel", 'server.json title is "Tavonel"');
check(server.version === "0.1.5", 'server.json version is "0.1.5"');
check(
  typeof server.description === "string" &&
    server.description.trim().length > 0 &&
    server.description.length <= 100,
  `server.json description is non-empty and at most 100 characters (is ${String(server.description ?? "").length})`,
);
check(
  server.websiteUrl === "https://tavonel.com/developers",
  'server.json websiteUrl is "https://tavonel.com/developers"',
);
// The 2025-12-11 registry schema requires `repository.url` and
// `repository.source` (the hosting service id, e.g. "github"); the older
// `repository.type: "git"` form is not part of that schema.
check(
  server.repository?.source === "github" &&
    server.repository?.url === "https://github.com/0ssol1620-byte/tavonel-saas-foundation",
  "server.json repository is the tavonel-saas-foundation git URL (source=github)",
);

// The schema's Icon is src (an https URI) plus optional mimeType and sizes.
// Pin the exact page-seal v2_2 set this entry publishes; the files live in
// nextjs/public/brand/ and are served from tavonel.com (verified live 200).
const expectedIcons = [
  { src: "https://tavonel.com/brand/page-seal-v22-1024.png", mimeType: "image/png", sizes: ["1024x1024"] },
  { src: "https://tavonel.com/brand/page-seal-v22-128.png", mimeType: "image/png", sizes: ["128x128"] },
  { src: "https://tavonel.com/brand/page-seal-v22.svg", mimeType: "image/svg+xml", sizes: ["any"] },
];
check(
  JSON.stringify(server.icons) === JSON.stringify(expectedIcons),
  "server.json icons are the page-seal v2_2 1024/128 PNG and SVG on tavonel.com",
);

// The schema's StreamableHttpTransport requires exactly type and url (headers optional).
for (const [index, remote] of (server.remotes ?? []).entries()) {
  check(
    remote?.type === "streamable-http" && /^https?:\/\/\S+$/.test(remote?.url ?? ""),
    `remotes[${index}] is a streamable-http transport with an http(s) url`,
  );
}
for (const [index, pkg] of (server.packages ?? []).entries()) {
  check(
    typeof pkg?.registryType === "string" && typeof pkg?.identifier === "string" &&
      typeof pkg?.version === "string" && typeof pkg?.transport?.type === "string",
    `packages[${index}] names registryType, identifier, version and transport`,
  );
}
if (server.remotes !== undefined || server.packages !== undefined) {
  console.log("NOTE  server.json lists remotes/packages: this script does not call the network, so it does not check that the package or the endpoint answers");
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll MCP Registry domain-auth checks passed.");
