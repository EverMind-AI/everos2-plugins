"""Keep installation evidence separate from observed provider activity."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .connection_summary import use_chinese

_PACKAGE = Path(__file__).resolve().parents[3]


def _version() -> str | None:
    try:
        source = (_PACKAGE / "plugin.yaml").read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return None
    match = re.search(r"^version:\s*([\w.+-]+)$", source, re.MULTILINE)
    return match[1] if match else None


_LOADED = _version()


def _installation() -> str:
    version = _version()
    if not version or not _LOADED:
        return "incomplete"
    if version != _LOADED:
        return "reload_required"
    for name in ("provider.py", "capture.py", "recall.py"):
        try:
            if not Path(__file__).with_name(name).stat().st_size:
                return "incomplete"
        except OSError:
            return "incomplete"
    return "present"


def automation_review(lang: str, evidence: dict[str, str]) -> dict[str, Any]:
    pending = [
        key
        for key in ("capture", "recall")
        if evidence.get(key, "not_verified") == "not_verified"
    ]
    installation = _installation()
    result: dict[str, Any] = {
        "automation": {
            "installation": installation,
            "loaded_version": _LOADED,
            "unverified": pending,
        }
    }
    # A first turn can finish saving after this tool returns. Missing evidence
    # alone cannot justify a repair, a test message or a new conversation.
    if installation == "reload_required":
        result["hook_guide"] = (
            "Hermes 仍在使用另一版本。请重启当前 Hermes 会话以加载已安装的版本。"
            if use_chinese(lang)
            else "Hermes is running a different version. Restart this Hermes session to load the installed version."
        )
    return result
