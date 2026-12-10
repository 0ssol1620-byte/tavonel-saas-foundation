#!/usr/bin/env node
/*
  Validate the MCP Registry domain-auth draft in this worktree.

  Checks, and fails (exit 1) on the first one that does not hold:
  - nextjs/public/.well-known/mcp-registry-auth exists, is one line,
    matches ^v=MCPv1; k=ed25519; p=<base64>$, is at most 4096 bytes, and
    the base64 payload decodes to exactly 32 bytes (a raw Ed25519 key).
  - server.json (repo root) parses and carries the 2025-12-11 schema
    fields this draft promises: $schema, name com.tavonel/tavonel,
    title Tavonel, version 0.1.0, a non-empty description of at most
    100 characters, websiteUrl, and the repository URL.

  It also reports, as a warning rather than a failure, that server.json
  lists `remotes` or `packages`: Tavonel has no remote streamable-http
  MCP endpoint, and the listed npm package is not published yet, so
  publishing is blocked until npm publish lands. That warning is the
  honest state of this entry, not a defect in it.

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
check(server.version === "0.1.0", 'server.json version is "0.1.0"');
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

if (server.remotes !== undefined || server.packages !== undefined) {
  console.log("WARN  server.json lists remotes/packages — verify the endpoint/package really exists");
} else {
  console.log(
    "WARN  server.json has no remotes/packages (draft only): no remote MCP endpoint " +
      "and no npm package exist yet, so publishing is blocked until one is built",
  );
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll MCP Registry domain-auth checks passed.");
