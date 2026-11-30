/*
  WO-CN-01 — every reason a World Package is refused, each with a sentence a person can read and one thing to do next.
  Same shape as lib/connect/error-codes.ts (WO-CN-00): a constant map, a code list, a guard, no imports.

  A refusal never names a file, a path, a key or a digest in the sentence; those travel in `Failure.path` and
  `Failure.detail`, for the log and the developer, not for the customer-facing line.
*/

export const WORLD_PACKAGE_FAILURES = {
  // The container: how many entries, how big, how compressed, and whether every name is safe
  ARCHIVE_TOO_LARGE: { message: "This package file is larger than TAVONEL opens.", next: "Split the World into smaller Worlds, or leave out the largest sources and build it again." },
  ENTRY_COUNT_EXCEEDED: { message: "This package holds more files than TAVONEL opens.", next: "Build the World again with fewer or larger source files." },
  ENTRY_TOO_LARGE: { message: "One file inside this package is larger than TAVONEL opens.", next: "Split the source behind it and build the World again." },
  UNCOMPRESSED_TOTAL_EXCEEDED: { message: "This package would expand to more than TAVONEL opens.", next: "Do not open it. Ask the person who made it for a smaller package." },
  DECOMPRESSION_RATIO_EXCEEDED: { message: "This package shrinks far more than real documents do, which is how a decompression bomb looks.", next: "Do not open it. Get the package again from the place you first found it." },
  SIZE_INVALID: { message: "A size or count given for this package is not a real number, so its limits cannot be checked.", next: "Do not open it. Open it from the original package file, or ask for a fresh copy." },
  ENTRY_INVALID: { message: "One of the package's files could not be read as a file.", next: "Do not open it. Open it from the original package file, or ask for a fresh copy." },
  OPTIONS_INVALID: { message: "The checker was set up with a date or version it cannot use, so nothing was checked.", next: "Report this to the person who runs the checker; the package itself was not judged." },
  CONTAINER_SIZES_MISSING: { message: "This package did not say how big its files are, so its size limits cannot be checked.", next: "Do not open it. Open it from the original package file, or ask for a fresh copy." },
  ENTRY_SIZE_DISAGREES: { message: "A file inside this package is a different size from the size the package says.", next: "Download the package again; if it happens again, do not use it." },
  ENCRYPTED_ENTRY: { message: "This package contains a locked file, which TAVONEL does not open.", next: "Ask the person who made it for a package without locked files." },
  ENTRY_SYMLINK: { message: "This package contains a shortcut to another place on a computer, which a World never needs.", next: "Do not open it. Ask the person who made it to build it again." },
  PATH_UNSAFE: { message: "A file in this package has a name that could reach outside the package.", next: "Do not open it. Ask the person who made it to build it again." },
  PATH_RESERVED_NAME: { message: "A file in this package has a name that some computers treat as a device or a hidden system file.", next: "Do not open it. Ask the person who made it to build it again." },
  PATH_TOO_LONG: { message: "A file in this package has a name that is too long.", next: "Ask the person who made it to build it again with shorter names." },
  PATH_DUPLICATE: { message: "Two files in this package would end up with the same name.", next: "Do not open it. Ask the person who made it to build it again." },
  PATH_ROOT_UNKNOWN: { message: "This package has a folder that is not part of the World Package layout.", next: "Check that this is a TAVONEL World Package, or build it again." },
  ZIP_MALFORMED: { message: "This package file is damaged or is not a package.", next: "Download it again. If it keeps failing, do not use it." },
  ZIP_UNSUPPORTED: { message: "This package uses a file feature TAVONEL does not open.", next: "Ask the person who made it to export it again as a standard package." },

  // The files TAVONEL expects, and whether they match what was signed
  WORLD_MANIFEST_MISSING: { message: "This package has no World description, so it is not a World Package.", next: "Check that you picked the right file, or build the World again." },
  EXPORT_MANIFEST_MISSING: { message: "This package has no list of its files, so nothing in it can be checked.", next: "Download the package again or build it again." },
  SIGNATURE_MISSING: { message: "This package is not signed, and this kind of World must be.", next: "Get the signed package from the place that sold or gave it to you." },
  FILE_NOT_PARSEABLE: { message: "One of the package's description files is damaged.", next: "Download the package again. If it keeps failing, do not use it." },
  JSON_NOT_CANONICAL: { message: "One of the package's description files was changed after it was written.", next: "Do not use this package. Get a fresh copy from the original source." },
  MANIFEST_TOO_LARGE: { message: "A description file in this package is larger than a real one is.", next: "Do not use this package. Get a fresh copy from the original source." },
  EXPORT_MANIFEST_SCHEMA_UNSUPPORTED: { message: "This package's file list is written in a version TAVONEL does not read.", next: "Update the Bridge or the reader you are using, then open the package again." },
  INVENTORY_INVALID: { message: "The package's list of files is not in the shape TAVONEL expects.", next: "Do not use this package. Get a fresh copy from the original source." },
  DIGEST_MISSING: { message: "A file in this package has no fingerprint on the signed list, so it cannot be checked.", next: "Do not use this package. Get a fresh copy from the original source." },
  DIGEST_MISMATCH: { message: "A file in this package is not the file that was signed.", next: "Do not use this package. Get a fresh copy from the original source." },
  SIZE_MISMATCH: { message: "A file in this package is a different size from the signed list.", next: "Do not use this package. Get a fresh copy from the original source." },
  INVENTORY_FILE_MISSING: { message: "A file the signed list names is not in this package.", next: "Download the package again. If it keeps failing, do not use it." },
  EXTRA_FILE: { message: "This package has a file that is not on the signed list.", next: "Do not use this package. Get a fresh copy from the original source." },
  WORLD_MANIFEST_NOT_IN_INVENTORY: { message: "The World description is not covered by the package's signed list, so it could have been edited.", next: "Do not use this package. Get a fresh copy from the original source." },

  // Signatures
  SIGNATURE_SCHEMA_UNSUPPORTED: { message: "This package's signature is written in a version TAVONEL does not accept.", next: "Get a newly signed package from the original source." },
  SIGNATURE_DOWNGRADE: { message: "This package carries an older style of signature that TAVONEL no longer accepts.", next: "Get a newly signed package from the original source." },
  SIGNATURE_SCOPE_UNSUPPORTED: { message: "This package's signature is for a different purpose than signing a World Package.", next: "Get a package signed as a World Package from the original source." },
  SIGNATURE_PAYLOAD_MISMATCH: { message: "This package's signature was made for a different file list than the one inside it.", next: "Do not use this package. Get a fresh copy from the original source." },
  SIGNATURE_INVALID: { message: "This package's signature does not check out.", next: "Do not use this package. Get a fresh copy from the original source." },
  SIGNATURE_KEY_UNKNOWN: { message: "This package was signed with a key TAVONEL does not recognise.", next: "Update your copy of the published keys, then check again. If it still fails, do not use the package." },
  SIGNATURE_KEY_REVOKED: { message: "The key that signed this package has been withdrawn.", next: "Do not use this package. Ask for a newly signed one." },
  SIGNATURE_EXPIRED: { message: "This package's signature has run past its end date.", next: "Ask for a newly signed copy of the package." },
  SIGNATURE_NOT_YET_VALID: { message: "This package's signature is dated in the future, so this computer's clock or the package is wrong.", next: "Check the date and time on this computer, then check the package again." },
  TRUST_STORE_REQUIRED: { message: "TAVONEL's published keys were not available, so a TAVONEL signature cannot be checked.", next: "Fetch the published keys and check the package again." },
  DEVICE_KEY_MISMATCH: { message: "The key written in this package does not match the key that signed it.", next: "Do not use this package. Build it again on the computer that made it." },

  // The World description
  SCHEMA_UNSUPPORTED: { message: "This package describes itself in a version of the World Package format that this reader does not know.", next: "Update the Bridge or the reader you are using, then open the package again." },
  FIELD_MISSING: { message: "The World description is missing something every World Package must say.", next: "Build the package again with the current Bridge or exporter." },
  FIELD_INVALID: { message: "The World description says something in a form TAVONEL does not accept.", next: "Build the package again with the current Bridge or exporter." },
  UNKNOWN_FIELD: { message: "The World description contains something this version of the format does not define.", next: "Open it with a newer reader, or build the package again with this version." },
  EXTENSIONS_INVALID: { message: "The World description's extra notes are not in the allowed form.", next: "Build the package again without the extra notes." },
  KIND_NOT_ACCEPTED: { message: "This kind of World cannot be used here.", next: "Use the place that accepts this kind of World, or pick a different package." },
  KIND_ORIGIN_MISMATCH: { message: "The World description says it is one kind of World but shows another kind of origin.", next: "Do not use this package. Ask the person who made it to build it again." },
  TRUST_COMPILER_MISMATCH: { message: "The World description names a way of building that does not match how much it says it can be trusted.", next: "Do not use this package. Ask the person who made it to build it again." },
  TRUST_NOT_BACKED_BY_SIGNATURE: { message: "This package says TAVONEL built or reviewed it, and no TAVONEL signature backs that up.", next: "Do not treat it as built by TAVONEL. Treat it as an unverified local World, or get the signed original." },
  TRUST_SIGNER_MISMATCH: { message: "The package's trust label and the key that signed it do not agree.", next: "Do not use this package. Get a fresh copy from the original source." },
  STATUS_LIE: { message: "A World built on a computer without TAVONEL's checks says it is verified or in use.", next: "It can only be shown as an unverified local World. Send it to TAVONEL to be compiled if you want it checked." },
  LIFECYCLE_CONFLICT: { message: "The World description's status does not match the status on the signed file list.", next: "Do not use this package. Get a fresh copy from the original source." },
  LICENCE_MISSING: { message: "A World for sale or sharing must say what you may do with it, and this one does not.", next: "Ask the seller or publisher for a package that includes its licence." },
  LICENCE_INCONSISTENT: { message: "The licence in this package contradicts itself.", next: "Ask the seller or publisher for a corrected package before using it." },
  RIGHTS_MISSING: { message: "A World for sale or sharing must list where its content's rights come from, and this one does not.", next: "Ask the seller or publisher for a package that includes its rights record." },
  RIGHTS_PRIVATE_IN_CATALOG: { message: "This World includes content its owner marked as private, so it cannot be offered to others.", next: "Remove that content, or keep the World for private use." },
  RELEASE_BINDING_MISSING: { message: "A World for sale or sharing must name its release, and this one does not.", next: "Ask the seller or publisher for a package that names its release." },
  MOUNTING_INCONSISTENT: { message: "The package's rules for opening it read-only contradict its licence or kind.", next: "Ask the seller or publisher for a corrected package before using it." },
  COLLECTION_BINDING_MISMATCH: { message: "The World description is for a different collection than the signed file list.", next: "Do not use this package. Get a fresh copy from the original source." },
  EVIDENCE_INDEX_MISMATCH: { message: "The package's evidence index does not match the evidence it contains.", next: "Do not use this package. Get a fresh copy from the original source." },
  ONTOLOGY_UNSUPPORTED: { message: "This World uses a structure TAVONEL cannot read yet.", next: "Update the Bridge or the reader you are using, then open the package again." },
  COMPATIBILITY_UNSUPPORTED: { message: "This World needs a newer or older reader than the one you are using.", next: "Update the Bridge or the reader you are using, then open the package again." },
  LIMITS_UNDERSTATED: { message: "The package holds more than its own description says it does.", next: "Do not use this package. Get a fresh copy from the original source." },
  LIMITS_EXCEEDED: { message: "The package says it is larger than TAVONEL opens.", next: "Split the World into smaller Worlds and build it again." },
  CONTENT_INVALID: { message: "The World's contents are not consistent with each other.", next: "Build the World again. If it keeps failing, send the report to support." },
} as const;

export type WorldPackageFailureCode = keyof typeof WORLD_PACKAGE_FAILURES;

export const WORLD_PACKAGE_FAILURE_CODES = Object.keys(WORLD_PACKAGE_FAILURES) as WorldPackageFailureCode[];

export function isWorldPackageFailureCode(value: unknown): value is WorldPackageFailureCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(WORLD_PACKAGE_FAILURES, value);
}

/** The customer-facing line for a refusal: the sentence and the next step, never a path or a digest. */
export function worldPackageFailureText(code: WorldPackageFailureCode) {
  return { code, message: WORLD_PACKAGE_FAILURES[code].message, next: WORLD_PACKAGE_FAILURES[code].next };
}
