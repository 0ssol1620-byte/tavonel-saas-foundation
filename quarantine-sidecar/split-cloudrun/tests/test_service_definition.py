"""Guards the security-relevant lines of the deploy definition, the image and the licence file against
a quiet loosening, and keeps them equal to the code and to the CDR they were copied from."""
from __future__ import annotations

import math
import re
import unittest
from pathlib import Path

from support import SERVICE_DIR

import split_limits

CDR_DIR = SERVICE_DIR.parent / "cdr-cloudrun"
SERVICE = (SERVICE_DIR / "service.yaml").read_text(encoding="utf-8")
DOCKERFILE = (SERVICE_DIR / "Dockerfile").read_text(encoding="utf-8")
REQUIREMENTS = (SERVICE_DIR / "requirements.txt").read_text(encoding="utf-8")
NOTICE = (SERVICE_DIR / "NOTICE").read_text(encoding="utf-8")
MAX_SCALE = 2  # DESIGN 2.3 (d), start value
PLACEHOLDERS = ("PROJECT_ID", "REPLACE_WITH_BUILT_SPLIT_DIGEST", "REPLACE_WITH_DOT_PREFIXED_R2_HOST_SUFFIX")


def pins(text: str) -> dict[str, str]:
    return {m.group(1).lower(): m.group(2) for m in re.finditer(r"^([A-Za-z0-9_.-]+)(?:\[[a-z]+\])?==([0-9.]+)\s*$", text, re.M)}


class ServiceDefinitionTest(unittest.TestCase):
    def test_ingress_scaling_and_concurrency_stay_closed(self) -> None:
        self.assertIn("run.googleapis.com/ingress: internal", self.source())
        self.assertIn(f'autoscaling.knative.dev/maxScale: "{MAX_SCALE}"', SERVICE)
        self.assertIn('autoscaling.knative.dev/minScale: "0"', SERVICE)
        self.assertEqual(re.findall(r"containerConcurrency: ([0-9]+)", SERVICE), ["1"], "one hostile document per instance")
        self.assertIn("run.googleapis.com/execution-environment: gen1", SERVICE)

    def source(self) -> str:
        return SERVICE

    def test_no_secret_value_is_committed_and_the_secret_is_a_reference(self) -> None:
        self.assertIn("secretKeyRef", SERVICE)
        self.assertNotRegex(SERVICE, r"name: TAVONEL_SPLIT_HMAC\s*\n\s*value:")
        self.assertEqual(re.findall(r"^\s*- name: ([A-Z0-9_]+)$", SERVICE, re.M), ["TAVONEL_SPLIT_ALLOWED_HOST_SUFFIXES", "TAVONEL_SPLIT_HMAC"],
                         "exactly two variables: the splitter holds no storage credential")

    def test_the_definition_is_still_a_template_nothing_in_it_was_applied(self) -> None:
        for placeholder in PLACEHOLDERS:
            self.assertIn(placeholder, SERVICE)
        self.assertIn("NOT APPLIED", SERVICE)

    def test_the_child_bound_is_inside_the_request_timeout(self) -> None:
        timeout = float(re.search(r"timeoutSeconds: ([0-9.]+)", SERVICE).group(1))  # type: ignore[union-attr]
        self.assertLess(split_limits.SPLIT_TIMEOUT_SECONDS, timeout, "a hung parse must be SPLIT_TIMEOUT, not a platform timeout")
        self.assertLess(split_limits.INSPECT_TIMEOUT_SECONDS, timeout)

    def test_the_memory_limit_is_the_worst_case_sum_not_a_number_accepted_by_accident(self) -> None:
        # Review r1 note 3. Worst case at the moment the child parses (Cloud Run's writable filesystem is memory):
        #   the fetched source on that filesystem            MAX_SOURCE_BYTES              2 GiB
        # + the child's address space, capped (Linux)        CHILD_ADDRESS_SPACE_BYTES     3 GiB
        # + the part being written beside the source        largest stage part limit      25 MiB
        # + the parent (python, fastapi, httpx, threadpool)  PARENT_RESERVE_BYTES          512 MiB (a stated reserve, UNCALIBRATED)
        # The child's cap may include pages of the source it maps, so the sum is deliberately an upper bound.
        # = 5.52 GiB, so the smallest whole-GiB limit is 6. G-S1 replaces every UNCALIBRATED term with a measurement.
        parent_reserve = 512 * 1024**2
        largest_part = max(limit[0] for limit in split_limits.STAGE_PART_LIMITS.values())
        needed = split_limits.MAX_SOURCE_BYTES + split_limits.CHILD_ADDRESS_SPACE_BYTES + largest_part + parent_reserve
        gib = int(re.search(r"memory: ([0-9]+)Gi", SERVICE).group(1))  # type: ignore[union-attr]
        self.assertGreaterEqual(gib * 1024**3, needed, "the limit is below source + child cap + part + parent: an OOM kill is a bare 5xx")
        self.assertEqual(gib, math.ceil(needed / 1024**3), "the limit is the derived minimum, not a rounder number")

    def test_the_request_boundary_budget_is_small_by_construction(self) -> None:
        self.assertLessEqual(split_limits.REQUEST_BODY_MAX_BYTES, 16 * 1024)
        self.assertLess(split_limits.REQUEST_RECEIVE_TIMEOUT_SECONDS, 30)

    def test_the_policy_numbers_are_the_documented_ones_and_no_ceiling_is_raised_here(self) -> None:
        self.assertEqual((split_limits.MAX_SOURCE_BYTES, split_limits.MAX_SOURCE_PAGES, split_limits.MAX_PARTS),
                         (2 * 1024**3, 10_000, 256))
        self.assertEqual(split_limits.STAGE_PART_LIMITS["0"], (5 * 1024**2, 80))


class ImageAndLicenceTest(unittest.TestCase):
    def test_the_base_image_is_the_cdrs_by_digest(self) -> None:
        pattern = r"^FROM (python:3\.13-slim-bookworm@sha256:[a-f0-9]{64})"
        ours = re.search(pattern, DOCKERFILE, re.M)
        theirs = re.search(pattern, (CDR_DIR / "Dockerfile").read_text(encoding="utf-8"), re.M)
        self.assertTrue(ours and theirs and ours.group(1) == theirs.group(1))

    def test_the_image_runs_as_a_non_root_user_with_root_owned_code_and_no_system_package(self) -> None:
        self.assertRegex(DOCKERFILE, r"(?m)^USER split$")
        self.assertNotRegex(DOCKERFILE, r"apt-get|apt install|--chown")
        self.assertNotRegex(DOCKERFILE, r"COPY .*tests")

    def test_the_image_copies_every_module_the_service_imports(self) -> None:
        copied = set(re.search(r"^COPY (.+) \./$", DOCKERFILE.split("COPY requirements.txt ./")[1], re.M).group(1).split())  # type: ignore[union-attr]
        modules = {path.name for path in SERVICE_DIR.glob("*.py")}
        self.assertEqual(copied - {"NOTICE"}, modules, "a module missing from the image is a service that cannot start")
        self.assertIn("NOTICE", copied)

    def test_shared_dependencies_are_pinned_exactly_as_the_cdr_pins_them(self) -> None:
        ours, theirs = pins(REQUIREMENTS), pins((CDR_DIR / "requirements.txt").read_text(encoding="utf-8"))
        self.assertEqual(set(ours), {"fastapi", "httpx", "uvicorn", "pypdfium2"})
        for name, version in ours.items():
            self.assertEqual(theirs.get(name), version, name)

    def test_the_notice_lists_every_direct_dependency_at_its_pinned_version(self) -> None:
        for name, version in pins(REQUIREMENTS).items():
            self.assertRegex(NOTICE, rf"\|\s*{re.escape(name)}(?:\[standard\])?\s*\|\s*{re.escape(version)}\s*\|")

    def test_agpl_pdf_libraries_are_not_in_any_source_file_or_pin(self) -> None:
        banned = re.compile(r"\b(?:fitz|pymupdf|mupdf)\b", re.I)
        for path in [*SERVICE_DIR.glob("*.py"), *SERVICE_DIR.glob("tests/*.py"), SERVICE_DIR / "requirements.txt", SERVICE_DIR / "Dockerfile"]:
            if path.name == "test_service_definition.py":
                continue
            self.assertIsNone(banned.search(path.read_text(encoding="utf-8")), path.name)
        self.assertIn("is **not** used", NOTICE)

    def test_the_split_service_imports_nothing_that_can_open_a_socket_in_the_parser(self) -> None:
        core = (SERVICE_DIR / "split_core.py").read_text(encoding="utf-8")
        for module in ("socket", "http", "urllib", "httpx", "requests", "subprocess", "ssl"):
            self.assertIsNone(re.search(rf"^\s*(?:import|from) {module}\b", core, re.M), f"split_core imports {module}")


if __name__ == "__main__":
    unittest.main()
