"""Hermes event adapter. Caches, locks and in-flight work belong to one provider."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ....application.controls import (
    active_state,
    guarded_client,
    restore_session,
    tool_client,
)
from ....application.guarded_client import GuardedClient
from ....application.history_sync import _reconcile_history
from ....application.session import _binding
from ....assembly import local, service
from ....core.connection.sessions import session_id_for
from ....core.memory.evidence import _work_recall_capable
from ....core.memory.ledger import AgentLedger
from ....core.tools.handoff import Pending
from ....core.tools.workspace import PROJECT_TOOLS
from ....ports.client import DEFAULT_TIMEOUT_S, ClientConfig
from ....ports.memory import ControlBlockedError, SessionStore
from .capture import sync_turn
from .commands import run_command
from .handoff import Claim
from .history import read_host_history
from .history_sync import _sync_history
from .interaction import _confirm_recording
from .join_prompts import join_instructions
from .lifecycle import (
    _resolve_cwd,
    _seal,
    initialize,
    on_delegation,
    on_pre_compress,
    on_session_end,
    on_session_switch,
    shutdown,
)
from .mcp import _is_missing_calling_session
from .progress import _check_progress, _resume_session
from .prompts import system_prompt_block
from .recall import _project_notices, prefetch
from .runtime import MemoryProvider, RecallStatus, spawn_context_thread
from .schemas import localized_tools
from .scope_tools import SCOPE_TOOL, SESSION_PROJECT_TOOL
from .session import _ensure_session
from .status import _memory_status
from .tools import handle_tool_call


class NativeProvider(MemoryProvider):
    """EverOS 2.0 MemoryProvider for Hermes Agent."""

    def __init__(
        self,
        *,
        ctx_session_cwd: Any,
        skills: Path,
        batch_size: Callable[[], int],
        compression_ancestors: Callable[[str, str], list[str]],
    ) -> None:
        self._skills = skills
        self._current_batch_size = batch_size
        self._compression_ancestors = compression_ancestors
        self._lock = threading.Lock()
        self._recording_prompt = threading.Lock()
        # A background session start can observe a denial before the person
        # asks. Keep its non-secret outcome until the next matching check.
        self._application_failures: tuple[str, list[dict[str, Any]]] | None = None
        self._ctx_session_cwd = ctx_session_cwd if callable(ctx_session_cwd) else None
        self._session_id: str = ""
        self._resumed_session: str = ""
        self._offline_start: tuple[str, str] | None = None
        self._hermes_home: str = ""
        self._cwd: str = ""
        self._primary: bool = True
        self._ui_locale: str | None = None
        self._parent_session_id: str = ""
        self._cfg: ClientConfig = local.profiles.inspect_client_config()
        self._cfg_sig = self._cfg.binding
        self._cfg_gen: int = 0
        self._opened_sessions: set[str] = set()
        self._handoff_turn: dict[str, Claim | None] = {}
        self._pending_handoffs: dict[str, Pending] = {}
        self._started_turns: set[str] = set()
        self._noticed_sessions: set[tuple[str, str]] = set()
        self._initial_project: dict[str, str | None] = {}
        self._wrote_sessions: set[str] = set()
        # Evidence belongs to this provider, identity and privacy generation.
        # A manual import, a configured key or a tool call proves neither path.
        self._captures: dict[str, int] = {}
        self._recalls: dict[str, int] = {}
        self._project_by_session: dict[str, str | None] = {}
        self._engine_session_ids: dict[str, str] = {}
        self._synced_counts: dict[str, int] = {}
        self._synced_prefix_fps: dict[str, list[tuple[str, str]]] = {}
        self._transcript_epochs: dict[str, int] = {}
        self._content_only_seq: dict[str, int] = {}
        # A retry must remap the current transcript. Only keep its original IDs.
        self._pending_batch: dict[str, set[str]] = {}
        self._rebaseline_sessions: set[str] = set()
        self._delegation_seq: int = 0
        self._recall_count: int = 0
        self._last_recall: RecallStatus | None = None
        self._pending: list[threading.Thread] = []
        self._before_by_session: dict[str, list[tuple[str, str]]] = {}
        self._compactions_by_session: dict[str, int] = {}
        self._ledger_by_session: dict[str, AgentLedger] = {}
        self._status_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._control_generations: dict[str, int] = {}

    @property
    def _batch_size(self) -> int:
        return self._current_batch_size()

    @property
    def name(self) -> str:
        return "everos"

    def is_available(self) -> bool:
        # Always available so `everos_join` is exposed before credentials exist;
        # recall/capture fail open silently while disconnected.
        return True

    def _resolve_cwd(self) -> str | None:
        return _resolve_cwd(self)

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        initialize(self, session_id, **kwargs)

    def _reset_session_caches_locked(self) -> None:
        self._cfg_gen += 1
        self._opened_sessions.clear()
        self._noticed_sessions.clear()
        self._pending_handoffs.clear()
        self._initial_project.clear()
        self._wrote_sessions.clear()
        self._captures.clear()
        self._recalls.clear()
        self._project_by_session.clear()
        self._engine_session_ids.clear()
        self._pending_batch.clear()
        self._before_by_session.clear()
        self._compactions_by_session.clear()
        self._ledger_by_session.clear()
        self._status_cache.clear()

    def _client_with_gen(
        self, *, session_id: str | None = None, require_upload: bool = True
    ) -> tuple[ClientConfig, GuardedClient | None, int]:
        # Load config inside self._lock so a stale disk snapshot from another thread
        # can never overwrite a newer post-join _cfg_sig or reset post-join caches.
        with self._lock:
            cfg = local.profiles.load_client_config()
            sig = cfg.binding
            if sig != self._cfg_sig:
                # Credentials changed externally (e.g. another session ran everos_join):
                # bump generation, invalidate cached engine/project session state, and
                # rebaseline so pre-join private turns are never backfilled into the new engine.
                self._reset_session_caches_locked()
                if self._session_id:
                    self._rebaseline_sessions.add(self._session_id)
                self._cfg_sig = sig
            self._cfg = cfg
            sid = session_id or self._session_id or "hermes-session"
            gen = self._cfg_gen
        if not cfg.connected:
            return cfg, None, gen
        controls = self._controls(sid, cfg)
        if not require_upload:
            try:
                state = controls.read()
            except (ControlBlockedError, OSError):
                return cfg, None, gen
            if state.get("target_paused"):
                return cfg, None, gen
            with self._lock:
                self._engine_session_ids[sid] = state["engine_id"]
            return cfg, tool_client(service, cfg, controls, state), gen
        state = active_state(controls)
        if state is None:
            return cfg, None, gen
        with self._lock:
            previous = self._control_generations.get(sid)
            if previous is not None and previous != state["privacy_gen"]:
                self._opened_sessions.discard(sid)
                self._wrote_sessions.discard(sid)
                self._initial_project.pop(sid, None)
                self._project_by_session.pop(sid, None)
                self._pending_batch.pop(sid, None)
                self._rebaseline_sessions.add(sid)
                self._before_by_session.pop(sid, None)
                self._ledger_by_session.pop(sid, None)
            self._control_generations[sid] = state["privacy_gen"]
            self._engine_session_ids[sid] = state["engine_id"]
        return cfg, guarded_client(service, cfg, controls, state), gen

    def _controls(self, sid: str, cfg: ClientConfig | None = None) -> SessionStore:
        return restore_session(
            local,
            cfg or local.profiles.inspect_client_config(),
            sid,
            lambda: self._compression_ancestors(sid, self._hermes_home),
        )

    def _inspect_controls(
        self, sid: str, cfg: ClientConfig | None = None
    ) -> dict[str, Any] | None:
        """Pure read-only snapshot of a session (or compression ancestor) with zero locks or disk writes."""
        target_cfg = cfg or local.profiles.inspect_client_config()
        controls = local.sessions(target_cfg, sid)
        snap = controls.inspect()
        if snap is not None:
            return snap
        try:
            for ancestor in self._compression_ancestors(sid, self._hermes_home):
                anc_snap = local.sessions(target_cfg, ancestor).inspect()
                if anc_snap is not None:
                    return anc_snap
        except ControlBlockedError:
            raise
        except Exception as err:
            raise ControlBlockedError(
                "EverOS: could not verify parent session privacy; memory tools are paused."
            ) from err
        return None

    def _history(self, sid: str) -> list[dict[str, Any]]:
        return read_host_history(sid, self._hermes_home)

    def _memory_status(
        self,
        sid: str,
        cfg: ClientConfig,
        client: GuardedClient,
        state: dict[str, Any],
        identity: dict[str, Any],
    ) -> tuple[dict[str, Any] | None, str]:
        # A separate command process may not have seen this session yet.
        # Only describe a destination we know belongs to this connection.
        return _memory_status(self, sid, cfg, client, state, identity)

    def run_command(self, name: str, raw_args: str, *, session_id: str = "") -> str:
        return run_command(self, name, raw_args, session_id=session_id)

    _binding = staticmethod(_binding)

    def _sync_history(
        self,
        sid: str,
        raw_args: str,
        cfg: ClientConfig,
        client: GuardedClient,
        controls: SessionStore,
    ) -> str:
        return _sync_history(self, sid, raw_args, cfg, client, controls)

    _reconcile_history = staticmethod(_reconcile_history)

    def _client(self) -> tuple[ClientConfig, GuardedClient | None]:
        cfg, client, _ = self._client_with_gen()
        return cfg, client

    def _engine_sid(self, host_sid: str) -> str:
        with self._lock:
            cached = self._engine_session_ids.get(host_sid)
        return cached or session_id_for(host_sid)

    def _probe_status(
        self,
        cfg: ClientConfig,
        client: GuardedClient,
        *,
        timeout: float = 1.5,
        force: bool = False,
    ) -> dict[str, Any]:
        cache_key = (cfg.url or "", cfg.profile)
        if not force:
            with self._lock:
                cached = self._status_cache.get(cache_key)
            if cached is not None:
                return cached
        try:
            raw = client.status(timeout=timeout)
            ok = isinstance(raw, dict) and (
                isinstance(raw.get("strategies"), list)
                or isinstance(raw.get("tracks"), dict)
            )
            snapshot = {"ok": ok, "raw": raw if ok else {}}
        except Exception:
            snapshot = {"ok": False, "raw": {}}
        with self._lock:
            self._status_cache[cache_key] = snapshot
        return snapshot

    _work_recall_capable = staticmethod(_work_recall_capable)

    def _ensure_session(
        self,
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
        force_open: bool = False,
        mark_blocked_history: bool = True,
    ) -> tuple[str | None, str | None]:
        return _ensure_session(
            self,
            client,
            host_session_id,
            mode=mode,
            timeout=timeout,
            expected_gen=expected_gen,
            deadline_monotonic=deadline_monotonic,
            before_reply=before_reply,
            messages=messages,
            read_only_recall=read_only_recall,
            force_open=force_open,
            mark_blocked_history=mark_blocked_history,
        )

    def system_prompt_block(self) -> str:
        return system_prompt_block(self)

    def _project_notices(
        self, client: GuardedClient, project: str, esid: str, gen: int, remaining: float
    ) -> str:
        # Hermes has no SessionStart context. Use the first eligible primary
        # prefetch with time left. Navigation acknowledges every returned notice.
        return _project_notices(self, client, project, esid, gen, remaining)

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        return prefetch(self, query, session_id=session_id)

    def recall_status(self) -> RecallStatus | None:
        with self._lock:
            return self._last_recall

    def _track_thread(self, target: Any, name: str) -> None:
        t = spawn_context_thread(target, name=name, daemon=True)
        with self._lock:
            self._pending = [p for p in self._pending if p.is_alive()]
            self._pending.append(t)
        t.start()

    def _drain_pending(self, timeout_s: float = 10.0) -> None:
        deadline = time.monotonic() + timeout_s
        while True:
            with self._lock:
                alive = [t for t in self._pending if t.is_alive()]
                self._pending = alive
            if not alive:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            alive[0].join(timeout=min(remaining, 1.0))

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        messages: list[dict[str, Any]] | None = None,
        turn_author: dict[str, Any] | None = None,
        _expected_gen: int | None = None,
    ) -> None:
        sync_turn(
            self,
            user_content,
            assistant_content,
            session_id=session_id,
            messages=messages,
            turn_author=turn_author,
            _expected_gen=_expected_gen,
        )

    def _seal(
        self,
        sid: str,
        *,
        ending: bool,
        drain: bool = True,
        compaction_msg: dict[str, Any] | None = None,
    ) -> None:
        _seal(self, sid, ending=ending, drain=drain, compaction_msg=compaction_msg)

    def on_pre_compress(self, messages: list[dict[str, Any]]) -> str:
        return on_pre_compress(self, messages)

    def on_session_end(self, messages: list[dict[str, Any]]) -> None:
        on_session_end(self, messages)

    def on_session_switch(
        self,
        new_session_id: str,
        *,
        parent_session_id: str = "",
        reset: bool = False,
        rewound: bool = False,
        **kwargs: Any,
    ) -> None:
        on_session_switch(
            self,
            new_session_id,
            parent_session_id=parent_session_id,
            reset=reset,
            rewound=rewound,
            **kwargs,
        )

    def on_delegation(
        self, task: str, result: str, *, child_session_id: str = "", **kwargs: Any
    ) -> None:
        on_delegation(self, task, result, child_session_id=child_session_id, **kwargs)

    def shutdown(self) -> None:
        shutdown(self)

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        cfg = local.profiles.inspect_client_config()
        tools = localized_tools(cfg.lang, self._ui_locale)
        if cfg.connected:
            return [*tools, SCOPE_TOOL, SESSION_PROJECT_TOOL, *PROJECT_TOOLS]
        return [
            {**tool, "description": tool["description"] + " " + join_instructions(cfg)}
            if tool.get("name") == "everos_join"
            else tool
            for tool in tools
        ]

    def _resume_session(self, sid: str) -> None:
        _resume_session(self, sid)

    def _check_progress(self, project_id: str | None = None) -> list[dict[str, Any]]:
        return _check_progress(self, project_id)

    def _confirm_recording(
        self,
        sid: str,
        privacy_gen: int,
        details: str,
        action: str,
    ) -> bool:
        return _confirm_recording(self, sid, privacy_gen, details, action)

    def handle_tool_call(
        self, tool_name: str, args: dict[str, Any], **kwargs: Any
    ) -> str:
        return handle_tool_call(self, tool_name, args, **kwargs)

    _is_missing_calling_session = staticmethod(_is_missing_calling_session)
