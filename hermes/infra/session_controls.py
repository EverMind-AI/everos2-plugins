"""Per-session privacy controls, migration, process locks and atomic storage."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import tempfile
import time
from typing import Any

from ..core.connection.session_binding import (
    _identity,
    connection_key,
    reconcile_session,
)
from ..core.connection.sessions import belongs_to_session, session_id_for
from ..core.memory.guard import pending_receipts
from ..core.project.anchors import valid_anchor_hashes
from ..ports.client import AGENT_NAME, ClientConfig
from ..ports.memory import ControlBlockedError
from .config import inspect_client_config


class SessionControls:
    """A single host session's settings, independent of provider lifetime."""

    def __init__(self, config: ClientConfig, session_id: str) -> None:
        if not isinstance(session_id, str) or not session_id.strip():
            raise ControlBlockedError("EverOS: the host did not identify this session.")
        self.session_id = session_id
        self.connection = connection_key(config)
        self.identity = _identity(config)
        self.subject = config.subject
        self.space_id = config.space_id
        base = (config.global_file or config.client_config).parent
        filename = hashlib.sha256(session_id.encode()).hexdigest() + ".json"
        current = base / "hermes-session-state" / filename
        previous = base / "assistants" / AGENT_NAME / "hermes-session-state" / filename
        # Old installations can leave an unrelated state directory behind.
        # Check the actual conversation before choosing its single authority.
        self.path = (
            previous
            if previous.exists() or (previous.parent.exists() and not current.exists())
            else current
        )
        self._alternate = current if self.path == previous else previous

    def has_snapshot(self) -> bool:
        return self.path.exists()

    def current_connection(self) -> str:
        """Recheck the selected target without migrating profiles under a session lock."""
        current = inspect_client_config()
        if (
            current.profile_error
            or current.needs_approval
            or current.subject != self.subject
            or current.space_id != self.space_id
        ):
            return ""
        return connection_key(current)

    def default(self) -> dict[str, Any]:
        return {
            "version": 1,
            "upload": True,
            "privacy_gen": 0,
            "destination": "auto",
            "connection": self.connection,
            "identity": self.identity,
            "engine_id": session_id_for(self.session_id),
            "sent": {},
            "pending": {},
        }

    def _parse_and_reconcile(self, *, persist: bool) -> tuple[dict[str, Any], bool]:
        """Load and validate session state; when persist=False, never save or mutate disk."""
        try:
            state = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return self.default(), True
        except (OSError, ValueError) as error:
            raise ControlBlockedError(
                "EverOS: session state is unreadable; run /everos:off or /everos:on to reset it."
            ) from error
        if not (
            isinstance(state, dict)
            and type(state.get("version")) is int
            and state.get("version") == 1
            and type(state.get("upload")) is bool
            and type(state.get("privacy_gen")) is int
            and state["privacy_gen"] >= 0
            and state.get("destination") in ("auto", "personal", "project")
            and (state["destination"] != "project" or state.get("project_id"))
            and (
                "recording_hashes" not in state
                or valid_anchor_hashes(state["recording_hashes"])
            )
            and (
                "recording_pause" not in state
                or state["recording_pause"] in ("paused", "unknown")
                or (
                    state["recording_pause"]
                    in ("upgrade", "unverified", "pending_approval")
                    and "recording_hashes" in state
                )
            )
            and all(
                state.get(key) is None
                or (isinstance(state[key], str) and state[key].strip())
                for key in ("initial_project", "project_id")
            )
            and isinstance(state.get("sent"), dict)
            and isinstance(state.get("pending"), dict)
            and all(
                isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest)
                for digest in (state.get("connection"), state.get("identity"))
                if digest is not None
            )
            and state.get("connection") is not None
            and isinstance(state.get("target_paused", False), bool)
            and isinstance(state.get("opened", False), bool)
            and belongs_to_session(self.session_id, state.get("engine_id"))
            and isinstance(state.get("aliases", {}), dict)
            and all(
                type(state[k]) in (int, float) and 0 < state[k] < 253402300800000
                for k in ("resume_at", "connection_since", "deleted_at")
                if k in state
            )
        ):
            raise ControlBlockedError(
                "EverOS: session state is unreadable; run /everos:off or /everos:on to reset it."
            )
        reconciled = reconcile_session(state, self.default(), now_ms=time.time() * 1000)
        reconciled["pending"] = pending_receipts(reconciled["pending"])
        if persist and reconciled != state:
            self.save(reconciled)
        return reconciled, False

    def _read(self) -> dict[str, Any]:
        reconciled, _ = self._parse_and_reconcile(persist=True)
        return reconciled

    def inspect(self) -> dict[str, Any] | None:
        """Pure read-only snapshot of an existing state file without locks or disk writes."""
        if self._alternate.exists():
            raise ControlBlockedError(
                "EverOS: this conversation has conflicting state. Check the original installation before resuming."
            )
        reconciled, missing = self._parse_and_reconcile(persist=False)
        return None if missing else reconciled

    def save(self, state: dict[str, Any]) -> None:
        if state.get("pending"):
            state = {**state, "pending": pending_receipts(state["pending"])}
        fd, name = tempfile.mkstemp(prefix=".state-", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w") as output:
                json.dump(state, output, separators=(",", ":"), ensure_ascii=False)
                output.flush()
                os.fsync(output.fileno())
            os.replace(name, self.path)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(name)

    @contextlib.contextmanager
    def _file_lock(self, suffix: str):
        if os.name == "nt":
            import msvcrt
        else:
            import fcntl

        self.path.parent.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path.parent.mkdir(exist_ok=True, mode=0o700)
        fd = os.open(self.path.with_suffix(suffix), os.O_CREAT | os.O_RDWR, 0o600)
        acquired = False
        try:
            deadline = time.monotonic() + 30
            while True:
                try:
                    if os.name == "nt":
                        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    else:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                    break
                except (BlockingIOError, PermissionError):
                    if time.monotonic() >= deadline:
                        raise ControlBlockedError(
                            "EverOS: session state is busy; retry the command."
                        ) from None
                    time.sleep(0.005)
            yield
        finally:
            try:
                if acquired:
                    if os.name == "nt":
                        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    @contextlib.contextmanager
    def network(self):
        with self._file_lock(".request.lock"):
            yield

    @contextlib.contextmanager
    def locked(self, *, repair: bool = False):
        with self._file_lock(".lock"):
            if self._alternate.exists():
                raise ControlBlockedError(
                    "EverOS: this conversation has conflicting state. Check the original installation before resuming."
                )
            try:
                state = self._read()
            except ControlBlockedError:
                if not repair:
                    raise
                state = self.default()
                state["upload"] = False
                state["privacy_gen"] = time.time_ns()
                state["await_next"] = True
            yield state

    def inherit(self, parent: SessionControls) -> None:
        """Carry only privacy decisions to a fresh compression segment."""
        try:
            previous = parent.read()
        except (ControlBlockedError, OSError):
            previous = {
                "upload": False,
                "privacy_gen": time.time_ns(),
                "destination": "personal",
                "initial_project": None,
                "await_next": True,
            }
        with self.locked() as state:
            if self.path.exists():
                return
            for key in (
                "upload",
                "destination",
                "project_id",
                "initial_project",
                "recording_hashes",
                "recording_pause",
                "rebaseline",
                "resume_at",
                "connection_since",
                "deleted_at",
                "await_next",
                "target_paused",
                "identity",
                "connection",
            ):
                if key in previous:
                    state[key] = previous[key]
            state["privacy_gen"] = previous["privacy_gen"] + 1
            state["privacy_parent"] = parent.session_id
            self.save(state)

    def read(self) -> dict[str, Any]:
        with self.locked() as state:
            return state

    def permits(self, generation: int | None = None) -> bool:
        try:
            state = self.read()
            return (
                state["upload"]
                and not state.get("target_paused")
                and (generation is None or state["privacy_gen"] == generation)
            )
        except (ControlBlockedError, OSError):
            return False
