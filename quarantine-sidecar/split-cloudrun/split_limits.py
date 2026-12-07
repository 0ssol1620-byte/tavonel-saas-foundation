"""Numbers and refusal codes of the splitter, in one file a test can read as text.

WO-LI-2 phase A. Nothing here is measured by this work order except where a comment says so; each
number is either a restatement of a number another tree already pins (and
`nextjs/lib/large-intake/parts-cross-tree.test.ts` fails when they disagree) or a hard bound chosen
so that a hostile input ends in a named refusal instead of a hang.

No ceiling is raised here. The part limits are the stage-in-force ceilings of
`shared/intakeCeiling.ts` (stage 0: 5 MiB / 80 pages; stage 1: 25 MiB / 200 pages; stage 1b: 25 MiB / 80 pages), because a part
is an ordinary document that enters the unchanged per-part pipeline (DESIGN F-1).
"""
from __future__ import annotations

from typing import Final

MIB: Final = 1024 * 1024

# The source policy of nextjs/lib/operations-p0.ts LARGE_DOCUMENT_POLICY (splitSourceMaxBytes,
# splitSourceMaxPages, splitPartLimit). A source above either is refused before any pdfium call.
MAX_SOURCE_BYTES: Final = 2 * 1024 * MIB
MAX_SOURCE_PAGES: Final = 10_000
MAX_PARTS: Final = 256

# Part limits per intake-ceiling stage (shared/intakeCeiling.ts INTAKE_CEILING_STAGES 0, 1 and "1b").
# parts-cross-tree.test.ts reads this table as text and fails when it disagrees with that file.
STAGE_PART_LIMITS: Final = {
    "0": (5 * MIB, 80),
    "1": (25 * MIB, 200),
    "1b": (25 * MIB, 80),
}

# Hard bounds on one hostile-parsing call. Wall-clock is enforced by the parent killing the child
# (runner.py); the address-space cap is applied by the child where the platform has RLIMIT_AS.
# Starting values, UNCALIBRATED: G-S1 (lead-run, zero-traffic revision) is what derives them.
INSPECT_TIMEOUT_SECONDS: Final = 20.0
SPLIT_TIMEOUT_SECONDS: Final = 60.0
CHILD_ADDRESS_SPACE_BYTES: Final = 3 * 1024 * MIB
CHILD_STDOUT_MAX_BYTES: Final = 64 * 1024

# The request boundary: a JSON body naming two URLs and a few integers is small by construction.
REQUEST_BODY_MAX_BYTES: Final = 8 * 1024
REQUEST_RECEIVE_TIMEOUT_SECONDS: Final = 5.0
SIGNATURE_TTL_SECONDS: Final = 300

# Every refusal the service can answer with. A response carries exactly one of these in `code`;
# nothing else is ever returned for a refused input (no silent fallback, no free-text reason).
REFUSAL_CODES: Final = (
    "SOURCE_EMPTY",
    "SOURCE_NOT_A_PDF",
    "SOURCE_TOO_LARGE",
    "SOURCE_SHA256_MISMATCH",
    "SOURCE_ENCRYPTED",
    "SOURCE_MALFORMED",
    "SOURCE_PAGE_COUNT_EXCEEDED",
    "SOURCE_PAGE_COUNT_UNVERIFIED",
    "RANGE_INVALID",
    "PART_OVERSIZE",
    "PART_PAGE_TOO_HEAVY",
    "SPLIT_TIMEOUT",
    "SPLIT_CHILD_FAILED",
    "SPLIT_PART_LIMIT_EXCEEDED",
    "SPLIT_PAGE_COUNT_DISAGREE",
    "SPLIT_PARTS_NOT_CONTIGUOUS",
    "SPLIT_STAGE_UNKNOWN",
    "REQUEST_URL_NOT_ALLOWED",
    "TRANSFER_FAILED",
    "SPLIT_UNAVAILABLE",
)

# Codes that describe the pod or the transfer, not the document (separate operational from semantic
# failure): the caller may retry these. A timeout or a dead child is NOT here: a hostile document
# causes both, and retrying it forever is the denial of service this service exists to contain.
OPERATIONAL_CODES: Final = frozenset({"TRANSFER_FAILED", "SPLIT_UNAVAILABLE"})
