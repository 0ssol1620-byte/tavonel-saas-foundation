"""The HTTP surface: authentication, the request boundary, URL allow-listing, and both operations
against a fake object store. No network: HttpxTransfer is tested over httpx.MockTransport."""
from __future__ import annotations

import hashlib
import json
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
from starlette.testclient import TestClient

from pdf_fixtures import build_pdf
from support import NoNetworkTestCase

import app as split_app
from split_limits import REFUSAL_CODES, REQUEST_BODY_MAX_BYTES

SECRET = "t" * 48
SUFFIX = ".objects.example"
ENV = {split_app.HMAC_ENV: SECRET, split_app.HOSTS_ENV: SUFFIX}
SRC = f"https://bucket.r2{SUFFIX}/staging/ws/doc/source?sig=1"
PUT = f"https://bucket.r2{SUFFIX}/staging/ws/doc/parts/0001.pdf?sig=2"


class Store:
    """An object store that holds one source and records every part put to it."""

    def __init__(self, source: bytes = b"", fail_fetch: bool = False, fail_put: bool = False, too_large: bool = False) -> None:
        self.source, self.fail_fetch, self.fail_put, self.too_large = source, fail_fetch, fail_put, too_large
        self.fetched: list[str] = []
        self.put_log: list[tuple[str, bytes]] = []

    def fetch(self, url: str, dest: Path, max_bytes: int) -> None:
        self.fetched.append(url)
        if self.too_large:
            raise split_app.TransferTooLarge
        if self.fail_fetch:
            raise split_app.TransferFailed
        dest.write_bytes(self.source)

    def put(self, url: str, source: Path) -> None:
        if self.fail_put:
            raise split_app.TransferFailed
        self.put_log.append((url, source.read_bytes()))


def signed(body: object, *, secret: str = SECRET, when: datetime | None = None, request_id: str = "req-0123456789abcdef",
           raw: bytes | None = None) -> tuple[bytes, dict[str, str]]:
    data = raw if raw is not None else json.dumps(body).encode()
    stamp = (when or datetime.now(UTC)).isoformat()
    return data, {
        "content-type": "application/json",
        "x-tavonel-split-timestamp": stamp,
        "x-tavonel-split-request-id": request_id,
        "x-tavonel-split-signature": split_app.body_signature(secret, stamp, request_id, data),
    }


def inspect_body(url: str = SRC, claimed: str | None = None) -> dict[str, object]:
    return {"op": "inspect", "source_url": url, "claimed_sha256": claimed}


def part_body(source: bytes, **over: object) -> dict[str, object]:
    body: dict[str, object] = {"op": "part", "source_url": SRC, "part_put_url": PUT,
                               "source_sha256": hashlib.sha256(source).hexdigest(), "first0": 0, "end0": 3, "stage": "0"}
    body.update(over)
    return body


class AppTest(NoNetworkTestCase):
    def client(self, store: Store | None = None, env: dict[str, str] | None = None) -> TestClient:
        return TestClient(split_app.create_app(store or Store(), ENV if env is None else env), raise_server_exceptions=False)

    def post(self, client: TestClient, path: str, body: object, **kw: object) -> httpx.Response:
        data, headers = signed(body, **kw)  # type: ignore[arg-type]
        return client.post(path, content=data, headers=headers)

    # --- authentication and the request boundary ------------------------------------------------
    def test_a_service_without_a_secret_or_host_list_is_unavailable_and_says_so(self) -> None:
        for env in ({}, {split_app.HMAC_ENV: SECRET}, {split_app.HMAC_ENV: "short", split_app.HOSTS_ENV: SUFFIX},
                    {split_app.HMAC_ENV: SECRET, split_app.HOSTS_ENV: "no-leading-dot.example"}):
            client = self.client(env=env)
            self.assertEqual(client.get("/health").status_code, 503, env)
            answer = self.post(client, "/v1/inspect", inspect_body())
            self.assertEqual((answer.status_code, answer.json()["code"]), (503, "SPLIT_UNAVAILABLE"), env)

    def test_health_is_ok_only_when_qualified(self) -> None:
        self.assertEqual(self.client().get("/health").json(), {"ok": True, "service": "tavonel-split"})

    def test_a_wrong_secret_a_missing_header_and_a_malformed_signature_are_401(self) -> None:
        client = self.client()
        wrong = self.post(client, "/v1/inspect", inspect_body(), secret="u" * 48)
        self.assertEqual((wrong.status_code, wrong.json()["code"]), (401, "REQUEST_AUTH_INVALID"))
        data, headers = signed(inspect_body())
        for name in ("x-tavonel-split-timestamp", "x-tavonel-split-request-id", "x-tavonel-split-signature"):
            partial = {k: v for k, v in headers.items() if k != name}
            self.assertEqual(client.post("/v1/inspect", content=data, headers=partial).status_code, 401, name)
        headers["x-tavonel-split-signature"] = "!" * 43
        self.assertEqual(client.post("/v1/inspect", content=data, headers=headers).status_code, 401)

    def test_a_body_changed_after_signing_is_refused(self) -> None:
        client = self.client()
        data, headers = signed(inspect_body())
        self.assertEqual(client.post("/v1/inspect", content=data.replace(b"staging", b"stagin_"), headers=headers).status_code, 401)

    def test_an_old_and_a_future_timestamp_are_expired(self) -> None:
        client = self.client()
        for delta in (timedelta(minutes=-6), timedelta(minutes=6)):
            answer = self.post(client, "/v1/inspect", inspect_body(), when=datetime.now(UTC) + delta)
            self.assertEqual((answer.status_code, answer.json()["code"]), (401, "REQUEST_EXPIRED"), delta)

    def test_a_timestamp_without_a_zone_is_refused_not_assumed_to_be_utc(self) -> None:
        naive_utc = datetime.now(UTC).replace(tzinfo=None)  # the right instant, no zone: only the missing zone can refuse it
        answer = self.post(self.client(Store(build_pdf(2))), "/v1/inspect", inspect_body(), when=naive_utc)
        self.assertEqual((answer.status_code, answer.json()["code"]), (401, "REQUEST_AUTH_INVALID"))

    def test_a_replayed_request_id_is_refused_inside_the_window(self) -> None:
        client = self.client(Store(build_pdf(2)))
        self.assertEqual(self.post(client, "/v1/inspect", inspect_body()).status_code, 200)
        again = self.post(client, "/v1/inspect", inspect_body())
        self.assertEqual((again.status_code, again.json()["code"]), (409, "REQUEST_REPLAYED"))

    def test_a_body_over_the_cap_is_413_without_being_read_to_the_end(self) -> None:
        client = self.client()
        data = b'{"op":"inspect","pad":"' + b"x" * (REQUEST_BODY_MAX_BYTES + 10) + b'"}'
        self.assertEqual(self.post(client, "/v1/inspect", None, raw=data).status_code, 413)
        _, headers = signed(None, raw=b"{}")
        headers["content-length"] = str(REQUEST_BODY_MAX_BYTES + 1)
        self.assertEqual(client.post("/v1/inspect", content=b"{}", headers=headers).status_code, 413)

    def test_a_body_with_no_declared_length_is_cut_off_at_the_cap_as_it_streams(self) -> None:
        import asyncio

        sent: list[dict[str, object]] = []
        chunks = [b"x" * 3000] * 4  # 12,000 bytes against an 8,192-byte cap, in pieces, with no content-length header
        data, headers = signed(None, raw=b"{}")
        scope = {"type": "http", "method": "POST", "path": "/v1/inspect", "headers": [(k.encode(), v.encode()) for k, v in headers.items()]}
        pending = list(chunks)

        async def receive() -> dict[str, object]:
            piece = pending.pop(0)
            return {"type": "http.request", "body": piece, "more_body": bool(pending)}

        async def send(message: dict[str, object]) -> None:
            sent.append(message)

        asyncio.run(split_app.create_app(Store(), ENV)(scope, receive, send))  # type: ignore[arg-type]
        self.assertEqual(sent[0]["status"], 413)
        self.assertEqual(pending, [b"x" * 3000], "the boundary must stop reading once the cap is passed")

    def test_only_json_is_read(self) -> None:
        client = self.client()
        data, headers = signed(inspect_body())
        headers["content-type"] = "multipart/form-data; boundary=x"
        self.assertEqual(client.post("/v1/inspect", content=data, headers=headers).status_code, 415)

    def test_an_unknown_path_and_other_methods_do_not_reach_a_route_with_authentication(self) -> None:
        client = self.client()
        self.assertEqual(client.post("/v1/other", content=b"{}").status_code, 404)
        self.assertEqual(client.get("/v1/inspect").status_code, 405)

    def test_no_documentation_or_schema_route_is_served(self) -> None:
        client = self.client()
        for path in ("/docs", "/redoc", "/openapi.json"):
            self.assertEqual(client.get(path).status_code, 404, path)

    # --- URLs -----------------------------------------------------------------------------------
    def test_every_url_that_is_not_https_on_the_allow_list_is_refused_by_name(self) -> None:
        bad = [
            f"http://bucket{SUFFIX}/x", "https://evil.example/x", f"https://user:pw@bucket{SUFFIX}/x", "https://127.0.0.1/x",
            "https://[::1]/x", f"https://bucket{SUFFIX}:8443/x", f"https://bucket{SUFFIX}/x#frag", f"https://bucket{SUFFIX}/x y",
            f"https://{SUFFIX.lstrip('.')}/x", f"https://bucket{SUFFIX}.evil.example/x", "file:///etc/passwd", "", "https://",
            "https://bucket" + SUFFIX + "/" + "a" * 5000, 12, None,
        ]
        client = self.client()
        for url in bad:
            answer = self.post(client, "/v1/inspect", inspect_body(url), request_id=f"req-{abs(hash(str(url))):020d}")
            self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_URL_NOT_ALLOWED"), url)

    def test_an_ip_literal_is_refused_even_if_an_operator_mistake_lets_the_suffix_match_it(self) -> None:
        env = {split_app.HMAC_ENV: SECRET, split_app.HOSTS_ENV: ".0.0.1"}
        answer = self.post(self.client(env=env), "/v1/inspect", inspect_body("https://127.0.0.1/x"))
        self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_URL_NOT_ALLOWED"))

    def test_a_request_with_the_same_url_for_read_and_write_is_refused(self) -> None:
        source = build_pdf(3)
        answer = self.post(self.client(Store(source)), "/v1/split-part", part_body(source, part_put_url=SRC))
        self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_URL_NOT_ALLOWED"))

    def test_an_unexpected_key_or_shape_is_refused(self) -> None:
        client = self.client()
        source = build_pdf(3)
        cases = [("/v1/inspect", {**inspect_body(), "extra": 1}), ("/v1/inspect", {**inspect_body(), "op": "part"}),
                 ("/v1/inspect", inspect_body(claimed="ABC")), ("/v1/split-part", part_body(source, stage="9")),
                 ("/v1/split-part", {**part_body(source), "extra": 1}), ("/v1/split-part", part_body(source, source_sha256="zz"))]
        for index, (path, body) in enumerate(cases):
            answer = self.post(client, path, body, request_id=f"req-shape-{index:012d}")
            self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_SHAPE_INVALID"), body)
        for index, bad in enumerate((True, 1.5, "1", None)):
            answer = self.post(client, "/v1/split-part", part_body(source, first0=bad), request_id=f"req-int-{index:013d}")
            self.assertEqual((answer.status_code, answer.json()["code"]), (400, "RANGE_INVALID"), bad)
        answer = self.post(client, "/v1/inspect", None, raw=b"[1]")
        self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_NOT_JSON"))

    # --- review r1 note 2: a signed request that is malformed gets a NAMED refusal, never a bare 500 --------
    def test_a_stage_that_is_not_a_string_is_a_named_400_not_an_unhashable_500(self) -> None:
        client, source = self.client(), build_pdf(3)
        for index, bad in enumerate(([], {}, [1], {"a": 1}, 0, 1, None, True, 1.5)):
            answer = self.post(client, "/v1/split-part", part_body(source, stage=bad), request_id=f"req-stage-{index:012d}")
            self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_SHAPE_INVALID"), bad)

    def test_a_body_nested_past_the_json_recursion_limit_is_a_named_400_not_a_500(self) -> None:
        raw = b"[" * 4000 + b"]" * 4000
        self.assertLess(len(raw), REQUEST_BODY_MAX_BYTES, "the probe must fit the body cap, or it tests the cap")
        answer = self.post(self.client(), "/v1/inspect", None, raw=raw)
        self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_NOT_JSON"))

    def test_a_host_httpx_cannot_encode_or_that_is_not_a_plain_dns_name_is_refused_by_name(self) -> None:
        bad_hosts = ["a" * 64 + SUFFIX, "x;" + SUFFIX, "x%2f" + SUFFIX, "evil.com\\" + SUFFIX, "a_b" + SUFFIX, "a.." + SUFFIX.lstrip("."),
                     "bücher" + SUFFIX, "-a" + SUFFIX, "a-" + SUFFIX, ".".join(["a" * 60] * 5) + SUFFIX]
        client = self.client(Store(build_pdf(3)))
        for index, host in enumerate(bad_hosts):
            answer = self.post(client, "/v1/inspect", inspect_body(f"https://{host}/x"), request_id=f"req-host-{index:012d}")
            self.assertEqual((answer.status_code, answer.json()["code"]), (400, "REQUEST_URL_NOT_ALLOWED"), host)
        self.assertEqual(self.post(client, "/v1/inspect", inspect_body(f"https://{'a' * 63}{SUFFIX}/x"), request_id="req-host-ok-0000000000").status_code, 200,
                         "a 63-character label is legal and stays accepted")

    # --- inspect --------------------------------------------------------------------------------
    def test_inspect_counts_a_staged_pdf_and_reads_exactly_the_one_url_it_was_given(self) -> None:
        source = build_pdf(9)
        store = Store(source)
        answer = self.post(self.client(store), "/v1/inspect", inspect_body(claimed=hashlib.sha256(source).hexdigest()))
        self.assertEqual(answer.status_code, 200)
        self.assertEqual(answer.json(), {"ok": True, "pages": 9, "bytes": len(source),
                                         "sha256": hashlib.sha256(source).hexdigest(), "basis": "server_counted"})
        self.assertEqual(store.fetched, [SRC])
        self.assertEqual(store.put_log, [])

    def test_inspect_refusals_are_422_with_a_named_code(self) -> None:
        for label, source, code in [("claimed digest differs", build_pdf(2), "SOURCE_SHA256_MISMATCH"),
                                    ("not a pdf", b"hello" * 50, "SOURCE_NOT_A_PDF"), ("empty", b"", "SOURCE_EMPTY")]:
            claimed = "0" * 64 if code == "SOURCE_SHA256_MISMATCH" else None
            answer = self.post(self.client(Store(source)), "/v1/inspect", inspect_body(claimed=claimed))
            self.assertEqual((answer.status_code, answer.json()["code"]), (422, code), label)
            self.assertIn(answer.json()["code"], REFUSAL_CODES)

    def test_a_failed_read_is_retryable_503_and_an_oversized_source_is_a_refusal_422(self) -> None:
        failed = self.post(self.client(Store(fail_fetch=True)), "/v1/inspect", inspect_body())
        self.assertEqual((failed.status_code, failed.json()["code"]), (503, "TRANSFER_FAILED"))
        large = self.post(self.client(Store(too_large=True)), "/v1/inspect", inspect_body())
        self.assertEqual((large.status_code, large.json()["code"]), (422, "SOURCE_TOO_LARGE"))

    def test_the_response_is_never_cacheable(self) -> None:
        answer = self.post(self.client(Store(build_pdf(2))), "/v1/inspect", inspect_body())
        self.assertEqual(answer.headers["cache-control"], "no-store")

    # --- split-part -----------------------------------------------------------------------------
    def test_a_part_is_written_measured_and_put_to_the_one_url_it_was_given(self) -> None:
        source = build_pdf(8)
        store = Store(source)
        answer = self.post(self.client(store), "/v1/split-part", part_body(source, first0=2, end0=5))
        body = answer.json()
        self.assertEqual((answer.status_code, body["ok"], body["pages"], body["first0"], body["end0"]), (200, True, 3, 2, 5))
        self.assertEqual(len(store.put_log), 1)
        url, uploaded = store.put_log[0]
        self.assertEqual(url, PUT)
        self.assertEqual((len(uploaded), hashlib.sha256(uploaded).hexdigest()), (body["bytes"], body["sha256"]))

    def test_a_source_that_is_not_the_planned_one_is_never_cut(self) -> None:
        store = Store(build_pdf(8))
        answer = self.post(self.client(store), "/v1/split-part", part_body(build_pdf(9)))
        self.assertEqual((answer.status_code, answer.json()["code"]), (422, "SOURCE_SHA256_MISMATCH"))
        self.assertEqual(store.put_log, [])

    def test_an_oversize_part_is_a_refusal_and_nothing_is_uploaded(self) -> None:
        source = build_pdf(2, own_blob_bytes=3 * 1024 * 1024)
        store = Store(source)
        answer = self.post(self.client(store), "/v1/split-part", part_body(source, first0=0, end0=2))
        self.assertEqual((answer.status_code, answer.json()["code"]), (422, "PART_OVERSIZE"))
        self.assertEqual(store.put_log, [], "an oversize part must not reach the object store")

    def test_a_failed_upload_is_retryable_and_a_refused_range_is_not(self) -> None:
        source = build_pdf(4)
        failed = self.post(self.client(Store(source, fail_put=True)), "/v1/split-part", part_body(source, end0=2))
        self.assertEqual((failed.status_code, failed.json()["code"]), (503, "TRANSFER_FAILED"))
        refused = self.post(self.client(Store(source)), "/v1/split-part", part_body(source, first0=3, end0=9),
                            request_id="req-another-0123456789")
        self.assertEqual((refused.status_code, refused.json()["code"]), (422, "RANGE_INVALID"))

    def test_the_same_request_replayed_after_a_restart_writes_the_same_part(self) -> None:
        source = build_pdf(6)
        first, second = Store(source), Store(source)
        one = self.post(self.client(first), "/v1/split-part", part_body(source, end0=3)).json()
        two = self.post(self.client(second), "/v1/split-part", part_body(source, end0=3)).json()
        self.assertEqual((one["sha256"], first.put_log[0][1]), (two["sha256"], second.put_log[0][1]))


class HttpxTransferTest(NoNetworkTestCase):
    def transfer(self, handler) -> split_app.HttpxTransfer:  # type: ignore[no-untyped-def]
        return split_app.HttpxTransfer(httpx.MockTransport(handler))

    def test_a_get_is_written_to_disk_and_a_redirect_is_not_followed(self) -> None:
        dest = self.dir / "s.pdf"
        self.transfer(lambda r: httpx.Response(200, content=b"abc")).fetch(SRC, dest, 100)
        self.assertEqual(dest.read_bytes(), b"abc")
        calls: list[str] = []

        def redirect(request: httpx.Request) -> httpx.Response:
            calls.append(str(request.url))
            return httpx.Response(302, headers={"location": "https://evil.example/x"})

        with self.assertRaises(split_app.TransferFailed):
            self.transfer(redirect).fetch(SRC, self.dir / "r.pdf", 100)
        self.assertEqual(len(calls), 1, "a redirect must not be followed")

    def test_an_address_httpx_cannot_encode_is_a_failed_transfer_not_an_escaping_exception(self) -> None:
        # Defence in depth behind validate_url: whatever reaches the transfer, the answer is TRANSFER_FAILED.
        part = self.dir / "p.pdf"
        part.write_bytes(b"pdf")
        url = "https://" + "a" * 70 + ".example/x"
        # The real transport, not a MockTransport: the encoding error is raised before any socket is opened (the tripwire would say so).
        with self.assertRaises(split_app.TransferFailed):
            split_app.HttpxTransfer().fetch(url, self.dir / "e", 100)
        with self.assertRaises(split_app.TransferFailed):
            split_app.HttpxTransfer().put(url, part)

    def test_the_byte_bound_is_enforced_on_the_stream_and_on_a_lying_length(self) -> None:
        with self.assertRaises(split_app.TransferTooLarge):
            self.transfer(lambda r: httpx.Response(200, content=b"x" * 50)).fetch(SRC, self.dir / "a", 10)
        lying = lambda r: httpx.Response(200, content=b"x" * 50, headers={"content-length": "5"})  # noqa: E731
        with self.assertRaises((split_app.TransferTooLarge, split_app.TransferFailed)):
            self.transfer(lying).fetch(SRC, self.dir / "b", 10)

    def test_a_non_200_is_a_failed_transfer_and_a_put_needs_a_2xx(self) -> None:
        with self.assertRaises(split_app.TransferFailed):
            self.transfer(lambda r: httpx.Response(403)).fetch(SRC, self.dir / "c", 10)
        part = self.dir / "p.pdf"
        part.write_bytes(b"pdf")
        self.transfer(lambda r: httpx.Response(200)).put(PUT, part)
        with self.assertRaises(split_app.TransferFailed):
            self.transfer(lambda r: httpx.Response(500)).put(PUT, part)


if __name__ == "__main__":
    unittest.main()
