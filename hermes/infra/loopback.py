"""Serve one same-origin, single-use review on a random loopback port."""

from __future__ import annotations

import json
import secrets
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, HTTPServer

from ..ports.service import Record


def serve_review(
    page: str,
    html: bytes,
    challenge: str,
    *,
    active: Callable[[], bool],
    present: Callable[[str], None],
    close: Callable[[], None],
    respond: Callable[[bool, Record, Callable[[], None]], Record],
) -> None:
    used = False

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def reply(self, data: bytes, mime: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            )
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path == page and self.headers.get("Host") == host and active():
                self.reply(html, "text/html;charset=utf-8")
            else:
                self.send_error(403)

        def do_POST(self) -> None:
            nonlocal used
            if (
                self.headers.get("Host") != host
                or self.headers.get("Origin") != origin
                or self.headers.get("Sec-Fetch-Site") != "same-origin"
                or self.headers.get("Content-Type") != "application/json"
                or used
                or not active()
            ):
                self.send_error(403)
                return
            try:
                length = int(self.headers.get("Content-Length", 0))
                if not 0 < length <= 2048:
                    raise ValueError()
                body = json.loads(self.rfile.read(length))
                if (
                    not isinstance(body, dict)
                    or not isinstance(body.get("challenge"), str)
                    or not body["challenge"].isascii()
                    or not secrets.compare_digest(body["challenge"], challenge)
                    or not active()
                ):
                    raise ValueError()
            except ValueError:
                self.send_error(403)
                return
            if self.path not in (page + "/review", page + "/confirm"):
                self.send_error(403)
                return

            def consume() -> None:
                nonlocal used
                used = True

            try:
                data = respond(self.path == page + "/confirm", body, consume)
            except ValueError:
                self.send_error(403)
                return
            if used:
                close()
            self.reply(json.dumps({"data": data}).encode(), "application/json")

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        host = f"127.0.0.1:{server.server_port}"
        origin = "http://" + host
        server.timeout = 1
        Handler.timeout = 5
        present(origin)
        while not used and active():
            server.handle_request()
