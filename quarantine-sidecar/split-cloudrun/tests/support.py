"""Shared test plumbing: import path, a socket tripwire, a temp directory per test."""
from __future__ import annotations

import socket
import sys
import tempfile
import unittest
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
for entry in (str(SERVICE_DIR), str(Path(__file__).resolve().parent)):
    if entry not in sys.path:
        sys.path.insert(0, entry)


class NoNetworkTestCase(unittest.TestCase):
    """Every test in the subclass runs with socket connections forbidden in THIS process.

    The splitter's own child processes are separate processes and are checked by the runner tests; the
    point here is that a unit test can never reach an object store or the internet by accident."""

    def setUp(self) -> None:
        self.work = tempfile.TemporaryDirectory(prefix="split-test-", ignore_cleanup_errors=True)  # a killed child can hold its cwd for a moment on Windows
        self.addCleanup(self.work.cleanup)
        self.dir = Path(self.work.name)
        original = socket.socket.connect

        def guarded(sock: socket.socket, address: object) -> None:
            # Loopback stays open: asyncio on Windows builds its wake-up socketpair through it.
            host = address[0] if isinstance(address, tuple) else ""
            if host not in ("127.0.0.1", "::1", "localhost"):
                raise AssertionError(f"a splitter unit test tried to open a network connection to {host!r}")
            original(sock, address)  # type: ignore[arg-type]

        socket.socket.connect = guarded  # type: ignore[method-assign,assignment]
        self.addCleanup(lambda: setattr(socket.socket, "connect", original))

    def write(self, name: str, data: bytes) -> Path:
        path = self.dir / name
        path.write_bytes(data)
        return path


def pdfium_page_count(source: "Path | bytes") -> int:
    """pdfium's own count, with the document closed (pypdfium2 4.x has no context manager)."""
    import pypdfium2 as pdfium

    document = pdfium.PdfDocument(source if isinstance(source, bytes) else str(source))
    try:
        return len(document)
    finally:
        document.close()
