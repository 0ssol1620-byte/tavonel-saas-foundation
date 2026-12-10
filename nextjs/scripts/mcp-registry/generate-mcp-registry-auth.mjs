#!/usr/bin/env node
/*
  Generate (or rotate) the MCP Registry domain-auth keypair for tavonel.com.

  Official flow: https://modelcontextprotocol.io/registry/authentication
  The registry proves domain ownership by fetching a public proof from
  https://tavonel.com/.well-known/mcp-registry-auth and checking it against
  the key used at `mcp-publisher login` time.

  What this script writes:
  - The PUBLIC proof, one line, to nextjs/public/.well-known/mcp-registry-auth
    (default; override with --proof). That file is committed: it is public
    by design, exactly like security.txt next to it.
  - The PRIVATE key PEM to a local-only path OUTSIDE the repository
    (required: --private-key, or MCP_REGISTRY_PRIVATE_KEY). It is NEVER
    written inside the repo, NEVER printed, and NEVER committed. The
    .gitignore also refuses *.pem / *.key, so an accidental copy still
    cannot be committed.

  Rotation is the same command with --force: a new keypair replaces both
  files, and the old private key stops working for `mcp-publisher login`.

  Usage (from nextjs/):
    node scripts/mcp-registry/generate-mcp-registry-auth.mjs \
      --private-key C:\Users\yspow\.tavonel\mcp-registry\tavonel-mcp-registry-auth.pem
*/

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultProofPath = resolve(scriptDir, "../../public/.well-known/mcp-registry-auth");

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : undefined;
};
const proofPath = resolve(flag("--proof") ?? defaultProofPath);
const privateKeyPath = resolve(
  flag("--private-key") ?? process.env.MCP_REGISTRY_PRIVATE_KEY ?? "",
);
const force = args.includes("--force");

if (!privateKeyPath || privateKeyPath === resolve("")) {
  console.error(
    "Refusing to generate: pass --private-key <path outside the repo> " +
      "or set MCP_REGISTRY_PRIVATE_KEY. The private key is never written " +
      "inside the repository.",
  );
  process.exit(1);
}
if (!force && existsSync(privateKeyPath)) {
  console.error(
    `Refusing to overwrite the existing private key at ${privateKeyPath}. ` +
      "Re-running without --force would silently invalidate the key that " +
      "`mcp-publisher login` already uses. Pass --force to rotate deliberately.",
  );
  process.exit(1);
}
if (!force && existsSync(proofPath)) {
  console.error(
    `Refusing to overwrite the existing proof at ${proofPath}. ` +
      "Pass --force to rotate deliberately.",
  );
  process.exit(1);
}

// Ed25519, Node crypto only: no openssl, no shelling out.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
// The JWK `x` member is the raw 32-byte public key, base64url-encoded.
const rawPublic = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
if (rawPublic.length !== 32) {
  throw new Error(`Ed25519 public key is ${rawPublic.length} bytes, expected 32.`);
}
const proof = `v=MCPv1; k=ed25519; p=${rawPublic.toString("base64")}`;
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });

mkdirSync(dirname(proofPath), { recursive: true });
mkdirSync(dirname(privateKeyPath), { recursive: true });
writeFileSync(proofPath, `${proof}\n`, "utf8");
writeFileSync(privateKeyPath, privatePem, { mode: 0o600 });
writeFileSync(
  resolve(dirname(privateKeyPath), "README.txt"),
  [
    "Tavonel MCP Registry domain-auth private key — SECRET, DO NOT SHARE.",
    "",
    `Private key file: ${privateKeyPath}`,
    "This key proves ownership of tavonel.com to the MCP Registry.",
    "It is needed later for: mcp-publisher login http --domain tavonel.com",
    "Login/publish needs separate user approval; this key alone publishes nothing.",
    "If this file is lost, rotate with --force and update the public proof.",
    "If it is ever exposed, rotate immediately with --force.",
    "",
  ].join("\n"),
  "utf8",
);

// Sanity: the proof on disk is exactly the line just built.
if (readFileSync(proofPath, "utf8").trim() !== proof) {
  throw new Error("Proof file on disk does not match the generated proof.");
}

console.log(`Public proof written to: ${proofPath}`);
console.log(`Private key written to: ${privateKeyPath}`);
console.log(`Public proof: ${proof}`);
