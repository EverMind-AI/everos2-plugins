"""Durable, user-command-only session controls and request-level privacy fencing.

The slash-command instance and the active memory provider need not be the same
object or process. A file lock covers each request and its state check; an off
command acknowledges only after any already-started request has finished.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any

from .client import (
    ClientConfig,
    EverosError,
    load_client_config,
    session_id_for,
    valid_anchor_hashes,
)


class ControlBlockedError(EverosError):
    """A persisted privacy decision prevents this request."""


def connection_key(config: ClientConfig) -> str:
    return hashlib.sha256(
        json.dumps([config.url, config.key], separators=(",", ":")).encode()
    ).hexdigest()


class SessionControls:
    """A single host session's settings, independent of provider lifetime."""

    def __init__(self, config: ClientConfig, session_id: str) -> None:
        if not isinstance(session_id, str) or not session_id.strip():
            raise ControlBlockedError("EverOS: the host did not identify this session.")
        self.session_id = session_id
        self.connection = connection_key(config)
        base = (config.global_file or config.client_config).parent
        root = base / "hermes-session-state"
        # Migration must not reactivate a session the user already paused.
        previous = base / "assistants" / "hermes" / "hermes-session-state"
        if previous.exists():
            root = previous
        self.path = root / (hashlib.sha256(session_id.encode()).hexdigest() + ".json")

    def default(self) -> dict[str, Any]:
        return {
            "version": 1,
            "upload": True,
            "privacy_gen": 0,
            "destination": "auto",
            "connection": self.connection,
            "engine_id": session_id_for(self.session_id),
            "sent": {},
            "pending": {},
        }

    def _read(self) -> dict[str, Any]:
        try:
            state = json.loads(self.path.read_text())
        except FileNotFoundError:
            return self.default()
        except (OSError, ValueError) as error:
            raise ControlBlockedError(
                "EverOS: session state is unreadable; run /everos:off or /everos:on to reset it."
            ) from error
        if not (
            isinstance(state, dict)
            and state.get("version") == 1
            and type(state.get("upload")) is bool
            and type(state.get("privacy_gen")) is int
            and state["privacy_gen"] >= 0
            and state.get("destination") in {"auto", "personal", "project"}
            and (
                "recording_hashes" not in state
                or valid_anchor_hashes(state["recording_hashes"])
            )
            and (
                "recording_pause" not in state
                or state["recording_pause"] in ("paused", "unknown")
                or (
                    state["recording_pause"] in ("upgrade", "unverified")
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
            and isinstance(state.get("connection"), str)
            and isinstance(state.get("engine_id"), str)
            and isinstance(state.get("aliases", {}), dict)
            and all(
                type(state[k]) in (int, float) and 0 < state[k] < 253402300800000
                for k in ("resume_at", "connection_since")
                if k in state
            )
        ):
            raise ControlBlockedError(
                "EverOS: session state is unreadable; run /everos:off or /everos:on to reset it."
            )
        if state["connection"] != self.connection:
            state = {
                **self.default(),
                "upload": state["upload"],
                "privacy_gen": state["privacy_gen"] + 1,
                "destination": "personal"
                if state["destination"] == "personal"
                else "auto",
                "await_next": True,
                "connection_since": time.time() * 1000,
            }
            # Keep a stable lower bound even if this first read is a status check.
            self.save(state)
        elif (
            state["destination"] == "auto"
            and "project_id" in state
            and "initial_project" not in state
        ):
            # Legacy Hermes only stored project_id after a successful session
            # open. A confirmed personal destination (null) differs from absence.
            state["initial_project"] = state["project_id"]
            # The old version did not persist which turns it had declined.
            state["rebaseline"] = True
        return state

    def save(self, state: dict[str, Any]) -> None:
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
                "await_next",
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
            return state["upload"] and (
                generation is None or state["privacy_gen"] == generation
            )
        except (ControlBlockedError, OSError):
            return False


class GuardedClient:
    """Fence every provider HTTP operation against the user's latest command."""

    def __init__(self, client: Any, controls: SessionControls, generation: int) -> None:
        self._client = client
        self._controls = controls
        self._generation = generation
        self.url, self.key = client.url, client.key

    def capture_state(self, session_id: str) -> dict[str, Any]:
        state = self._controls.read()
        if (
            self._controls.session_id != session_id
            or not state["upload"]
            or state["privacy_gen"] != self._generation
        ):
            raise ControlBlockedError("Session privacy settings changed.")
        return state

    def pin_destination(
        self, project: str | None, *, recording_hashes: list[str] | None = None
    ) -> str | None:
        """Keep the first decision across restarts, even for a blocked turn."""
        with self._controls.locked() as state:
            if not state["upload"] or state["privacy_gen"] != self._generation:
                raise ControlBlockedError("Session privacy settings changed.")
            if "initial_project" not in state:
                state["initial_project"] = project
                if recording_hashes is not None:
                    state["recording_hashes"] = recording_hashes
                self._controls.save(state)
            return state["initial_project"]

    def require_confirmed_target(self, project: str | None) -> None:
        """A fresh anchor match cannot establish an old session's destination."""
        with self._controls.locked() as state:
            if not state["upload"] or state["privacy_gen"] != self._generation:
                raise ControlBlockedError("Session privacy settings changed.")
            if state["destination"] != "auto":
                return
            # Only a confirmed open saved project_id. An initial_project guessed
            # on this turn is not proof, even when its value is None.
            if "project_id" in state and state["project_id"] == project:
                return
            state["recording_pause"] = "unknown"
            state.pop("recording_hashes", None)
            self._controls.save(state)
            raise ControlBlockedError("Cannot verify the original session destination.")

    def skip_blocked_history(self) -> None:
        """A later process must not replay a turn refused by this one."""
        with self._controls.locked() as state:
            if not state["upload"] or state["privacy_gen"] != self._generation:
                raise ControlBlockedError("Session privacy settings changed.")
            if state["destination"] == "auto" and not state.get("rebaseline"):
                state["rebaseline"] = True
                self._controls.save(state)

    def __getattr__(self, name: str):
        method = getattr(self._client, name)
        if not callable(method):
            return method

        def guarded(*args, **kwargs):
            with self._controls.network():
                with self._controls.locked() as state:
                    if (
                        connection_key(load_client_config())
                        != self._controls.connection
                    ):
                        raise ControlBlockedError(
                            "EverOS: request cancelled because the connection changed."
                        )
                    if not state["upload"] or state["privacy_gen"] != self._generation:
                        raise ControlBlockedError(
                            "EverOS: request cancelled because this session's privacy settings changed."
                        )
                    if name == "recording_check":
                        # The first requester may have finished while we waited.
                        if "recording_hashes" not in state:
                            return state.get("recording_pause")
                        kwargs["anchor_hashes"] = state["recording_hashes"]
                    if name == "open_session":
                        if state["destination"] == "personal":
                            kwargs["anchors"] = []
                            kwargs.pop("project_id", None)
                        elif state["destination"] == "project":
                            kwargs["project_id"] = state["project_id"]
                            kwargs["anchors"] = []
                    if name == "search" and state["destination"] == "personal":
                        kwargs.pop("project_id", None)
                    if name == "add_messages":
                        if kwargs.get("session_id") != state["engine_id"]:
                            state["engine_id"] = kwargs["session_id"]
                            state["sent"], state["pending"] = {}, {}
                            state.pop("aliases", None)
                            state.pop("history_reconciled", None)
                        rows = []
                        for row in kwargs.get("messages", []):
                            mid = state.get("aliases", {}).get(
                                row["message_id"], row["message_id"]
                            )
                            row = {**row, "message_id": mid}
                            if mid in state["sent"]:
                                continue
                            previous = state["pending"].get(mid)
                            rows.append(previous if isinstance(previous, dict) else row)
                            state["pending"][mid] = rows[-1]
                        kwargs["messages"] = rows
                        if rows:
                            state["off_sealed"] = False
                        self._controls.save(state)
                        if not rows and not kwargs.get("end_of_session"):
                            return {"accepted": 0}
                result = method(*args, **kwargs)
                with self._controls.locked() as current:
                    same_connection = (
                        connection_key(load_client_config())
                        == self._controls.connection
                    )
                    if (
                        name == "add_messages"
                        and same_connection
                        and current["engine_id"] == kwargs["session_id"]
                    ):
                        for row in kwargs["messages"]:
                            current["sent"][row["message_id"]] = row["timestamp"]
                            current["pending"].pop(row["message_id"], None)
                        self._controls.save(current)
                    if (
                        not same_connection
                        or not current["upload"]
                        or current["privacy_gen"] != self._generation
                    ):
                        raise ControlBlockedError(
                            "EverOS: request completed after privacy settings changed; no further requests will run."
                        )
                    if name == "recording_check":
                        # Retry failures only with the original anchors. A definite
                        # denial stays with this session and its continuations.
                        if result in (None, "paused"):
                            current.pop("recording_hashes", None)
                        if result is None:
                            current.pop("recording_pause", None)
                        else:
                            current["recording_pause"] = result
                        self._controls.save(current)
                    if name in {"open_session", "get_session"}:
                        if "project_id" not in result:
                            raise ControlBlockedError(
                                "EverOS: the engine did not confirm this session's destination."
                            )
                        project = result.get("project_id")
                        if current["destination"] == "personal" and project is not None:
                            raise ControlBlockedError(
                                "EverOS: the engine did not confirm a personal destination."
                            )
                        if (
                            current["destination"] == "project"
                            and project != current["project_id"]
                        ):
                            raise ControlBlockedError(
                                "EverOS: the engine did not confirm the selected project."
                            )
                    if name == "open_session":
                        opened_id = result.get("id") or kwargs["session_id"]
                        if opened_id != current["engine_id"]:
                            current["sent"], current["pending"] = {}, {}
                            current.pop("aliases", None)
                            current.pop("history_reconciled", None)
                            current["rebaseline"] = True
                        current["engine_id"] = opened_id
                        current["project_id"] = project
                        current["personal_confirmed"] = (
                            current["destination"] == "personal" and project is None
                        )
                        self._controls.save(current)
                return result

        return guarded


def read_host_history(session_id: str, hermes_home: str = "") -> list[dict[str, Any]]:
    """Read Hermes' own durable transcript, including compacted display history."""
    from hermes_state import SessionDB

    db = SessionDB(
        Path(hermes_home) / "state.db" if hermes_home else None, read_only=True
    )
    try:
        if db.get_session(session_id) is None:
            raise ControlBlockedError(
                "EverOS: this session is not present in Hermes' local history; nothing was synced."
            )
        return db.get_messages_as_conversation(
            session_id,
            include_ancestors=True,
            include_compacted=True,
            include_row_ids=True,
        )
    finally:
        db.close()


def read_host_compression_ancestors(
    session_id: str, hermes_home: str = ""
) -> list[str]:
    """Follow only Hermes' verified compression edges, never branch/reset/delegate edges."""
    try:
        from hermes_state import SessionDB
    except ImportError:
        # Standalone plugin contract tests do not load the host SDK.
        return []
    db = SessionDB(
        Path(hermes_home) / "state.db" if hermes_home else None, read_only=True
    )
    try:
        ancestors = []
        seen = {session_id}
        child = db.get_session(session_id)
        while child and child.get("parent_session_id"):
            parent_id = child["parent_session_id"]
            if parent_id in seen:
                raise ControlBlockedError("Hermes returned a cyclic session lineage")
            raw = child.get("model_config")
            config = json.loads(raw) if isinstance(raw, str) and raw else (raw or {})
            if not isinstance(config, dict):
                raise ControlBlockedError(
                    "Hermes returned an unreadable session lineage"
                )
            if child.get("source") == "tool" or any(
                config.get(key) == parent_id
                for key in ("_branched_from", "_delegate_from", "_reset_from")
            ):
                break
            parent = db.get_session(parent_id)
            if parent is None or parent.get("end_reason") != "compression":
                break
            ancestors.append(parent_id)
            seen.add(parent_id)
            child = parent
        return ancestors
    finally:
        db.close()
