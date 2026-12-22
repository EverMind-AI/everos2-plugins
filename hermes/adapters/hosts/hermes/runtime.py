"""Hermes SDK and workspace discovery, including standalone fallback."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

try:  # real Hermes runtime
    from agent.memory_provider import (
        MemoryProvider,
        RecallStatus,
        is_trivial_prompt,
        spawn_context_thread,
    )
except Exception:  # standalone unit tests outside Hermes

    class MemoryProvider:  # type: ignore[no-redef]
        pass

    class RecallStatus:  # type: ignore[no-redef]
        def __init__(self, provider_label: str, count: int, glyph: str = "🧠") -> None:
            self.provider_label = provider_label
            self.count = count
            self.glyph = glyph

    def is_trivial_prompt(text: str | None) -> bool:
        s = (text or "").strip()
        return not s or s.startswith("/")

    def spawn_context_thread(
        target: Any,
        *,
        name: str,
        daemon: bool = True,
        args: tuple = (),
        kwargs: dict[str, Any] | None = None,
    ) -> threading.Thread:
        return threading.Thread(
            target=target, args=args, kwargs=kwargs or {}, name=name, daemon=daemon
        )


def _is_hermes_install_dir(path_str: str) -> bool:
    """True when *path_str* sits inside the Hermes package/source install tree."""
    try:
        mod = __import__("agent.runtime_cwd", fromlist=["_is_install_tree"])
        fn = getattr(mod, "_is_install_tree", None)
        if callable(fn):
            return bool(fn(Path(path_str)))
    except Exception:
        pass
    return False


def _runtime_session_cwd() -> str | None:
    """Resolve the calling Hermes session's real working directory in gateway/multi-session
    mode where os.getcwd() is the Hermes install root, never chdir-ed per session.
    Preserves declared logical/remote container paths without local isdir rejection."""
    for mod_name, fn_name in (
        ("hermes_cli.plugin_session", "session_cwd"),
        ("agent.runtime_cwd", "scoped_session_cwd"),
        ("agent.runtime_cwd", "scope_terminal_cwd"),
    ):
        try:
            mod = __import__(mod_name, fromlist=[fn_name])
            fn = getattr(mod, fn_name, None)
            if callable(fn):
                val = str(fn() or "").strip()
                if val:
                    return val
        except Exception:
            continue
    return None
