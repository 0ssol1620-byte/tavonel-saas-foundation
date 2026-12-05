"""TAVONEL bridge-lite, quote half (WO-CN-24). Pure: no network, no file read, no credential.

Loaded by tavonel-bridge.py only after its sha256 equals MODULE_PINS there (the bridge file is the root of trust;
CN-INT-0 pins the bridge in channel.json). It sees the bridge as the global `B`.

What this half decides, from the plan the person already reviewed:
  * which items could go to the cloud route at all (selected, cloud route, not a held-back class, a hash, within the
    ceiling), and what the quote request says about them: a NEUTRAL name that keeps only the extension, the type, size,
    a SHA-256 and a page claim (consent QUOTE_CONSENT.sends). The real name is never in a quote.
  * the local issued record of a server quote, and the checks of lib/connect/plan-quote.ts verifyPlanApproval that apply
    without a server-held record: issue window (15 min, 30 s skew), pricing fingerprint, plan digest, consent text version
    and per-route consent, and the typed credit ceiling. The server-held record (consume once, atomically) is CN-06; this
    record is local and a host with a shell can write it. It is a gate against mistakes and a stale price, not a security
    boundary; the routes recompute the quote and the pricing fingerprint themselves.
  * the covered prefix when the typed ceiling is lower than the quote (first item that does not fit ends the covered
    set, later items are held), in smaller_first or folder_order, as CN-04 and LI-1 do.

Every sentence the person is shown comes from SENTENCES, which is lib/connect/consent.ts word for word
(connect-consent-v3); tests compare each one with that file. Figures come from the server quote, never typed here.
Status IMPLEMENTED_NOT_PROVEN. Authored by Claude Sonnet 5.5 under the 2026-11-30 Connect design (CN-24).
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

SCHEMA_QUOTE = "tavonel.bridge-quote.v1"
SCHEMA_APPROVAL = "tavonel.bridge-approval.v1"
CONSENT_TEXT_VERSION = "connect-consent-v3"  # lib/connect/consent.ts CONNECT_CONSENT_TEXT_VERSION
QUOTE_TTL_SECONDS = 15 * 60  # plan-quote.ts PLAN_QUOTE_TTL_MS
CLOCK_SKEW_SECONDS = 30  # plan-quote.ts PLAN_QUOTE_CLOCK_SKEW_MS
APPROVAL_VALID_SECONDS = 60 * 60  # start value, uncalibrated: how long a typed approval may be acted on
MAX_FILES = 128  # lib/intake-approval.ts MAX_APPROVAL_FILES: one approval is never split
MAX_CEILING_CREDITS = 10_000_000  # same bound as the source agent's --approve-up-to-credits
ORDERS = ("smaller_first", "folder_order")
CLOUD_ROUTES = ("cloud_native", "cloud_ocr")
ROUTE_KEY = {"cloud_native": "cloud_native", "cloud_ocr": "cloud_ocr"}

# lib/connect/consent.ts, verbatim. Key = dotted path in that file.
SENTENCES = {
    "QUOTE_CONSENT.sends": "To price a plan, the Bridge first sends TAVONEL a description of each file: a neutral name that keeps only the file extension, its type, size, a fingerprint of its contents, and a page count or estimate.",
    "QUOTE_CONSENT.names": "Real file names are sent only after you approve the plan, and only if you chose to share names.",
    "QUOTE_CONSENT.noContent": "A quote sends no file content. File contents are sent only after you approve the plan.",
    "QUOTE_CONSENT.advisory": "A quote reserves nothing and charges nothing.",
    "ROUTE_CONSENT.cloud_native.heading": "Send these files to TAVONEL",
    "ROUTE_CONSENT.cloud_native.what": "These files are sent to TAVONEL as file contents and compiled there, and you review the result before it becomes your active World.",
    "ROUTE_CONSENT.cloud_native.when": "File contents are sent only after you approve the plan.",
    "ROUTE_CONSENT.cloud_ocr.heading": "Send these scanned files to TAVONEL",
    "ROUTE_CONSENT.cloud_ocr.what": "These scans and image-only files are sent to TAVONEL as file contents, read by text recognition that runs on GPU servers RunPod operates for TAVONEL, and then compiled.",
    "ROUTE_CONSENT.cloud_ocr.when": "File contents are sent only after you approve the plan, and the plan shows the pages and credits this uses first.",
    "ROUTE_CONSENT.cloud.stored": "File contents are stored with Cloudflare and checked on Google Cloud servers in Seoul before anything reads them.",
    "ROUTE_CONSENT.cloud.search": "TAVONEL's search models, which also run on RunPod GPU servers, read passages of your compiled documents and the questions you ask.",
    "ROUTE_CONSENT.cloud.region": "TAVONEL does not fix the region of the RunPod servers, so that processing may happen outside Korea.",
    "ROUTE_CONSENT.cloud.kept": "TAVONEL keeps your files until you delete the source or your workspace, or until a legal duty requires otherwise.",
    "ROUTE_CONSENT.cloud.protected": "Stored files are write-once and protected from removal for a set period after they are created, so a deletion is not instant.",
    "ROUTE_CONSENT.cloud.delete": "To delete a source, a workspace owner or administrator requests its deletion in the workspace; removal then follows the schedule in the processing addendum.",
    "ROUTE_CONSENT.cloud.training": "TAVONEL does not use your document contents to train shared models.",
    "ROUTE_CONSENT.cloud.providers": "The full list of providers, what each receives and where, is published at tavonel.com/subprocessors.",
    "ROUTE_CONSENT.approve.sends": "Approving sends the selected files on the routes you agreed to, and uses the pages and credits the plan shows.",
    "ROUTE_CONSENT.approve.stays": "Files on the local route stay on this computer and use no credits.",
    "ROUTE_CONSENT.approve.stop": "You can pause or cancel the rest at any time. Files already processed stay processed.",
}
# Deliberately NOT used in bridge-lite, because they are not true of it yet: approve.person ("in your signed-in workspace":
# the approval here is typed in a terminal) and approve.limits (no server-enforced envelope until CN-05/06).

# Not a consent sentence (consent.ts has none for it): what the Bridge itself does, shown once on the approval screen.
APPROVAL_NOTE = "You are typing this approval yourself, in this terminal. The Bridge gives the assistant no command that approves."

QUOTE_SENTENCES = ("QUOTE_CONSENT.sends", "QUOTE_CONSENT.names", "QUOTE_CONSENT.noContent", "QUOTE_CONSENT.advisory")
CLOUD_SENTENCES = ("ROUTE_CONSENT.cloud.stored", "ROUTE_CONSENT.cloud.search", "ROUTE_CONSENT.cloud.region", "ROUTE_CONSENT.cloud.kept",
                   "ROUTE_CONSENT.cloud.protected", "ROUTE_CONSENT.cloud.delete", "ROUTE_CONSENT.cloud.training", "ROUTE_CONSENT.cloud.providers")

# Server codes (HTTP bodies) that mean "no allowance", from capability/approval: 402-class.
ALLOWANCE_CODES = frozenset({"GPU_CREDITS_REQUIRED", "STUDIO_SUBSCRIPTION_REQUIRED", "STORAGE_ALLOWANCE_EXHAUSTED", "TRIAL_PAGE_LIMIT_EXCEEDED", "TRIAL_NOT_ACTIVE", "TRIAL_DISABLED"})

IMAGE_BASIS = "image"


class Refused(B.BridgeError):
    """A refusal with a stable code; the message and next step come from the bridge's CODE_INFO only."""


def route_of(item: dict[str, Any], settings: dict[str, Any]) -> str:
    return B.effective_route(item, settings["routePolicy"])[0]


DEVICE_NAMES = frozenset({"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10)),
                          "COM\u00b9", "COM\u00b2", "COM\u00b3", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3"})
SHORT_NAME = re.compile(r"^[^.~]{1,8}~[0-9]+(\.[^.]{0,3})?$")
# Why a file is left out of a quote, in the words the person reads (the keys are what quote_plan returns under leftOut).
LEFT_OUT_WHY = {
    "path_not_relative": "The path is absolute, a network (UNC) path, a drive path, or leaves the folder with '..'.",
    "path_stream_name": "The name contains ':', which Windows reads as a hidden data stream of another file.",
    "path_trailing_dot_or_space": "A name ends in a dot or a space, which Windows silently drops, so it could mean a different file.",
    "path_device_name": "The name is a reserved Windows device name (CON, NUL, COM1 and similar).",
    "path_short_name": "The name looks like a Windows short (8.3) name, which can stand for a different, longer name.",
    "path_characters": "The name contains a character that cannot be part of a file name on every system.",
    "held_back": "Held back on this computer: it looks like it holds a credential or could not be read safely.",
    "not_selected": "It is not selected in the plan, so it is not part of this approval.",
    "local_only_route": "Its route is local only, so it stays on this computer.",
    "type_not_accepted": "TAVONEL does not accept this type of file in an upload.",
    "not_classified": "It has not been classified yet, so nothing is known about it that could be sent.",
    "size_not_accepted": "It is empty or larger than the 5 MiB a single file may be.",
    "already_sent": "It was already sent earlier and is not sent again.",
    "case_duplicate": "Another file in this plan has the same name apart from upper and lower case, so it is not clear which one is meant. Rename one.",
}


def path_problem(path: Any) -> str | None:
    """The reason a plan path is not sent, or None. Defence in depth: the scan never produces these, a hand-edited plan could, and
    the held-handle walk would refuse most of them again when the file is opened."""
    if not isinstance(path, str) or not path or "\\" in path or path.startswith("/") or re.match(r"^[A-Za-z]:", path):
        return "path_not_relative"
    for part in path.split("/"):
        if part in ("", ".", ".."):
            return "path_not_relative"
        if ":" in part:
            return "path_stream_name"
        if part != part.rstrip(" ."):
            return "path_trailing_dot_or_space"
        if part.split(".")[0].rstrip().upper() in DEVICE_NAMES:
            return "path_device_name"
        if SHORT_NAME.match(part):
            return "path_short_name"
        if any(unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") or c in '*?"<>|' for c in part):
            return "path_characters"
    return None


def eligible(plan: dict[str, Any], settings: dict[str, Any], agent: Any) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Items that may be quoted for the cloud route, in plan order, and counts of why the others are not.

    Selected, on a cloud route, not in a held-back class, hashed by the content pass, within the byte ceiling, a type the cloud accepts.
    """
    chosen: list[dict[str, Any]] = []
    left_out: dict[str, int] = {}

    def skip(reason: str) -> None:
        left_out[reason] = left_out.get(reason, 0) + 1

    for item in plan["items"]:
        route = route_of(item, settings)
        if item["class"] in B.DENY_CLASSES or route == "skipped":
            skip("held_back")
        elif not B.is_selected(item):
            skip("not_selected")
        elif route not in CLOUD_ROUTES:
            skip("local_only_route")
        elif item.get("suffix") not in agent.MIME_BY_SUFFIX:
            skip("type_not_accepted")
        elif not isinstance(item.get("sha256"), str) or item.get("state") != "final":
            skip("not_classified")
        elif not 1 <= item["bytes"] <= agent.FOUNDATION_MAX_SOURCE_BYTES:
            skip("size_not_accepted")
        elif (problem := path_problem(item["path"])) is not None:
            skip(problem)
        else:
            chosen.append(item)
    names: dict[str, int] = {}
    for item in chosen:
        names[item["path"].casefold()] = names.get(item["path"].casefold(), 0) + 1
    for _ in range(sum(1 for item in chosen if names[item["path"].casefold()] > 1)):
        skip("case_duplicate")
    return [i for i in chosen if names[i["path"].casefold()] == 1], left_out


def neutral_name(index: int, suffix: str) -> str:
    """file-001.pdf: the extension the server must qualify, nothing else (ADR-0013, QUOTE_CONSENT.sends)."""
    return f"file-{index:03d}{suffix}"


def file_key(item: dict[str, Any], agent: Any) -> str:
    """Derived from the opaque item id, so no name or path is in it. A changed byte or type is another key."""
    return agent.intake_file_key(item["itemId"], item["sha256"], item["bytes"], agent.MIME_BY_SUFFIX[item["suffix"]])


def manifest_for(items: list[dict[str, Any]], agent: Any) -> list[dict[str, Any]]:
    """The quote request's files, numbered in the order given (so none is skipped)."""
    entries = []
    for number, item in enumerate(items, start=1):
        mime = agent.MIME_BY_SUFFIX[item["suffix"]]
        image = mime.startswith("image/")
        entries.append({
            "fileKey": file_key(item, agent),
            "originalFilename": neutral_name(number, item["suffix"]),
            "contentSha256": "sha256:" + item["sha256"], "byteLength": item["bytes"], "mimeType": mime,
            # Only an image has a page count the server accepts without being told it is a claim; every other
            # type is quoted at the processing ceiling, which is also what the per-file path reserves.
            "claimedPages": 1 if image else None, "claimedBasis": IMAGE_BASIS if image else None,
        })
    return entries


def issue(plan_id: str, plan_digest: str, entries: list[dict[str, Any]], items: list[dict[str, Any]], digest: str, server: dict[str, Any], now: int) -> dict[str, Any]:
    """The local issued record of a verified server quote (agent.verify_quote already checked its shape)."""
    by_key = {f["fileKey"]: f for f in server["files"]}
    files = []
    for entry, item in zip(entries, items):
        row = by_key[entry["fileKey"]]
        files.append({"fileKey": entry["fileKey"], "itemId": item["itemId"], "bytes": entry["byteLength"], "mimeType": entry["mimeType"], "suffix": item["suffix"],
                      "pageBasis": row["pageBasis"], "approvedMaxPages": row["approvedMaxPages"],
                      "reservedCredits": row["reservedCredits"], "maximumCredits": row["maximumCredits"], "route": route_for_item(item)})
    q = server["quote"]
    return {"schema": SCHEMA_QUOTE, "planId": plan_id, "planDigest": plan_digest, "manifestDigest": digest, "pricingFingerprint": server["pricingFingerprint"],
            "issuedAt": now, "consentTextVersion": CONSENT_TEXT_VERSION, "files": files,
            "totals": {"files": len(files), "maximumPages": q["maximumPages"], "reservedCredits": q["reservedCredits"], "maximumCredits": q["maximumCredits"],
                       "estimatedUsd": q.get("estimatedUsd"), "maximumUsd": q.get("maximumUsd")}}


def route_for_item(item: dict[str, Any]) -> str:
    return "cloud_ocr" if item["class"] in ("scan_image", "scan_pdf") else "cloud_native"


def cover(files: list[dict[str, Any]], order: str, ceiling: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Covered prefix: files are taken in `order` while their maximum credits fit under `ceiling`; the first that does not fit and everything after is held."""
    if order not in ORDERS:
        raise Refused("INPUT_INVALID")
    ordered = sorted(files, key=lambda f: f["bytes"]) if order == "smaller_first" else list(files)  # stable: ties keep folder order
    used, covered = 0, []
    for entry in ordered:
        if used + entry["maximumCredits"] > ceiling:
            break
        used += entry["maximumCredits"]
        covered.append(entry)
    keys = {f["fileKey"] for f in covered}
    return covered, [f for f in ordered if f["fileKey"] not in keys]


def _fig(value: Any) -> str:
    return "-" if value is None else (f"{value:,}" if isinstance(value, int) else f"{value:g}")


def routes_in(files: list[dict[str, Any]]) -> list[str]:
    return [r for r in CLOUD_ROUTES if any(f["route"] == r for f in files)]


def consent_sentences(routes: list[str]) -> list[str]:
    """The route sentences the person agrees to, in order, for the routes in use. Nothing here is typed in this file except the keys."""
    keys: list[str] = []
    for route in routes:
        keys += [f"ROUTE_CONSENT.{route}.heading", f"ROUTE_CONSENT.{route}.what", f"ROUTE_CONSENT.{route}.when"]
    keys += list(CLOUD_SENTENCES) if routes else []
    return [SENTENCES[k] for k in keys]


def figures(record: dict[str, Any], subset: list[dict[str, Any]] | None = None) -> list[tuple[str, str]]:
    """The quote's figures; with `subset`, the figures of exactly those files (what a ceiling covers), summed from their own rows."""
    files = record["files"] if subset is None else subset
    t = record["totals"]
    if subset is not None:
        t = {"files": len(files), "maximumPages": sum(f["approvedMaxPages"] for f in files), "reservedCredits": sum(f["reservedCredits"] for f in files),
             "maximumCredits": sum(f["maximumCredits"] for f in files), "estimatedUsd": None, "maximumUsd": None}
    unknown = sum(1 for f in files if f["pageBasis"] == "unknown")
    kinds: dict[str, int] = {}
    for f in files:
        kinds[f.get("suffix") or "other"] = kinds.get(f.get("suffix") or "other", 0) + 1
    rows = [("Files", _fig(t["files"])), ("Files by type", ", ".join(f"{k} {v}" for k, v in sorted(kinds.items())) or "-"),
            ("Total size", f"{sum(f['bytes'] for f in files):,} bytes"), ("Pages (up to)", _fig(t["maximumPages"])),
            ("Most pages counted for one file", _fig(max((f["approvedMaxPages"] for f in files), default=None))), ("Credits reserved", _fig(t["reservedCredits"])),
            ("Credits (up to)", _fig(t["maximumCredits"]))]
    if subset is None:
        rows += [("USD estimate", _fig(t["estimatedUsd"])), ("USD (up to)", _fig(t["maximumUsd"]))]
    return rows + [("Files quoted at their maximum", _fig(unknown))]


def parse_ceiling(text: str) -> int:
    """The number the person typed. Digits only, 1 to MAX_CEILING_CREDITS; anything else is refused, never rounded."""
    typed = text.strip()
    if not re.fullmatch(r"[0-9]{1,8}", typed) or not 1 <= int(typed) <= MAX_CEILING_CREDITS:
        raise Refused("INPUT_INVALID")
    return int(typed)


def verify(record: dict[str, Any], approval: dict[str, Any], plan_digest: str, fresh_fingerprint: str, fresh_covered_credits: int, now: int) -> None:
    """Port of verifyPlanApproval's checks that need no server record. Raises Refused(code); order as in plan-quote.ts."""
    issued, approved = record["issuedAt"], approval["approvedAt"]
    if not all(type(v) is int for v in (issued, approved, now)):
        raise Refused("INPUT_INVALID")
    # The typed approval must fall inside the quote's issue window; the run later is bounded by validUntil instead.
    if approved < issued - CLOCK_SKEW_SECONDS or approved >= issued + QUOTE_TTL_SECONDS or now < approved - CLOCK_SKEW_SECONDS:
        raise Refused("QUOTE_STALE")
    if approval["planDigest"] != plan_digest or record["planDigest"] != plan_digest:
        raise Refused("PROPOSAL_PREVIEW_CHANGED")
    if approval["pricingFingerprint"] != record["pricingFingerprint"] or fresh_fingerprint != approval["pricingFingerprint"]:
        raise Refused("INTAKE_PRICE_STALE")
    consents = approval["consents"]
    if consents.get("textVersion") != CONSENT_TEXT_VERSION or set(consents) != {"textVersion", "cloud_native", "cloud_ocr", "local_only_items"}:
        raise Refused("CONSENT_ROUTE_MISSING")
    covered = [f for f in record["files"] if f["fileKey"] in set(approval["covered"])]
    if len(covered) != len(approval["covered"]) or not covered:
        raise Refused("PROPOSAL_PREVIEW_CHANGED")
    for route in routes_in(covered):
        if consents.get(ROUTE_KEY[route]) is not True:
            raise Refused("ROUTE_CONSENT_MISSING")
    total = sum(f["maximumCredits"] for f in covered)
    if total != approval["coveredMaximumCredits"] or fresh_covered_credits != total:
        raise Refused("PROPOSAL_PREVIEW_CHANGED")
    if total > approval["ceilingCredits"]:
        raise Refused("ENVELOPE_EXCEEDED")
    if now >= approval["validUntil"]:
        raise Refused("PLAN_APPROVAL_EXPIRED")
