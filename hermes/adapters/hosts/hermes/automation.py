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
    if not pending:
        return result
    if use_chinese(lang):
        names = "和".join(
            "自动记录" if name == "capture" else "自动召回" for name in pending
        )
        help_text = (
            "请按 INSTALL.md 核对插件文件及已加载版本。"
            if installation != "present"
            else "若仍未生效，请检查当前 Hermes 配置的 memory.provider，保留本人已禁用的设置。"
        )
        result["hook_guide"] = (
            names
            + "尚待验证。在允许记录的项目对话中使用后，请用 everos_status 复查。"
            + help_text
        )
    else:
        help_text = (
            "Check the plugin files and loaded version using INSTALL.md."
            if installation != "present"
            else "If still missing, check memory.provider in the active Hermes profile. Respect disabled settings."
        )
        result["hook_guide"] = (
            "Not yet verified: "
            + " and ".join(pending)
            + ". Recheck with everos_status after working in an eligible project conversation. "
            + help_text
        )
    return result
