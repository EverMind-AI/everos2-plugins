"""Fence every request and its result against concurrent privacy changes."""

from __future__ import annotations

import time
from typing import Any

from ..core.connection.sessions import belongs_to_session, session_id_for
from ..core.memory.guard import permits_request, prepare_batch
from ..core.memory.rotation import next_attempt
from ..core.project.destination import embedded_session
from ..core.tools.access import same_tool_context
from ..ports.memory import ControlBlockedError, PermissionLostError, SessionStore


class GuardedClient:
    """Fence every provider HTTP operation against the user's latest command."""

    def __init__(
        self,
        client: Any,
        controls: SessionStore,
        generation: int,
        *,
        require_upload: bool = True,
        expected_scope: dict[str, Any] | None = None,
    ) -> None:
        self._client = client
        self._controls = controls
        self._generation = generation
        self._require_upload = require_upload
        self._expected_scope = expected_scope
        self.url, self.key = client.url, client.key
        self._subject = controls.subject
        self.verified_owner = None

    def _permits(self, state: dict[str, Any]) -> bool:
        if self._require_upload:
            return permits_request(state, self._generation)
        if self._expected_scope is None:
            return False
        return same_tool_context(self._expected_scope, state)

    def capture_state(self, session_id: str) -> dict[str, Any]:
        state = self._controls.read()
        if self._controls.session_id != session_id or not self._permits(state):
            raise ControlBlockedError("Session privacy settings changed.")
        return state

    def pin_destination(
        self, project: str | None, *, recording_hashes: list[str] | None = None
    ) -> str | None:
        """Keep the first decision across restarts, even for a blocked turn."""
        with self._controls.locked() as state:
            if not permits_request(state, self._generation):
                raise ControlBlockedError("Session privacy settings changed.")
            if "initial_project" not in state:
                state["initial_project"] = project
                if recording_hashes is not None:
                    state["recording_hashes"] = recording_hashes
                self._controls.save(state)
            if (
                self._expected_scope is not None
                and "initial_project" not in self._expected_scope
            ):
                self._expected_scope["initial_project"] = state["initial_project"]
            return state["initial_project"]

    def confirm_original_project(self, project: str, hashes: list[str]) -> None:
        """Approve a previously unresolved checkout, never a saved personal turn."""
        with self._controls.locked() as state:
            if (
                not permits_request(state, self._generation)
                or state["destination"] != "auto"
                or state.get("initial_project") is not None
                or state.get("recording_hashes") != hashes
                or state.get("recording_pause") in ("paused", "unknown")
                or "project_id" in state
                or state["sent"]
                or state["pending"]
            ):
                raise ControlBlockedError("The original destination changed.")
            state.update(initial_project=project, rebaseline=True)
            state.pop("recording_hashes", None)
            state.pop("recording_pause", None)
            self._controls.save(state)

    def require_confirmed_target(self, project: str | None) -> None:
        """A fresh anchor match cannot establish an old session's destination."""
        with self._controls.locked() as state:
            if not permits_request(state, self._generation):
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

    def skip_blocked_history(self, *, require_active: bool = False) -> None:
        """Reject stale callbacks and protect denied turns across restarts and sync."""
        if require_active and not self._current():
            raise ControlBlockedError("Connection changed.")
        with self._controls.locked() as state:
            if not permits_request(state, self._generation):
                raise ControlBlockedError("Session privacy settings changed.")
            # connection_since is understood by both previous native versions
            # and the standalone history importer. Unlike resume_at it cannot
            # be cleared by the explicit user-only sync command.
            state.update(
                connection_since=max(
                    state.get("connection_since", 0), time.time() * 1000
                ),
                rebaseline=True,
                privacy_gen=self._generation + 1,
                pending={},
            )
            self._controls.save(state)

    def mark_readonly_history(self, *, require_active: bool = False) -> None:
        """Protect a read-only turn from future capture without invalidating in-flight recall."""
        if require_active and not self._current():
            raise ControlBlockedError("Connection changed.")
        with self._controls.locked() as state:
            if not permits_request(state, self._generation):
                raise ControlBlockedError("Session privacy settings changed.")
            state.update(
                connection_since=max(
                    state.get("connection_since", 0), time.time() * 1000
                ),
                rebaseline=True,
                pending={},
            )
            self._controls.save(state)

    def discard_pending(self, session_id: str, discarded: set[str]) -> None:
        """Remove receipts for messages the host no longer allows in this turn."""
        if not discarded:
            return
        with self._controls.network(), self._controls.locked() as state:
            if (
                not self._current()
                or not permits_request(state, self._generation)
                or state["engine_id"] != session_id
            ):
                raise ControlBlockedError("The original conversation changed.")
            for mid in discarded:
                key = state.get("aliases", {}).get(mid, mid)
                state["pending"].pop(key, None)
            self._controls.save(state)

    def _current(self) -> bool:
        return self._controls.current_connection() == self._controls.connection

    def _validate_session(
        self,
        state: dict[str, Any],
        session_id: str,
        project: str | None,
    ) -> None:
        """Only advance a verified replacement. A stale open must not undo it."""
        base = session_id_for(self._controls.session_id)
        if (
            not belongs_to_session(self._controls.session_id, session_id)
            or next_attempt(base, session_id) < next_attempt(base, state["engine_id"])
            or "project_id" in state
            and state["project_id"] != project
            or state["destination"] == "personal"
            and project is not None
            or state["destination"] == "project"
            and not project
            or state["destination"] == "auto"
            and ("initial_project" not in state or state["initial_project"] != project)
        ):
            raise ControlBlockedError("The requested session or destination changed.")

    def _remember_open(
        self,
        state: dict[str, Any],
        session_id: str,
        project: str | None,
        result: dict[str, Any],
    ) -> None:
        self._validate_session(state, session_id, project)
        if (
            not isinstance(result, dict)
            or result.get("id") != session_id
            or "project_id" not in result
            or result["project_id"] != project
            or self._subject
            and result.get("subject_id", self._subject) != self._subject
        ):
            raise ControlBlockedError(
                "The service did not confirm this session's destination."
            )
        if session_id != state["engine_id"]:
            # A replacement may receive new turns, never an ordinary replay
            # of the deleted conversation via the native sync command.
            state["deleted_at"] = max(state.get("deleted_at", 0), time.time() * 1000)
            state["sent"], state["pending"] = {}, {}
            state.pop("aliases", None)
            state.pop("history_reconciled", None)
            state["rebaseline"] = True
        state["engine_id"] = session_id
        state["project_id"] = project
        state["personal_confirmed"] = state["destination"] == "personal"
        state["opened"] = True
        self._controls.save(state)
        if self._expected_scope is not None:
            self._expected_scope["engine_id"] = session_id
            self._expected_scope["project_id"] = project
            self._expected_scope["personal_confirmed"] = (
                state["destination"] == "personal"
            )

    def confirm_existing(
        self, session_id: str, project: str | None, result: dict[str, Any]
    ) -> None:
        """Use an existing session after a conflict only on the same live binding."""
        with self._controls.locked() as state:
            if not self._current() or not permits_request(state, self._generation):
                raise ControlBlockedError("Session privacy settings changed.")
            self._remember_open(state, session_id, project, result)

    def _prepare(
        self,
        name: str,
        args: tuple[Any, ...],
        kwargs: dict[str, Any],
        state: dict[str, Any],
    ) -> None:
        if not self._current() or not self._permits(state):
            raise ControlBlockedError("Session privacy settings changed.")
        if name in ("search", "add_messages") and state.get("recording_pause"):
            raise ControlBlockedError("The original conversation is paused.")
        if name == "recording_check" and "recording_hashes" in state:
            kwargs["anchor_hashes"] = state["recording_hashes"]
        if name == "open_session":
            if state["destination"] == "personal":
                kwargs["anchors"] = []
                kwargs.pop("project_id", None)
            elif state["destination"] == "project":
                kwargs["project_id"] = state["project_id"]
                kwargs["anchors"] = []
            self._validate_session(
                state, kwargs["session_id"], kwargs.get("project_id")
            )
        if name == "search":
            if state["destination"] == "personal":
                kwargs.pop("project_id", None)
            read_only_search = kwargs.get("caller_session_id") is None and (
                (
                    state["destination"] == "auto"
                    and state.get("initial_project") is not None
                    and kwargs.get("project_id") == state["initial_project"]
                    and (
                        "project_id" not in state
                        or state["project_id"] == state["initial_project"]
                    )
                )
                or (
                    state["destination"] == "project"
                    and state.get("project_id") is not None
                    and kwargs.get("project_id") == state["project_id"]
                )
            )
            if not read_only_search and (
                kwargs.get("caller_session_id") != state["engine_id"]
                or "project_id" not in state
                or kwargs.get("project_id") != state["project_id"]
            ):
                raise ControlBlockedError("The session changed before recall.")
        if (
            name == "me"
            and kwargs.get("session_id")
            and not belongs_to_session(self._controls.session_id, kwargs["session_id"])
        ):
            raise ControlBlockedError("The requested conversation changed.")
        if name in ("get_session", "get_session_messages"):
            sid = args[0] if args else kwargs.get("session_id")
            if not belongs_to_session(self._controls.session_id, sid) or (
                name == "get_session_messages" and sid != state["engine_id"]
            ):
                raise ControlBlockedError("The requested conversation changed.")
        if name == "add_messages":
            if "project_id" not in state:
                raise ControlBlockedError("The session has not been confirmed.")
            self._validate_session(state, kwargs["session_id"], state["project_id"])
            if "project_id" in kwargs and kwargs["project_id"] != state["project_id"]:
                raise ControlBlockedError(
                    "The requested session or destination changed."
                )
            if state["project_id"] is not None:
                kwargs["project_id"] = state["project_id"]
            else:
                kwargs.pop("project_id", None)
            rows = prepare_batch(
                state, kwargs["session_id"], kwargs.get("messages", [])
            )
            kwargs["messages"] = rows
            if rows:
                state["off_sealed"] = False
                self._controls.save(state)

    def _finish(
        self,
        name: str,
        kwargs: dict[str, Any],
        result: Any,
        state: dict[str, Any],
    ) -> Any:
        same_connection = self._current()
        if (
            name == "add_messages"
            and same_connection
            and state["engine_id"] == kwargs["session_id"]
        ):
            if (
                not isinstance(result, dict)
                or result.get("session_id", kwargs["session_id"])
                != kwargs["session_id"]
                or result.get("ok", True) is not True
            ):
                raise ControlBlockedError("The service did not confirm this upload.")
            # An off command may have raced an acknowledged write. Keep the
            # receipt without permitting the rest of that batch to continue.
            for row in kwargs["messages"]:
                state["sent"][row["message_id"]] = row["timestamp"]
                state["pending"].pop(row["message_id"], None)
            self._controls.save(state)
        if not same_connection or not self._permits(state):
            raise ControlBlockedError(
                "Session privacy settings changed.", after_send=True
            )
        if name == "recording_check":
            if (
                state.get("recording_pause") == "pending_approval"
                and result != "paused"
            ):
                # Rejection of an invitation cannot turn the checkout personal.
                result = "pending_approval"
            if result == "paused":
                state.pop("recording_hashes", None)
            if result is None:
                state.pop("recording_pause", None)
            else:
                state["recording_pause"] = result
            self._controls.save(state)
        if name == "open_session":
            self._remember_open(
                state, kwargs["session_id"], kwargs.get("project_id"), result
            )
        if name == "get_session" and (
            self._subject
            and result.get("subject_id", self._subject) != self._subject
            or "project_id" not in result
            or "project_id" in state
            and result["project_id"] != state["project_id"]
            or state["destination"] == "personal"
            and result["project_id"] is not None
        ):
            raise ControlBlockedError("Session destination changed.")
        if name == "me" and kwargs.get("session_id") and isinstance(result, dict):
            want_sid = session_id_for(kwargs["session_id"])
            _, sess = embedded_session(result, want_sid)
            if sess is not None and (
                "project_id" in state
                and sess["project_id"] != state["project_id"]
                or state["destination"] == "personal"
                and sess["project_id"] is not None
            ):
                raise ControlBlockedError("Session destination changed.")
        return result

    def __getattr__(self, name: str) -> Any:
        method = getattr(self._client, name)
        if not callable(method):
            return method

        def guarded(*args: Any, **kwargs: Any) -> Any:
            with self._controls.network():
                if not self._current():
                    raise ControlBlockedError("Connection changed.")
                with self._controls.locked() as state:
                    self._prepare(name, args, kwargs, state)
                    if name == "recording_check" and "recording_hashes" not in state:
                        return state.get("recording_pause")
                    if (
                        name == "add_messages"
                        and not kwargs["messages"]
                        and not kwargs.get("end_of_session")
                    ):
                        return {"accepted": 0}
                try:
                    result = method(*args, **kwargs)
                except PermissionLostError:
                    # Access can be revoked after the preflight but before
                    # search or append. Never replay that turn after recovery.
                    if (
                        name == "search"
                        or name == "add_messages"
                        and kwargs["messages"]
                    ):
                        self.skip_blocked_history(require_active=True)
                    raise
                if name in ("me", "identity"):
                    subject = (result.get("subject") or {}).get("id")
                    if (
                        self._subject
                        and subject != self._subject
                        or self._controls.space_id
                        and result.get("space_id") != self._controls.space_id
                    ):
                        raise ControlBlockedError(
                            "EverOS identity changed. Check the current account."
                        )
                    self._subject = subject
                    if subject and not result.get("management"):
                        self.verified_owner = (subject, result.get("space_id"))
                if not self._current():
                    raise ControlBlockedError("Connection changed.", after_send=True)
                with self._controls.locked() as current:
                    return self._finish(name, kwargs, result, current)

        return guarded
