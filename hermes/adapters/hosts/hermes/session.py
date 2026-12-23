"""Pin the session only after checking both the original and the service-confirmed destinations."""

from __future__ import annotations

import contextlib
from typing import TYPE_CHECKING, Any

from ....application.guarded_client import GuardedClient
from ....application.session import open_or_resume, resolve_destination
from ....assembly import local
from ....core.connection.sessions import session_id_for
from ....ports.client import DEFAULT_TIMEOUT_S, EverosError
from ....ports.memory import ControlBlockedError
from .connection_summary import pause_message, recording_notice, use_chinese
from .origin import HostOrigin

if TYPE_CHECKING:
    from .provider import NativeProvider


def _ensure_session(
    provider: NativeProvider,
    client: GuardedClient,
    host_session_id: str,
    *,
    mode: str | None = None,
    timeout: float = DEFAULT_TIMEOUT_S,
    expected_gen: int | None = None,
    deadline_monotonic: float | None = None,
    before_reply: bool = False,
    messages: list[dict[str, Any]] | None = None,
    read_only_recall: bool = False,
) -> tuple[str | None, str | None]:
    state = client.capture_state(host_session_id)
    with provider._lock:
        if expected_gen is not None and provider._cfg_gen != expected_gen:
            raise EverosError("Connection changed")
        known = host_session_id in provider._initial_project
        expected = provider._initial_project.get(host_session_id)
        resumed = host_session_id == provider._resumed_session
        offline_start = provider._offline_start
    try:
        expected, reason, allow_readonly_recall = resolve_destination(
            client,
            host_session_id,
            state,
            HostOrigin(
                provider._resolve_cwd,
                host_session_id,
                provider._hermes_home,
                before_reply,
                messages,
            ),
            resolve_anchors=local.resolve_anchors,
            known=known,
            expected=expected,
            resumed=resumed,
            offline_start=offline_start,
            timeout=timeout,
        )
        with provider._lock:
            if expected_gen is not None and provider._cfg_gen != expected_gen:
                raise EverosError("Connection changed")
            if allow_readonly_recall and read_only_recall and expected is not None:
                # Read-only projects allow automatic recall without opening a session or capturing turns.
                with contextlib.suppress(ControlBlockedError, OSError):
                    client.mark_readonly_history(require_active=True)
                provider._rebaseline_sessions.add(host_session_id)
                provider._opened_sessions.discard(host_session_id)
                return None, expected
            if reason:
                zh = use_chinese(provider._cfg.lang)
                if reason in ("outside", "read_only", "project_off"):
                    raise ControlBlockedError(pause_message(reason, zh=zh))
                raise ControlBlockedError(recording_notice(reason, zh=zh))
            if host_session_id in provider._opened_sessions:
                esid = provider._engine_session_ids.get(
                    host_session_id, session_id_for(host_session_id)
                )
                if (
                    provider._project_by_session.get(host_session_id) != expected
                    or esid != state["engine_id"]
                ):
                    raise ControlBlockedError("The cached session destination changed.")
                return esid, expected
            esid = provider._engine_session_ids.get(
                host_session_id, session_id_for(host_session_id)
            )
        esid, project_id, ever_rotated = open_or_resume(
            client,
            host_session_id,
            esid,
            expected,
            mode=mode,
            timeout=timeout,
            deadline_monotonic=deadline_monotonic,
        )
        with provider._lock:
            if expected_gen is None or provider._cfg_gen == expected_gen:
                prev_esid = provider._engine_session_ids.get(host_session_id)
                if prev_esid and prev_esid != esid:
                    provider._ledger_by_session.pop(host_session_id, None)
                    provider._before_by_session.pop(host_session_id, None)
                    provider._compactions_by_session.pop(host_session_id, None)
                provider._engine_session_ids[host_session_id] = esid
                provider._initial_project[host_session_id] = expected
                provider._opened_sessions.add(host_session_id)
                provider._project_by_session[host_session_id] = project_id
                if ever_rotated:
                    provider._rebaseline_sessions.add(host_session_id)
        return esid, project_id
    except (EverosError, ValueError, OSError):
        # Also protect a turn whose membership or checkout could not be verified.
        # The failed event may be retried by this process or a later one.
        with contextlib.suppress(ControlBlockedError, OSError):
            client.skip_blocked_history(require_active=True)
        with provider._lock:
            if expected_gen is None or provider._cfg_gen == expected_gen:
                provider._rebaseline_sessions.add(host_session_id)
                provider._pending_batch.pop(host_session_id, None)
                provider._before_by_session.pop(host_session_id, None)
                provider._opened_sessions.discard(host_session_id)
        raise
