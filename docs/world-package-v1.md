# World Package v1

Status: specification and reference validator, work order WO-CN-01 (2026-11-30). Not yet wired into any route, the Bridge or
the catalog; those are later work orders (section 11). Normative words (MUST, MUST NOT, MAY) are used as in RFC 2119.

Reference implementation: `nextjs/lib/world-package/` (`validate.ts`, `manifest.ts`, `paths.ts`, `zip.ts`, `types.ts`,
`failure-codes.ts`). Machine-readable manifest shape: `nextjs/lib/world-package/manifest.v1.schema.json`. Golden examples:
`nextjs/lib/world-package/fixtures/world-package.{full,catalog,local}.example.json`.

## 1. Why one format

A customer can buy a World, build one on their own computer, and hand one to TAVONEL. All three move the same object, so
there is one package format, and a reader decides what it may do with a package from what the package proves, not from what
it says. A package is untrusted input: every field below is checked, and the claims that matter (who built it, whether it is
verified) are checked against the signature rather than believed.

## 2. What already ships, and what v1 adds

The signed World package that `GET /api/export`, `download_package` and the downloads page describe today is the base:

- a folder or zip with the roots `source canonical obsidian ontology graph rag provenance validation delivery manifest
  signatures` plus `README.md` and `AGENTS.md`;
- `manifest/export-manifest.json`, schema `tavonel.signed_export_manifest.v1`, listing every other file with `path`,
  `sizeBytes` and `sha256`;
- `signatures/export-manifest.ed25519.json`, an Ed25519 receipt (`tavonel.export_signature.v2`) over the exact bytes of the
  export manifest;
- the published verifiers `tavonel-verify-export.mjs` (envelope: digests, signature, key) and `tavonel-verify-package.mjs`
  (content: ids, evidence, graph agreement).

v1 is a **superset**. A v1 package is an existing package plus one more file in the signed inventory:

| | |
|---|---|
| New file | `manifest/world-package.json` (schema `tavonel.world-package.v1`), listed in the signed inventory like every other file |
| Unchanged | every existing root and required file, the export manifest and receipt formats, the digest rules, the two published verifiers (byte-identical, still pinned in `channel.json`) |
| Added meaning | `kind`, `origin`, `trust`, `licence`, `rights`, evidence index, ontology, compatibility, limits, mounting |

What the existing verifiers do with a v1 package, proven by `lib/world-package/validate.test.ts` on a real compiled and signed
export that is upgraded to v1:

- `tavonel-verify-export.mjs`: accepts a TAVONEL-signed v1 package (the new file is a signed, listed file). It refuses a
  `local` package by design: a device signature is not a TAVONEL key, and an unsigned package is not signed.
- `tavonel-verify-package.mjs`: accepts any v1 package that has the existing layout (`manifest/` is an allowed root).

A package that is **not** a v1 package (no `manifest/world-package.json`) is a legacy export. The v1 validator refuses it
with `WORLD_MANIFEST_MISSING`; the published verifiers keep accepting it. v1 does not change what a legacy export means.

## 3. Package kinds

`kind` is the one word that says what a package is for. Every other field is checked against it.

| `kind` | What it is | Origin (`provenance.origin`) | Builder (`compiler.mode`) | Trust (`trust.level`) | Signature |
|---|---|---|---|---|---|
| `full` | A customer's own World compiled by TAVONEL, or a reviewed contribution | `tavonel-compiled` or `contributed` | `core-v2` (or `local-v0` when `contributed`) | `TAVONEL_COMPILED` (needs `core-v2`) or `CONTRIBUTED_REVIEWED` (needs `contributed`) | TAVONEL key, required |
| `catalog` | A World offered to others: licence, rights and release binding present | as `full` | as `full` | as `full` | TAVONEL key, required |
| `local` | A World built on the person's own computer by the local compiler | `local-compiled` | `local-v0` | `LOCAL_UNVERIFIED`, always | device key or none |

Rules that follow, enforced by `checkManifestRules`:

1. `local` is exactly: origin `local-compiled`, mode `local-v0`, trust `LOCAL_UNVERIFIED`. Any other kind MUST NOT have origin
   `local-compiled` or trust `LOCAL_UNVERIFIED` (`KIND_ORIGIN_MISMATCH`).
2. `TAVONEL_COMPILED` requires `compiler.mode = core-v2` and `origin = tavonel-compiled`; `CONTRIBUTED_REVIEWED` requires
   `origin = contributed` (`TRUST_COMPILER_MISMATCH`). `local-v0` never reports the cloud OCR (`ocr = cloud-gpu`).
3. A `contributed` World keeps its origin. It never becomes `tavonel-compiled`, however it is signed.

## 4. The signer decides what a package may claim

A reader derives trust from the **verified signature**, not from `trust.level`:

| Signer class | How it is established | May carry |
|---|---|---|
| `tavonel` | Receipt scope `tavonel.signed_export_manifest.v1`, verified against the published trust store (`GET /api/export/trust`, `tavonel.export_trust.v2`): known key id and version, not revoked, signature issued and expiring inside the key's lifetime, now inside the signature's lifetime | `TAVONEL_COMPILED`, `CONTRIBUTED_REVIEWED` |
| `local-device` | Receipt scope `local-device.v1`, verified with the public key written in the receipt. This proves the bytes are the bytes that key signed and nothing about who holds the key. The person may pin the key's fingerprint; a pinned key is reported as `devicePinned`, never as TAVONEL | `LOCAL_UNVERIFIED` only |
| `none` | No receipt | `LOCAL_UNVERIFIED` only; permitted only for `kind = local` |

- A trust level above `LOCAL_UNVERIFIED` with no verified TAVONEL signature is refused (`TRUST_NOT_BACKED_BY_SIGNATURE`). A
  `local-device` signature is never counted as TAVONEL-signed.
- `LOCAL_UNVERIFIED` under a TAVONEL signature is refused (`TRUST_SIGNER_MISMATCH`). v1 reserves that combination for a later
  import path in which TAVONEL re-compiles the World; it is not a state a v1 package can be in.
- The validator result carries `summary.displayTrust`. It is the manifest's `trust.level` only when the package validates and
  a TAVONEL key signed it; in every other case it is `LOCAL_UNVERIFIED`. A UI MUST show `displayTrust`, never the claim.
- Receipt scope `tavonel.signed_world_release.v1` (the catalog release signature that exists in `lib/world-release.ts`) is
  reserved: v1 refuses it in this slot (`SIGNATURE_SCOPE_UNSUPPORTED`). A catalog listing binds to a release by
  `releaseId` and `snapshotHash`, which the server compares with its own registry.

### 4.1 Status rules for `LOCAL_UNVERIFIED`

A World built without TAVONEL's checks never claims their results. For `LOCAL_UNVERIFIED`: `trust.verified` MUST be `false`,
`lifecycle.state` MUST NOT be `active`, and every gate in `trust.gates` MUST be `not_run` (or the list empty). Otherwise
`STATUS_LIE`. No gate in any package may set `calibrated: true` (no threshold in this repository is calibrated).

### 4.2 Lifecycle against the envelope

`lifecycle.state` is a claim; `manifest/export-manifest.json` (signed) has the last word. `candidate` requires the envelope's
`lifecycle` to be `candidate` or `review_required`; `active` requires it to be `active`; `withdrawn` is allowed with any.
Otherwise `LIFECYCLE_CONFLICT`. Consequence: an exporter that releases a catalog World writes `lifecycle: "active"` into the
export manifest it signs. The existing exporter only writes candidates, so it cannot produce an `active` v1 package by accident.

## 5. The envelope and the new file

### 5.1 Layout

```
<root>/
  manifest/world-package.json            NEW  schema tavonel.world-package.v1, in the signed inventory
  manifest/export-manifest.json               tavonel.signed_export_manifest.v1 (unchanged)
  signatures/export-manifest.ed25519.json     tavonel.export_signature.v2 (unchanged format)
  source/ canonical/ ontology/ graph/ rag/ provenance/ validation/ obsidian/ delivery/  existing roots
  README.md  AGENTS.md
```

A package MUST contain `manifest/world-package.json` and `manifest/export-manifest.json`. It MUST contain the receipt unless
`kind = local`. A package MUST NOT contain a file that is neither in the signed inventory nor one of the two envelope files
(`EXTRA_FILE`). `manifest/world-package.json` MUST be in the inventory (`WORLD_MANIFEST_NOT_IN_INVENTORY`): it is signed like
everything else, so editing it is a digest failure.

JSON files `world-package.json`, `export-manifest.json` and the receipt MUST be canonical: `JSON.stringify(value, null, 2)`
followed by one newline, UTF-8, at most 1 MiB. A reader re-serializes and compares (`JSON_NOT_CANONICAL`); this also removes
duplicate-key and whitespace ambiguity from signed bytes.

### 5.2 `manifest/world-package.json`

Every field is required unless marked optional. Unknown fields are refused (section 8). Patterns are in the JSON Schema.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `"tavonel.world-package.v1"` | Format id. Any other value: `SCHEMA_UNSUPPORTED` |
| `kind` | `full` \| `catalog` \| `local` | Section 3 |
| `worldId` | id | Stable id of the World across releases |
| `releaseId` | id \| null | Catalog only: the release this package is; null for `full` and `local` |
| `snapshotHash` | sha256 \| null | Catalog only: the release snapshot digest; null otherwise |
| `title` | text, 1 to 200 | Display title; no control or bidi characters |
| `language` | array of BCP 47 tags, 1 to 8 | Languages of the content |
| `createdAt` | UTC instant `YYYY-MM-DDTHH:mm:ss.sssZ` | When the package was written; not later than now plus 5 minutes |
| `asOf` | instant \| null | The date the content describes; not after `createdAt` |
| `collectionId` | `^[a-z-]+-[a-f0-9]{32}$` | MUST equal the export manifest's `collectionId` (`COLLECTION_BINDING_MISMATCH`) |
| `manifestDigest` | sha256 | MUST equal the export manifest's `manifestDigest` |
| `ontology` | `{version, model}` | `version` such as `generic-mixed-corpus@1.0.0`, must be one the reader supports (`ONTOLOGY_UNSUPPORTED`); `model` is `akc.canonical-knowledge-model.v1` |
| `compatibility` | `{minReader, maxReaderMajor}` | Reader semver floor; optional ceiling on the reader's major (null = none). Outside it: `COMPATIBILITY_UNSUPPORTED` |
| `compiler` | `{release, digest, mode, ocr}` | `mode` is `core-v2` or `local-v0`; `ocr` is `none`, `cloud-gpu` or `local-cpu:<engine>@<version>`; `digest` is the release digest or null |
| `provenance` | `{origin, workspaceRef, bridgeVersion, tools[], receipts[]}` | `origin` is `tavonel-compiled`, `local-compiled` or `contributed`; `tools` lists `{name, version}` of every tool that touched the content; `receipts` lists `{kind, id, sha256}` of receipts the producer holds. `workspaceRef` is opaque, never a customer id |
| `trust` | `{level, verified, gates[]}` | Section 4. `gates` entries are `{name, status: passed\|failed\|not_run, calibrated: false}` |
| `lifecycle` | `{state, supersedes}` | `state` is `candidate`, `active` or `withdrawn`; `supersedes` is the digest of the manifest this replaces, or null |
| `licence` | object \| null | Section 6. Required for `catalog` |
| `rights` | array | Section 6. Non-empty for `catalog` |
| `evidenceIndex` | `{path, sha256, count, coordinates}` | Section 5.3 |
| `mounting` | `{mountable, readOnly, updatePolicy, exportable}` | Section 7 |
| `limits` | `{entries, uncompressedBytes}` | Ceilings the producer promises the package stays under (section 9) |
| `extensions` | object (optional) | Section 8 |

### 5.3 Evidence index

`evidenceIndex.path` names a file in the signed inventory (today `rag/chunks.jsonl`, whose rows carry `evidenceId`, page and
`bbox1000`). `sha256` MUST equal that file's inventory digest and `count` MUST equal its number of non-empty lines when the
path ends in `.jsonl` (`EVIDENCE_INDEX_MISMATCH`). `path` MUST end in `.jsonl` (a count that cannot be re-derived is refused). `coordinates` is `bbox1000-page1`: boxes on a 0 to 1000 frame, pages
numbered from 1, the same system `tavonel-verify-package.mjs` enforces. v1 adds no new evidence file; it points at the one
that exists, so a package that has evidence has an evidence index.

## 6. Licence and rights

For `catalog`, `licence` and a non-empty `rights` are required (`LICENCE_MISSING`, `RIGHTS_MISSING`), and `releaseId` and
`snapshotHash` MUST be present (`RELEASE_BINDING_MISSING`). For `full` and `local` they MAY be present and, if so, are checked
the same way.

`licence`:

| Field | Meaning |
|---|---|
| `licenceId` | Id of the licence text, e.g. an SPDX id or a TAVONEL licence id with a version |
| `termsUrl`, `termsSha256` | `termsSha256` is required and never null: a licence block with no pinned terms is not a licence (`FIELD_INVALID`). `termsUrl` is the `https` location of the terms, or null when the terms travel in the package |
| `permittedUse` | Non-empty, unique list from `read search ask internal-copy derive training benchmark` |
| `redistribution` | `none`, `internal` or `as-stated` |
| `noTrainingUse` | When true, `permittedUse` MUST NOT include `training` or `benchmark` (`LICENCE_INCONSISTENT`) |
| `attribution` | Required credit line, or null |

`rights[]` (`sourceRef`, `rightsClass`, `snapshotSha256`, `publication: cleared | private`): one entry per source. A catalog
package with any `private` entry is refused (`RIGHTS_PRIVATE_IN_CATALOG`). Declaring rights is not clearing them: the format
records what the publisher states and what the server's `intersectRights` check later decides; a valid package is not a
legal opinion.

## 7. Mounting metadata (read-only entitlement mounts)

`mounting` tells a server how a purchased or granted World may be exposed:

- `readOnly` MUST be `true`. A mount never writes, never appears as a proposal target and never feeds a compile.
- `mountable` MAY be true only for `catalog` (`MOUNTING_INCONSISTENT`).
- `updatePolicy`: `pinned` (the buyer keeps the release they bought) or `follow` (newer releases replace it).
- `exportable`: whether a buyer may download the package again. It MUST be false when `licence.redistribution` is `none` or
  there is no licence. The server still applies the entitlement at read time; the package field is the publisher's term, not
  a permission.

## 8. Unknown fields and versioning

- Unknown fields are refused at every level (`UNKNOWN_FIELD`). The one open place is `extensions`: an object whose keys start
  `x-` and match `^x-[a-z0-9.-]{1,60}$`, at most 16 KiB serialized. A reader ignores extensions and never acts on one.
- `tavonel.world-package.v1` is closed. An addition a v1 reader must understand is a new schema id (`v2`); a reader that does
  not know it refuses (`SCHEMA_UNSUPPORTED`). Additions a v1 reader may ignore go under `extensions`.
- `compatibility.minReader` states the lowest reader that can interpret the package; the reference reader is `1.0.0`.
- Enumerations (kinds, trust levels, licence uses) are closed in v1; an unlisted value is `FIELD_INVALID`.

## 9. Limits and path safety

These are engineering ceilings, **not calibrated measurements**. The first three equal the published export verifier's, so a
package this validator accepts is one that verifier can read.

| Limit | Value |
|---|---|
| Archive | 128 MiB |
| Uncompressed total | 256 MiB |
| Entries | 2048 |
| One entry | 64 MiB |
| Entry compression ratio (entries of 1 MiB or more) | 100 : 1 |
| Whole-archive expansion ratio (when 1 MiB or more) | 50 : 1 |
| World description, export manifest, receipt | 1 MiB each |
| Path length / segment length / depth | 240 / 120 / 12 |

Path rules (`PATH_*`, `ENTRY_SYMLINK`, `ENCRYPTED_ENTRY`): a path MUST be relative, `/`-separated, NFC-normalized and begin with
an allowed root (a root directory, or `README.md` / `AGENTS.md` as a root file). A path MUST NOT: be empty or contain an empty,
`.` or `..` segment; contain a backslash, NUL, control, bidi-override or zero-width character, or any of `: * ? " < > |`;
start a segment with `.`; end a segment with `.`, a space or a no-break/ideographic space; use a device name (`CON`, `PRN`, `AUX`,
`NUL`, `CLOCK$`, `CONIN$`, `CONOUT$`, `COM0-9`, `LPT0-9`) as the stem before the first dot, judged after NFKC and with trailing
spaces dropped (so `COM¹`, fullwidth `CON` and `CON .txt` are devices); use an 8.3 short-name marker (`~1`); or collide
with another entry after case-folding and NFKC. A colon is forbidden everywhere, which refuses `name:stream` and `::$DATA`. Symlink
and encrypted entries are refused. Zip64 and multi-disk archives are refused, as the published verifier refuses them.

Container order of operations, so a hostile archive costs almost nothing to refuse: the central directory is read first and
`checkDescriptors` decides names, counts, declared sizes and ratios; only then is any entry inflated, each under its declared
size as a hard ceiling (`inflateRawSync` with `maxOutputLength`), so an entry that declares twelve bytes cannot inflate to
gigabytes (`ENTRY_SIZE_DISAGREES`). A streaming reader runs `inspectZipCentralDirectory` and `checkDescriptors` on the
directory before it reads any entry data.

## 10. Validation procedure

`validateWorldPackage(entries, options)` is pure: no file system, network or ambient clock (`options.now` is required).
Steps, in order. Steps 1 to 4 stop the run when they fail, because later steps would act on unauthenticated bytes; steps 5 to 8 collect every refusal they find:

0. Nothing that gates a limit may be absent or unusable: every size and count (`compressedSize`, `declaredSize`, the uncompressed size, `archiveBytes`) must be a finite, non-negative safe integer, else `SIZE_INVALID`; an entry without a path, bytes and a known kind is `ENTRY_INVALID`; an invalid `now` or a `readerVersion` that is not semver is `OPTIONS_INVALID`. Every limit guard is written so that a NaN fails closed. Nothing that gates a limit may be absent. With `container: "archive"` (the default for any value but `directory`) the archive size and, on every file, the compressed and declared sizes are required (`CONTAINER_SIZES_MISSING`); a trust store that is not `tavonel.export_trust.v2` with `minimumSignatureVersion` 2 is refused (`TRUST_STORE_REQUIRED`). `directory` is for entries read from a folder.
1. Names and sizes (`checkDescriptors`; declared sizes; archive size).
2. `manifest/world-package.json` and `manifest/export-manifest.json` exist.
3. Export manifest is canonical, schema `tavonel.signed_export_manifest.v1`; every listed file has a valid `sha256` and
   `sizeBytes` (`DIGEST_MISSING`, `INVENTORY_INVALID`), exists (`INVENTORY_FILE_MISSING`), and matches size and digest
   (`SIZE_MISMATCH`, `DIGEST_MISMATCH`); nothing unlisted is present; the World description is listed.
4. The World description is canonical and passes the strict shape check.
5. Signature: receipt canonical, `tavonel.export_signature.v2` (a v1 receipt is `SIGNATURE_DOWNGRADE`); its
   `signedPayloadSha256` equals the digest of the export manifest bytes (a valid old receipt over a changed manifest is
   `SIGNATURE_PAYLOAD_MISMATCH`); scope; key; lifetime; Ed25519 verification. Required unless `kind = local`.
6. Cross-field rules (sections 3, 4, 6, 7) with the signer class learned in step 5.
7. Bindings to the envelope (collection, manifest digest, evidence index) and the declared limits (`LIMITS_UNDERSTATED`: the
   package holds more entries or bytes than it declared).
8. Optional `contentValidator`: the existing layout check (`validateCompiledWorldPackage`), run only when steps 1 to 7 found
   nothing, so content is parsed only after it has earned it.

The result is `{ ok, errors[], warnings[], summary }`. Each error is `{ code, path?, detail? }` with `code` from
`failure-codes.ts`; the customer-facing sentence and next step for every code are in the same file (`WORLD_PACKAGE_FAILURES`).
The summary reports `signer`, `signatureVerified`, `tavonelSigned`, `devicePinned`, `displayTrust` and `contentChecked` (false when no `contentValidator` ran, so a caller cannot read a pass as a content check).

Downgrade defences, each with a test: an old valid receipt kept over a newer manifest; a v1 receipt over the same bytes; a
signature under another scope; a device signature on a package that claims TAVONEL; a retired key is accepted for what it
signed while valid, a revoked key never.

## 11. Local packages

A `local` package MUST contain the existing layout (the same required files the published package validator checks), so the
published package validator also accepts it. It is signed by a device key or unsigned; the published export verifier refuses
it, by design. It MUST say what it is: `compiler.mode = local-v0`, the real `ocr` value (`none` unless a named local engine
ran), the tools that ran, and `LOCAL_UNVERIFIED` with no passed gate. It makes no claim of parity with the TAVONEL compiler.

Handing a local World to TAVONEL is a separate, explicit act (WO-CN-19). What TAVONEL does with it is outside this format:
this format only guarantees that the package cannot arrive claiming more than it is.

## 12. Not in v1, and follow-ups

- Wiring: a CLI wrapper (`tavonel-verify-world-package.mjs`) and a `channel.json` entry (WO-CN-INT, after the owner lanes
  merge); the bridge's `verify_local_package` and the importer call `validateWorldPackage`.
- A second signature (`tavonel.signed_world_release.v1`) on catalog packages, binding the package to the release registry
  offline. Reserved, refused today.
- Re-signing an imported local World under `LOCAL_UNVERIFIED`. Reserved, refused today.
- No migration is needed: v1 reads no database. `catalog` packages are produced by a later exporter change; the existing
  exporter is not modified by this work order.

## 13. Conformance

`nextjs/lib/world-package/*.test.ts` hold: the golden manifests (committed, byte-equal to the producer template), JSON Schema
and validator agreement, a refusal test for every code the validator can emit (a source scan fails the suite if a code is
defined and never emitted, or emitted and never defined), the zip container (bomb by ratio, size lie, symlink, traversal,
truncation) and the superset proof on a real compiled export that the published verifiers accept. Fixture keys are fixed,
public test seeds; the fixture content is synthetic and says "example".
