"""Keep one pending project change in the originating plugin process."""

from __future__ import annotations

import secrets
import threading
import time
from collections.abc import Callable
from pathlib import Path

from ....assembly import local
from ....ports.service import Record

_PAGE = "/plugins/workspace"
_LOCK = threading.Lock()
_PENDING: dict[str, str] = {}


class WorkspaceReview:
    def __init__(self, current: Callable[[], bool]) -> None:
        self._current = current
        self.url: str | None = None

    def present(self, details: str, action: str, apply: Callable[[], bool]) -> bool:
        """No disk state, no remote listener and no browser-supplied arguments."""
        challenge = secrets.token_hex(32)
        question = f"{action}\n{details}"
        ready = threading.Event()
        deadline = time.monotonic() + 120
        with _LOCK:
            _PENDING[question] = challenge

        def clear() -> None:
            with _LOCK:
                if _PENDING.get(question) == challenge:
                    del _PENDING[question]

        def active() -> bool:
            with _LOCK:
                valid = _PENDING.get(question) == challenge
            try:
                return valid and time.monotonic() < deadline and self._current()
            except Exception:
                return False

        def present(origin: str) -> None:
            if active():
                self.url = f"{origin}{_PAGE}#pair=hermes.{challenge}"
            ready.set()

        def respond(confirm: bool, body: Record, consume: Callable[[], None]) -> Record:
            if not confirm:
                return {
                    "question": question,
                    "label": action,
                    "choices": ["Apply this change", "Cancel"],
                }
            if set(body) != {"accept", "challenge"} or type(body["accept"]) is not bool:
                raise ValueError("Invalid choice")
            consume()
            if not body["accept"]:
                return {"status": "cancelled"}
            if not active():
                return {"status": "changed"}
            try:
                return {"status": "applied" if apply() else "unverified"}
            except Exception:
                return {"status": "unverified"}

        def serve() -> None:
            try:
                html = (
                    Path(__file__).resolve().parents[3] / "workspace.html"
                ).read_bytes()
                local.serve_review(
                    _PAGE,
                    html,
                    challenge,
                    active=active,
                    present=present,
                    close=clear,
                    respond=respond,
                )
            except OSError:
                # Unavailable loopback or interrupted installation. No fallback write.
                self.url = None
            finally:
                clear()
                ready.set()

        threading.Thread(target=serve, daemon=True).start()
        if not ready.wait(3) or not self.url:
            clear()
            return False
        return True
