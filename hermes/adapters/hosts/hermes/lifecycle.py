"""Handle startup, compression, switching and delegation with the provider's original lock and caches."""

from __future__ import annotations

import contextlib
import hashlib
import logging
import os
from typing import TYPE_CHECKING, Any

from ....application.controls import inherit_session
from ....assembly import local, service
from ....core.connection.sessions import session_id_for
from ....core.memory.capture import history_boundary
from ....ports.client import AGENT_NAME
from ....ports.memory import ControlBlockedError
from .consolidation import maybe_consolidate
from .runtime import _is_hermes_install_dir, _runtime_session_cwd
from .transcript import (
    _host_has_earlier_turn,
    _now_ms,
    _redact_invite_codes,
    _stable_id,
    _truncate_middle,
)

if TYPE_CHECKING:
    from .provider import NativeProvider


logger = logging.getLogger(__name__)


def _resolve_cwd(provider: NativeProvider) -> str | None:
    live = _runtime_session_cwd()
    if live:
        return live
    if provider._ctx_session_cwd is not None:
        try:
            val = str(provider._ctx_session_cwd() or "").strip()
            if val:
                return val
        except Exception:
            pass
    with provider._lock:
        saved = provider._cwd
    if saved:
        return saved
    try:
        proc_cwd = os.getcwd()
    except OSError:
        return None
    # Never anchor a user session to the Hermes install tree when no cwd was declared.
    if _is_hermes_install_dir(proc_cwd):
        return None
    return proc_cwd


def initialize(provider: NativeProvider, session_id: str, **kwargs: Any) -> None:
    sid = str(session_id or "hermes-session")
    ctx = str(kwargs.get("agent_context") or "primary").lower()
    if ctx == "primary" and str(kwargs.get("reason") or "").lower() != "compression":
        provider._resume_session(sid)
    raw_cwd = kwargs.get("cwd")
    raw_ws = kwargs.get("agent_workspace")
    if isinstance(raw_cwd, str) and raw_cwd.strip():
        resolved_cwd = raw_cwd.strip()
    elif isinstance(raw_ws, str) and raw_ws.strip() and os.path.isdir(raw_ws):
        resolved_cwd = raw_ws.strip()
    else:
        live = _runtime_session_cwd()
        if live:
            resolved_cwd = live
        else:
            try:
                proc_cwd = os.getcwd()
                resolved_cwd = "" if _is_hermes_install_dir(proc_cwd) else proc_cwd
            except OSError:
                resolved_cwd = ""
    cfg = (
        local.profiles.load_client_config()
        if ctx == "primary"
        else local.profiles.inspect_client_config()
    )
    hermes_home = str(kwargs.get("hermes_home") or "")
    offline_start = None
    if (
        ctx == "primary"
        and not cfg.connected
        and not kwargs.get("resumed")
        and resolved_cwd
    ):
        # A first connection made during a fresh offline conversation
        # already discards all pre-join turns. Never infer this on restart.
        try:
            if not _host_has_earlier_turn(sid, hermes_home, before_reply=True):
                offline_start = (sid, resolved_cwd)
        except Exception as err:
            logger.debug(
                "[everos] could not confirm a fresh offline session (%s)",
                type(err).__name__,
            )
    raw_parent = kwargs.get("parent_session_id") or kwargs.get("delegate_from")
    parent_sid = raw_parent.strip() if isinstance(raw_parent, str) else ""
    with provider._lock:
        provider._session_id = sid
        provider._hermes_home = hermes_home
        provider._offline_start = offline_start
        provider._cwd = resolved_cwd
        provider._primary = ctx == "primary"
        provider._ui_locale = next(
            (kwargs[k] for k in ("uiLanguage", "ui_language", "uiLocale", "ui_locale", "locale")
             if isinstance(kwargs.get(k), str) and kwargs[k].strip()),
            None,
        )
        provider._parent_session_id = parent_sid if ctx != "primary" else ""
        provider._cfg = cfg
        if cfg.binding != provider._cfg_sig:
            provider._reset_session_caches_locked()
        provider._cfg_sig = cfg.binding
        provider._resumed_session = sid if kwargs.get("resumed") else ""
        if kwargs.get("resumed"):
            # Always rebaseline on resume: TUI/Desktop persist the newly submitted prompt
            # before building the agent (so message_count can include it), while CLI does not.
            provider._rebaseline_sessions.add(sid)
        cfg_now = provider._cfg
        primary_now = provider._primary
    if (
        primary_now
        and cfg_now is not None
        and cfg_now.connected
        and provider._controls(sid, cfg_now).permits()
    ):
        assert cfg_now.url is not None and cfg_now.key is not None
        try:
            _, idle_client = provider._client()
            if idle_client is not None:
                maybe_consolidate(idle_client, cfg_now, mode="idle")
        except Exception as err:
            logger.debug(
                "[everos] initialize idle consolidation check failed (%s)",
                type(err).__name__,
            )


def _seal(
    provider: NativeProvider,
    sid: str,
    *,
    ending: bool,
    drain: bool = True,
    compaction_msg: dict[str, Any] | None = None,
) -> None:
    if drain:
        provider._drain_pending()
    # Refresh credentials before reading session state so an external
    # client.json switch clears stale destination records first.
    cfg, client, gen = provider._client_with_gen(session_id=sid)
    if client is None:
        return
    with provider._lock:
        if provider._cfg_gen != gen:
            return
        wrote = sid in provider._wrote_sessions
        project_id = provider._project_by_session.get(sid)
        esid = provider._engine_session_ids.get(sid, session_id_for(sid))
    if not wrote:
        return
    try:
        state = client.capture_state(sid)
        if state["engine_id"] != esid or state.get("project_id") != project_id:
            return
        client.add_messages(
            session_id=esid,
            messages=[compaction_msg] if compaction_msg is not None else [],
            project_id=project_id,
            end_of_session=True,
        )
        with provider._lock:
            if provider._cfg_gen == gen:
                provider._wrote_sessions.discard(sid)
    except Exception as err:
        logger.debug("[everos] seal failed (ignored) (%s)", type(err).__name__)
    if ending and project_id and cfg.memory != "agent_memory":
        with contextlib.suppress(Exception):
            client.end_activity(project_id, esid)


def on_pre_compress(provider: NativeProvider, messages: list[dict[str, Any]]) -> str:
    with provider._lock:
        sid = provider._session_id
        primary = provider._primary
        compaction_msg: dict[str, Any] | None = None
        if sid:
            provider._rebaseline_sessions.add(sid)
            provider._before_by_session[sid] = []
            ledger = provider._ledger_by_session.get(sid)
            if ledger is not None:
                ledger.clear()
            cmp_seq = provider._compactions_by_session.get(sid, 0) + 1
            provider._compactions_by_session[sid] = cmp_seq
            if sid in provider._wrote_sessions:
                esid = provider._engine_session_ids.get(sid, session_id_for(sid))
                compaction_msg = {
                    "message_id": _stable_id(
                        "cmp", f"{esid}:cmp:{cmp_seq}:{len(messages)}"
                    ),
                    "role": "compaction",
                    "sender_id": "system",
                    "content": "",
                    "timestamp": _now_ms(),
                }
    if primary and sid:
        # Inline compression hook: write compaction boundary + seal in background thread.
        provider._track_thread(
            lambda: provider._seal(
                sid, ending=False, drain=False, compaction_msg=compaction_msg
            ),
            name="everos-pre-compress",
        )
    return ""


def on_session_end(provider: NativeProvider, messages: list[dict[str, Any]]) -> None:
    with provider._lock:
        if not provider._primary or not provider._session_id:
            return
    # Drain in-flight background writes first, then refresh credentials so an
    # external client.json switch cancels any uncommitted flush meant for the old engine.
    provider._drain_pending()
    _, client, gen = provider._client_with_gen()
    with provider._lock:
        if provider._cfg_gen != gen:
            return
        sid = provider._session_id
        primary = provider._primary
        has_pending = sid in provider._pending_batch
    if not primary or not sid or client is None:
        return
    if has_pending and isinstance(messages, list) and messages:
        # Last-chance flush ONLY for a genuinely failed/uncommitted turn;
        # carry the observed credential generation so a mid-flush switch aborts.
        provider.sync_turn("", "", session_id=sid, messages=messages, _expected_gen=gen)
    provider._seal(sid, ending=True, drain=False)


def on_session_switch(
    provider: NativeProvider,
    new_session_id: str,
    *,
    parent_session_id: str = "",
    reset: bool = False,
    rewound: bool = False,
    **kwargs: Any,
) -> None:
    with provider._lock:
        old_sid = provider._session_id
        primary = provider._primary
    target_sid = str(new_session_id or old_sid)
    reason = str(kwargs.get("reason") or "").lower()
    switched_id = bool(old_sid and target_sid != old_sid)

    if primary and old_sid and (reset or switched_id):
        provider._seal(old_sid, ending=True)
    if (
        primary
        and reason != "compression"
        and not rewound
        and (switched_id or reset or kwargs.get("resumed"))
    ):
        provider._resume_session(target_sid)

    if (
        primary
        and reason == "compression"
        and target_sid
        and target_sid != (parent_session_id or old_sid)
    ):
        cfg = local.profiles.load_client_config()
        inherit_session(
            local,
            cfg,
            target_sid,
            provider._controls(parent_session_id or old_sid, cfg),
        )

    with provider._lock:
        provider._session_id = target_sid
        if reset and old_sid:
            provider._synced_counts.pop(old_sid, None)
            provider._synced_prefix_fps.pop(old_sid, None)
            provider._pending_batch.pop(old_sid, None)
            provider._transcript_epochs.pop(old_sid, None)
            provider._content_only_seq.pop(old_sid, None)
            provider._rebaseline_sessions.discard(old_sid)
            provider._before_by_session.pop(old_sid, None)
            provider._ledger_by_session.pop(old_sid, None)
            provider._compactions_by_session.pop(old_sid, None)
        if rewound or reason == "compression":
            provider._transcript_epochs[target_sid] = (
                provider._transcript_epochs.get(target_sid, 0) + 1
            )
            provider._pending_batch.pop(target_sid, None)
            provider._rebaseline_sessions.add(target_sid)
            if reason == "compression":
                provider._before_by_session[target_sid] = []
                ledger = provider._ledger_by_session.get(target_sid)
                if ledger is not None:
                    ledger.clear()
        elif switched_id and target_sid not in provider._synced_counts:
            # Resumed / branched into another session id: slice from current turn boundary
            # rather than re-uploading the entire historical transcript.
            provider._rebaseline_sessions.add(target_sid)


def on_delegation(
    provider: NativeProvider,
    task: str,
    result: str,
    *,
    child_session_id: str = "",
    **kwargs: Any,
) -> None:
    with provider._lock:
        if not provider._primary or not provider._session_id:
            return
        sid = provider._session_id
        provider._delegation_seq += 1
        dseq = provider._delegation_seq
    if sid == "hermes-session" or service.includes_credential([task, result]):
        return
    _, client, gen = provider._client_with_gen(session_id=sid)
    if client is None:
        return
    try:
        if history_boundary(client.capture_state(sid), explicit=False):
            # A delegation event has no trusted timestamp for the originating turn.
            return
    except (OSError, ControlBlockedError):
        return
    text = _redact_invite_codes(
        f"[delegated task] {task}\n[delegation result] {result}"
    )
    content = _truncate_middle(text)
    seed = (
        f"{sid}:{child_session_id}:{hashlib.sha256(content.encode('utf-8')).hexdigest()}"
        if child_session_id
        else f"{sid}:seq{dseq}:{hashlib.sha256(content.encode('utf-8')).hexdigest()}"
    )
    msg = {
        "message_id": _stable_id("d", seed),
        "role": "assistant",
        "sender_id": AGENT_NAME,
        "content": content,
        "timestamp": _now_ms(),
    }

    def _upload() -> None:
        try:
            esid, project_id = provider._ensure_session(client, sid, expected_gen=gen)
            with provider._lock:
                if provider._cfg_gen != gen:
                    return
            client.add_messages(session_id=esid, messages=[msg], project_id=project_id)
            with provider._lock:
                if provider._cfg_gen == gen:
                    provider._wrote_sessions.add(sid)
        except Exception as err:
            logger.debug(
                "[everos] delegation write failed (ignored) (%s)", type(err).__name__
            )

    # Inline subagent completion hook: upload asynchronously and drain on shutdown.
    provider._track_thread(_upload, name="everos-delegation")


def shutdown(provider: NativeProvider) -> None:
    provider._drain_pending()
    if not provider._primary:
        return
    with provider._lock:
        pending_sids = list(provider._wrote_sessions)
    for sid in pending_sids:
        provider._seal(sid, ending=True, drain=False)
