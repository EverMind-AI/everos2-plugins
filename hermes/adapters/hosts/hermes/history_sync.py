"""Read a native transcript only after authorization for a user-only command."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ....application.history_sync import sync_history
from ....ports.client import AGENT_NAME, ClientConfig
from ....ports.memory import HistoryClient, SessionGoneError, SessionStore
from .connection_summary import use_chinese
from .transcript import _eligible_turns, _map_turn_messages

if TYPE_CHECKING:
    from .provider import NativeProvider


def _deleted_notice(cfg: ClientConfig) -> str:
    if use_chinese(cfg.lang):
        return "EverOS：原会话已删除，本次同步已停止。如需恢复旧内容，请在「导入历史」中重新筛选并由本人确认。"
    return (
        "EverOS: this session was deleted. Sync stopped. To restore older messages, "
        "select them again in Import history and confirm your selection."
    )


def _sync_history(
    provider: NativeProvider,
    sid: str,
    raw_args: str,
    cfg: ClientConfig,
    client: HistoryClient,
    controls: SessionStore,
) -> str:
    target = raw_args.strip().strip('"').strip("'")
    if target not in ("", "--personal"):
        return (
            "EverOS: use /everos:sync [project name or id] or /everos:sync --personal."
        )

    def read_snapshot(esid: str, since: float) -> list[dict[str, Any]] | None:
        messages = provider._history(sid)
        if since:
            messages = _eligible_turns(messages, since)
            if not messages:
                return None
        return _map_turn_messages(
            messages,
            user_id=cfg.subject or "user",
            agent_id=AGENT_NAME,
            engine_session_id=esid,
        )

    try:
        result = sync_history(
            client,
            controls,
            sid=sid,
            personal=target == "--personal",
            mode="work" if cfg.memory == "agent_memory" else None,
            batch_size=provider._batch_size,
            read_snapshot=read_snapshot,
        )
    except SessionGoneError:
        return _deleted_notice(cfg)
    if result is None:
        if controls.read().get("deleted_at"):
            return _deleted_notice(cfg)
        return "EverOS: no messages verified for this connection. Continue in a new session. Earlier messages were not sent."
    return f"EverOS: synced all {result.eligible} eligible local messages ({result.uploaded} newly uploaded). Upload is on."
