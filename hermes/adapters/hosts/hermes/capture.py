"""Translate a newly completed turn, then submit only the eligible slice for its original session."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from ....core.connection.sessions import next_engine_session_id, session_id_for
from ....core.memory.capture import history_boundary, new_turn_after_deletion
from ....core.memory.evidence import _observed_capture
from ....core.memory.rotation import next_attempt
from ....ports.client import AGENT_NAME, EverosError
from ....ports.memory import (
    ControlBlockedError,
    PermissionLostError,
    SessionConflictError,
    SessionGoneError,
)
from .consolidation import maybe_consolidate
from .transcript import (
    _eligible_turns,
    _extract_text,
    _last_user_turn_start,
    _map_turn_messages,
    _message_time_ms,
    _prefix_fingerprints,
)

if TYPE_CHECKING:
    from .provider import NativeProvider


logger = logging.getLogger(__name__)


def sync_turn(
    provider: NativeProvider,
    user_content: str,
    assistant_content: str,
    *,
    session_id: str = "",
    messages: list[dict[str, Any]] | None = None,
    turn_author: dict[str, Any] | None = None,
    _expected_gen: int | None = None,
) -> None:
    if not provider._primary:
        return
    with provider._lock:
        if session_id:
            provider._session_id = session_id
        sid = session_id or provider._session_id
    if not sid or sid == "hermes-session":
        return
    # Filter against the exact privacy generation that will submit this turn.
    cfg, client, gen = provider._client_with_gen(session_id=sid)
    if client is None or (_expected_gen is not None and gen != _expected_gen):
        return
    try:
        control_state = client.capture_state(sid)
    except (ControlBlockedError, OSError):
        return
    boundary = history_boundary(control_state, explicit=False)
    if boundary:
        if not isinstance(messages, list):
            return
        messages = _eligible_turns(messages, boundary)
        if not messages:
            return
    with provider._lock:
        if provider._cfg_gen != gen:
            return
        prev_idx = provider._synced_counts.get(sid, 0)
        prev_fps = provider._synced_prefix_fps.get(sid)
        live_content = provider._content_only_seq.get(sid, 0) > 0
        rebaseline = sid in provider._rebaseline_sessions or (
            prev_idx == 0 and bool(control_state.get("rebaseline"))
        )

    new_synced_len: int | None = None
    slice_start_index = 0
    bumped_epoch = False
    if isinstance(messages, list) and messages:
        prefix_changed = (
            prev_idx > 0
            and prev_fps is not None
            and (
                len(messages) < prev_idx
                or _prefix_fingerprints(messages[:prev_idx]) != prev_fps
            )
        )
        if rebaseline or prev_idx > len(messages) or prefix_changed:
            start = _last_user_turn_start(messages)
            slice_msgs = messages[start:]
            slice_start_index = start
            new_synced_len = len(messages)
            if prefix_changed or prev_idx > len(messages):
                bumped_epoch = True
        elif len(messages) > prev_idx:
            slice_msgs = messages[prev_idx:]
            slice_start_index = prev_idx
            new_synced_len = len(messages)
        else:
            slice_msgs = []
    else:
        slice_msgs = []
        if user_content:
            slice_msgs.append({"role": "user", "content": user_content})
        if assistant_content:
            slice_msgs.append({"role": "assistant", "content": assistant_content})
        with provider._lock:
            slice_start_index = provider._content_only_seq.get(sid, 0)

    if not slice_msgs:
        return

    if bumped_epoch:
        with provider._lock:
            if provider._cfg_gen != gen:
                return
            provider._transcript_epochs[sid] = (
                provider._transcript_epochs.get(sid, 0) + 1
            )
            provider._pending_batch.pop(sid, None)
    with provider._lock:
        if provider._cfg_gen != gen:
            return
        epoch = provider._transcript_epochs.get(sid, 0)

    # Prefer per-turn author (shared/gateway sessions) over the static key owner.
    author_id = (
        turn_author.get("id").strip()
        if isinstance(turn_author, dict)
        and isinstance(turn_author.get("id"), str)
        and turn_author.get("id").strip()
        else None
    )
    author_name = (
        turn_author.get("name").strip()
        if isinstance(turn_author, dict)
        and isinstance(turn_author.get("name"), str)
        and turn_author.get("name").strip()
        else None
    )
    user_id = str(author_id or cfg.subject or "user")[:256]

    # Hermes MemoryManager.sync_all() already dispatches sync_turn() on its own
    # serialized background executor and drains it during shutdown_all().
    # Running the bounded HTTP upload directly here avoids spawning a nested
    # daemon thread that could be terminated when `hermes chat --oneshot` exits.
    try:
        mode = "work" if cfg.memory == "agent_memory" else None
        for _attempt in range(2):
            esid, project_id = provider._ensure_session(
                client, sid, mode=mode, expected_gen=gen, messages=messages
            )
            with provider._lock:
                if provider._cfg_gen != gen:
                    return
                rotated_now = sid in provider._rebaseline_sessions
                pending_ids = provider._pending_batch.get(sid, set())
            rotated = esid != control_state["engine_id"]
            protect_deleted = rotated or bool(control_state.get("deleted_at"))
            if (
                (rotated_now or protect_deleted)
                and isinstance(messages, list)
                and messages
            ):
                last_start = _last_user_turn_start(messages)
                if last_start > slice_start_index:
                    slice_start_index = last_start
                    slice_msgs = messages[last_start:]
            if protect_deleted:
                if not slice_msgs or slice_msgs[0].get("role") != "user":
                    return
                original = []
                if rotated:
                    original = _map_turn_messages(
                        slice_msgs,
                        user_id=user_id,
                        user_name=author_name,
                        agent_id=AGENT_NAME,
                        engine_session_id=control_state["engine_id"],
                        start_index=slice_start_index,
                        epoch=epoch,
                    )
                user_time = _message_time_ms(slice_msgs[0])
                previous = []
                if messages and slice_start_index and user_time is None:
                    prefix = messages[:slice_start_index]
                    last = _last_user_turn_start(prefix)
                    previous = _map_turn_messages(
                        prefix[last:],
                        user_id=user_id,
                        agent_id=AGENT_NAME,
                        engine_session_id=control_state["engine_id"],
                        start_index=last,
                        epoch=epoch,
                    )
                if not new_turn_after_deletion(
                    control_state,
                    rotating=rotated,
                    original_ids=(row["message_id"] for row in original),
                    previous_id=previous[-1]["message_id"] if previous else None,
                    user_time=user_time,
                    current_input=bool(
                        user_content
                        and _extract_text(slice_msgs[0].get("content")) == user_content
                    ),
                    live_content=live_content and not messages,
                ):
                    return
            # A failed turn can gain a cleanup call or be edited before retry.
            # Reapply every filter. The durable receipt restores the accepted
            # timestamp only if the complete message is unchanged.
            mapped = _map_turn_messages(
                slice_msgs,
                user_id=user_id,
                user_name=author_name,
                agent_id=AGENT_NAME,
                engine_session_id=esid,
                start_index=slice_start_index,
                epoch=epoch,
            )
            current_ids = {row["message_id"] for row in mapped}
            client.discard_pending(esid, pending_ids - current_ids)
            with provider._lock:
                if provider._cfg_gen != gen:
                    return
                if current_ids:
                    provider._pending_batch[sid] = current_ids
                else:
                    provider._pending_batch.pop(sid, None)
            if not mapped:
                if new_synced_len is not None and isinstance(messages, list):
                    with provider._lock:
                        if provider._cfg_gen != gen:
                            return
                        provider._synced_counts[sid] = new_synced_len
                        provider._synced_prefix_fps[sid] = _prefix_fingerprints(
                            messages
                        )
                        provider._rebaseline_sessions.discard(sid)
                        provider._pending_batch.pop(sid, None)
                return
            try:
                observed = False
                for i in range(0, len(mapped), provider._batch_size):
                    response = client.add_messages(
                        session_id=esid,
                        messages=mapped[i : i + provider._batch_size],
                        project_id=project_id,
                    )
                    observed |= _observed_capture(response, esid)
                break
            except EverosError as err:
                if isinstance(err, SessionGoneError) and _attempt == 0:
                    # Session was purged after being opened: rotate to replacement ID and retry once.
                    base = session_id_for(sid)
                    next_num = next_attempt(base, esid)
                    with provider._lock:
                        if provider._cfg_gen != gen:
                            return
                        provider._opened_sessions.discard(sid)
                        provider._wrote_sessions.discard(sid)
                        provider._captures.pop(sid, None)
                        provider._recalls.pop(sid, None)
                        provider._pending_batch.pop(sid, None)
                        provider._rebaseline_sessions.add(sid)
                        provider._engine_session_ids[sid] = next_engine_session_id(
                            base, next_num
                        )
                    if isinstance(messages, list) and messages:
                        last_start = _last_user_turn_start(messages)
                        if last_start > slice_start_index:
                            slice_start_index = last_start
                            slice_msgs = messages[last_start:]
                    continue
                if (
                    isinstance(err, SessionConflictError)
                    and _attempt == 0
                    and isinstance(messages, list)
                    and messages
                ):
                    # Restart replay without resumed=True hit an already-committed prefix
                    # (same deterministic message_id, new process timestamp): rebaseline
                    # to only the latest turn so new turns are never wedged or lost.
                    last_start = _last_user_turn_start(messages)
                    if last_start > slice_start_index:
                        slice_start_index = last_start
                        slice_msgs = messages[last_start:]
                        with provider._lock:
                            if provider._cfg_gen != gen:
                                return
                            provider._pending_batch.pop(sid, None)
                        continue
                    # The latest turn itself was already committed before restart: advance cursor.
                    with provider._lock:
                        if provider._cfg_gen != gen:
                            return
                        provider._pending_batch.pop(sid, None)
                        provider._synced_counts[sid] = len(messages)
                        provider._synced_prefix_fps[sid] = _prefix_fingerprints(
                            messages
                        )
                        provider._rebaseline_sessions.discard(sid)
                    return
                raise
        with provider._lock:
            if provider._cfg_gen != gen:
                return
            provider._wrote_sessions.add(sid)
            if observed:
                provider._captures[sid] = control_state["privacy_gen"]
            provider._pending_batch.pop(sid, None)
            before_buf = provider._before_by_session.setdefault(sid, [])
            for row in mapped:
                r_role = row.get("role")
                r_text = str(row.get("content") or "").strip()
                if r_role == "user" and r_text:
                    before_buf.append(("user", r_text))
                elif r_role == "assistant" and r_text:
                    before_buf.append(("agent", r_text))
            if len(before_buf) > 24:
                del before_buf[:-24]
            if new_synced_len is not None and isinstance(messages, list):
                provider._synced_counts[sid] = new_synced_len
                provider._synced_prefix_fps[sid] = _prefix_fingerprints(messages)
            else:
                provider._content_only_seq[sid] = slice_start_index + len(slice_msgs)
            provider._rebaseline_sessions.discard(sid)
            cached_status = provider._status_cache.get((cfg.url or "", cfg.profile))
        maybe_consolidate(
            client,
            cfg,
            mode="capture",
            engine_status=cached_status,
        )
    except PermissionLostError:
        with provider._lock:
            if provider._cfg_gen == gen:
                provider._pending_batch.pop(sid, None)
                provider._before_by_session.pop(sid, None)
                provider._rebaseline_sessions.add(sid)
    except Exception as err:
        logger.debug("[everos] sync_turn skipped (%s)", type(err).__name__)
