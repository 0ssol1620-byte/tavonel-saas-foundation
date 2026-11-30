import { judgeWithRegistry, verifyWithRegistry } from "./library-eval-gate-core";

/*
  TEST-ONLY SEAM. Lets a test hand the gate a test-local registry of ephemeral public keys. It is not re-exported by any public
  module, and the core refuses a registry other than the shipped (empty) one unless a test run is detected (VITEST, or
  NODE_ENV=test). Nothing here signs anything: tests generate their own keypairs.
*/
export const verifyGoldManifestWithRegistry = verifyWithRegistry;
export const judgeAcceptanceWithRegistry = judgeWithRegistry;
