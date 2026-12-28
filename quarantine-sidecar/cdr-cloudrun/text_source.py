"""Native text sources: .md, .txt, .csv, .json, .jsonl (docs/adr/ADR-native-text-source-anchors.md).

The Python copy of `shared/textSourceIntake.ts`. `shared/textSourceFixtures.json` runs against both,
so a rule changed on one side only fails a suite. Standard library only.

Nothing here scans for malware: the caller scans first and parses after (app.py `sanitize_text`).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Final

PATH: Final = "/v1/sanitize-text"
ENABLED_ENV: Final = "TAVONEL_CDR_NATIVE_TEXT"
SCHEMA: Final = "tavonel.sanitized_text.v1"
OUTPUT_MIME: Final = "text/plain; charset=utf-8"
MAX_BYTES: Final = 5 * 1024 * 1024
MAX_JSON_DEPTH: Final = 256

#: format -> (extension, declared MIME types)
INPUTS: Final = {
    "md": (".md", ("text/markdown", "text/x-markdown")),
    "txt": (".txt", ("text/plain",)),
    "csv": (".csv", ("text/csv",)),
    "json": (".json", ("application/json",)),
    "jsonl": (".jsonl", ("application/jsonl", "application/x-ndjson", "application/x-jsonlines")),
}

#: The frozen HTTP details. The worker maps each one to a failure class (sanitize.ts).
REFUSAL_DETAIL: Final = {
    "FORMAT_UNQUALIFIED": "CDR text source format is not qualified",
    "SOURCE_TOO_LARGE": "CDR text source exceeds the size limit",
    "SOURCE_EMPTY": "CDR text source is empty",
    "ENCODING_UNSUPPORTED": "CDR text source encoding is not UTF-8",
    "CONTROL_CHARACTER": "CDR text source contains control characters",
    "JSON_INVALID": "CDR text source is not valid JSON",
    "JSONL_INVALID": "CDR text source is not valid JSON Lines",
    "JSON_DUPLICATE_KEY": "CDR text source repeats a JSON object key",
    "JSON_TOO_DEEP": "CDR text source JSON is nested too deeply",
    "CSV_INVALID": "CDR text source CSV quoting is broken",
}

_BOM: Final = b"\xef\xbb\xbf"
_CONTROL: Final = re.compile("[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]")
# What JavaScript's `String.prototype.trim` removes. `str.strip()` differs (it keeps U+FEFF).
_JS_WHITESPACE: Final = (
    "\t\n\x0b\x0c\r \xa0\u1680" + "".join(map(chr, range(0x2000, 0x200B))) + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


@dataclass(frozen=True)
class Refusal:
    code: str
    line: int | None = None


@dataclass(frozen=True)
class Parsed:
    canonical: bytes
    manifest: dict[str, object]


def native_text_enabled(env: Mapping[str, str] = os.environ) -> bool:
    """Unset or "0" is off, "1" is on. Anything else refuses the boot rather than guessing."""
    raw = env.get(ENABLED_ENV, "").strip() or "0"
    if raw not in {"0", "1"}:
        raise RuntimeError(f"{ENABLED_ENV} must be 0 or 1")
    return raw == "1"


def classify(filename: str | None, mime: str) -> str | None:
    """The format of a declared filename and normalized MIME, or None. Client metadata only."""
    name = Path(filename or "").name
    if not name or name in {".", ".."} or any(character < " " for character in name):
        return None
    for source_format, (extension, mime_types) in INPUTS.items():
        if mime in mime_types:
            return source_format if name.lower().endswith(extension) else None
    return None


def _sha256(data: bytes) -> str:
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _trim(value: str) -> str:
    return value.strip(_JS_WHITESPACE)


def _exceeds_json_depth(value: str) -> bool:
    depth = 0
    quoted = False
    escaped = False
    for character in value:
        if quoted:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                quoted = False
        elif character == '"':
            quoted = True
        elif character in "{[":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                return True
        elif character in "}]":
            depth -= 1
    return False


def _refuse_constant(name: str) -> None:
    # NaN and Infinity are not JSON, and JSON.parse refuses them.
    raise ValueError(name)


def _json_problem(value: str) -> str | None:
    """None, "INVALID", "JSON_DUPLICATE_KEY" or "JSON_TOO_DEEP"."""
    if _exceeds_json_depth(value):
        return "JSON_TOO_DEEP"
    duplicated = False

    def pairs(items: list[tuple[str, object]]) -> None:
        # Recorded, not raised: a later syntax error still makes the document invalid.
        nonlocal duplicated
        if len({key for key, _ in items}) != len(items):
            duplicated = True

    try:
        # Numbers are kept as text: only the syntax matters, and int() refuses very long ones.
        json.loads(value, object_pairs_hook=pairs, parse_constant=_refuse_constant, parse_int=str, parse_float=str)
    except ValueError:
        return "INVALID"
    return "JSON_DUPLICATE_KEY" if duplicated else None


def _count_csv_records(text: str) -> tuple[int, int | None]:
    """(records, None), or (0, line) where the quoting would shift rows. See countCsvRecords."""
    records = 0
    quoted = closed = False
    field_start = True
    opened_at = 0
    index = 0
    while index < len(text):
        character = text[index]
        if quoted:
            if character == '"':
                if text[index + 1 : index + 2] == '"':
                    index += 1
                else:
                    quoted, closed = False, True
        elif character in ",\n":
            if character == "\n":
                records += 1
            field_start, closed = True, False
        elif closed:
            return 0, _line_of(text, index)
        elif character == '"' and field_start:
            quoted, field_start, opened_at = True, False, index
        else:
            field_start = False
        index += 1
    if quoted:
        return 0, _line_of(text, opened_at)
    return (records if text.endswith("\n") else records + 1), None


def parse(data: bytes, source_format: str, max_bytes: int = MAX_BYTES) -> Parsed | Refusal:
    """Canonical form: strict UTF-8, no BOM, CRLF and lone CR rewritten to LF. Nothing else changes."""
    if len(data) < 1:
        return Refusal("SOURCE_EMPTY")
    if len(data) > max_bytes:
        return Refusal("SOURCE_TOO_LARGE")

    bom_removed = data.startswith(_BOM)
    try:
        decoded = data[len(_BOM) if bom_removed else 0 :].decode("utf-8")
    except UnicodeDecodeError:
        return Refusal("ENCODING_UNSUPPORTED")
    text = decoded.replace("\r\n", "\n").replace("\r", "\n")
    control = _CONTROL.search(text)
    if control:
        return Refusal("CONTROL_CHARACTER", _line_of(text, control.start()))
    if not _trim(text):
        return Refusal("SOURCE_EMPTY")

    # split, never splitlines: only LF ends a line.
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()

    record_count: int | None = None
    if source_format == "json":
        problem = _json_problem(text)
        if problem:
            return Refusal("JSON_INVALID" if problem == "INVALID" else problem)
    elif source_format == "jsonl":
        record_count = 0
        for number, line in enumerate(lines, start=1):
            if not _trim(line):
                continue
            problem = _json_problem(line)
            if problem:
                return Refusal("JSONL_INVALID" if problem == "INVALID" else problem, number)
            record_count += 1
    elif source_format == "csv":
        record_count, error_line = _count_csv_records(text)
        if error_line is not None:
            return Refusal("CSV_INVALID", error_line)

    canonical = text.encode("utf-8")
    return Parsed(
        canonical,
        {
            "schema": SCHEMA,
            "format": source_format,
            "sourceSha256": _sha256(data),
            "sourceByteLength": len(data),
            "sha256": _sha256(canonical),
            "byteLength": len(canonical),
            "lineCount": len(lines),
            "recordCount": record_count,
            "bomRemoved": bom_removed,
            "newlinesNormalized": text != decoded,
        },
    )
