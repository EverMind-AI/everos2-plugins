"""Describe profiles and apply only explicit user commands to the selected binding."""

from __future__ import annotations

import os
import re
import threading
import time
import unicodedata
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

from ....application.profiles import run_profile_choice
from ....assembly import local, service
from ....core.connection.addresses import normalize_url
from ....ports.profiles import ProfileStore
from .assembly import native
from .connection_summary import use_chinese
from .workflows import cancel_pairing, redeem_invite, verify_default

_verify_default = verify_default

USAGE = "Type /everos:profile list to see connections. Use /everos:profile add here followed by the invitation or connect to add one for Hermes. Use /everos:profile cancel to cancel."

# Legacy manual commands do not carry a challenge. Remember what was displayed
# in this process without persisting a credential or changing the command.
_removals: dict[tuple[Path, str, str], tuple[str, float]] = {}
_review_lock = threading.Lock()


def _show_removal(path: Path, session: str, name: str, digest: str) -> bool:
    with _review_lock:
        now = time.monotonic()
        for key, (_, until) in list(_removals.items()):
            if until <= now:
                del _removals[key]
        key = path, session, name
        previous = _removals.get(key)
        if previous:
            return previous[0] == digest
        if len(_removals) >= 64:
            return False
        _removals[key] = digest, now + 600
        return True


def _removal_active(path: Path, session: str, name: str, digest: str) -> bool:
    with _review_lock:
        preview = _removals.get((path, session, name))
        if preview:
            return preview[0] == digest and preview[1] > time.monotonic()
        # A literal, complete command without a preview remains supported.
        # A confirmation from another conversation is never transferable.
        return not any(p == path and n == name for p, _, n in _removals)


def _clear_removal(path: Path, session: str, name: str | None = None) -> None:
    with _review_lock:
        for key in list(_removals):
            if key[:2] == (path, session) and (name is None or key[2] == name):
                del _removals[key]


def _private_name(name: str, entry: dict) -> bool:
    return service.includes_credential(name) or entry["key"] in name


def _label(name: str, entry: dict) -> str:
    def safe(text):
        if _private_name(str(text), entry):
            return "[hidden]"
        return "".join(
            c for c in str(text) if unicodedata.category(c) not in {"Cc", "Cf"}
        )

    def display(value):
        if value and not re.fullmatch(
            r"(?:[a-f0-9-]{24,}|[a-z]+_[a-f0-9-]{18,})", str(value), re.I
        ):
            return value
        return None

    return " · ".join(
        safe(value)
        for value in (
            name,
            normalize_url(entry["url"]) or "invalid address",
            display(entry.get("subject")),
            display(service.target_label(None, entry)),
        )
        if value
    )


def _choices(name: str, zh: bool, is_default: bool) -> str:
    if service.includes_credential(name):
        return ""
    actions = ["仅当前助手" if zh else "here"]
    if not is_default:
        actions.append("设为默认" if zh else "default")
    actions.append("remove")
    return "".join(f"\n/everos:profile {action} {name}" for action in actions)


def manage_profiles(
    raw: str,
    *,
    session_id: str = "",
    expected: dict | None = None,
    active: Callable[[], bool] | None = None,
    profiles: ProfileStore = local.profiles,
) -> str:
    if not isinstance(raw, str) or (raw and not raw.isprintable()):
        return USAGE
    verb, sep, name = raw.partition(" ")
    aliases = {
        "仅当前助手": "here",
        "设为默认": "default",
        "全局默认": "default",
        "取消": "cancel",
        "列表": "list",
    }
    raw = aliases.get(verb, verb) + sep + name.lstrip()
    if any(
        os.environ.get(k, "").strip()
        for k in ("EVEROS_PROFILE", "EVEROS_KEY", "EVEROS_URL")
    ):
        return "A local EVEROS_PROFILE, EVEROS_KEY or EVEROS_URL override is active. Unset it before switching."
    cfg = profiles.inspect_client_config()
    path = cfg.global_file or cfg.client_config
    zh = verb in aliases or use_chinese(cfg.lang)
    usage = (
        "输入 /everos:profile 列表 查看可用连接，输入 /everos:profile 取消 保持不变。"
        if zh
        else USAGE
    )
    try:
        if raw == "cancel":
            _clear_removal(path, session_id)
            cancel_pairing()
            return (
                "已取消，原连接不变。"
                if zh
                else "Cancelled. Saved connections are unchanged."
            )
        if raw in ("", "list"):
            pool = profiles.profile_pool(path)
            rows = [
                _label(name, entry)
                + (
                    ("（当前助手）" if zh else " (selected)")
                    if cfg.client_config == path
                    and name == cfg.profile
                    and not cfg.needs_approval
                    else ""
                )
                + (
                    ("（默认）" if zh else " (default)")
                    if name == pool["default"]
                    else ""
                )
                + (
                    ""
                    if _private_name(name, entry)
                    else _choices(name, zh, name == pool["default"])
                )
                for name, entry in pool["profiles"].items()
            ]
            if cfg.client_config != path and cfg.connected:
                _, legacy = profiles.read_profiles(cfg.client_config)
                entry = legacy.get(cfg.profile)
                if entry and cfg.key == entry["key"]:
                    rows.insert(
                        0,
                        _label(cfg.profile, entry)
                        + ("（当前助手）" if zh else " (selected)"),
                    )
            if not rows:
                return (
                    "还没有连接。请发来邀请，或让我帮你连接 EverOS。"
                    if zh
                    else "No saved connections. Send an invitation or ask to connect to EverOS."
                )
            return "\n\n".join(
                [
                    *rows,
                    "选一行由本人发送。设为默认前会核验身份，移除需再次确认。取消请发送 /everos:profile 取消。"
                    if zh
                    else "Send one command yourself. Setting a new default verifies your identity. Removal requires confirmation. Cancel with /everos:profile cancel.",
                ]
            )
        if raw.startswith("add here "):
            return redeem_invite(
                raw_code=raw[9:].strip(),
                config=profiles.inspect_client_config(independent=True),
                review=True,
            )["message"]
        match = re.fullmatch(r"(here|default|remove|forget) (.+)", raw)
        if not match:
            return usage
        action, name = match.groups()
        if action == "forget":
            if not name.endswith(" confirm"):
                return usage
            name = name[:-8].strip()
        pool = profiles.profile_pool(path)
        if (expected is not None and pool != expected) or (active and not active()):
            return "Connection changed. Check your saved connections again."
        target = pool["profiles"].get(name)
        if not target or _private_name(name, target):
            return ("没有找到这个连接。" if zh else "No matching connection. ") + usage
        label = _label(name, target)
        check = active
        if action == "forget" and expected is None:
            digest = profiles.profile_fingerprint(name, target)

            def check() -> bool:
                return (active is None or active()) and _removal_active(
                    path, session_id, name, digest
                )

        result = run_profile_choice(
            replace(native, local=replace(native.local, profiles=profiles)),
            cfg,
            pool,
            action,
            name,
            active=check,
        )
        if result in ("unverified", "pending_approval"):
            if result == "pending_approval":
                return (
                    "请等审批通过后再选择这条连接。原设置不变。"
                    if zh
                    else "Wait for approval before switching. Your settings are unchanged."
                )
            return (
                "无法核验此连接的身份，原默认连接不变。请先在 Hermes 中检查连接。"
                if zh
                else "Could not verify the identity for this connection. Your settings are unchanged."
            )
        if result == "confirm_removal":
            if not _show_removal(
                path, session_id, name, profiles.profile_fingerprint(name, target)
            ):
                return (
                    "请先取消之前的移除请求，重新核实要移除的连接。"
                    if zh
                    else "Cancel the previous review and check the connection again."
                )
            if zh:
                return f"只从本机移除「{label}」？服务端仍然有效。确认请输入 /everos:profile forget {name} confirm，取消请输入 /everos:profile 取消。"
            return f"Remove {label} from this computer? This does not revoke its key. Type /everos:profile forget {name} confirm or /everos:profile cancel."
        if result == "in_use":
            return "Another assistant uses this connection. Switch that assistant before removing it."
        if result == "legacy":
            return "An earlier installation still uses this connection. Select a different connection for Hermes before removing it."
        if result != "committed":
            return (
                "Connection changed. Check /everos:profile list before choosing again."
            )
        if action == "forget" and expected is None:
            _clear_removal(path, session_id, name)
        if zh and action in ("here", "default"):
            scope = "已仅为 Hermes 切换到" if action == "here" else "已设为默认连接"
            return f"{scope}「{label}」。其他单独设置的助手保持不变。"
        prefix = {
            "forget": "Removed locally: ",
            "here": "Only Hermes: ",
            "default": "New default: ",
        }[action]
        return (
            prefix
            + label
            + ". Other pinned assistants keep their existing connections."
        )
    except (OSError, ValueError, TimeoutError):
        return (
            "无法更改已保存的连接。"
            if zh
            else "Unable to change the saved connection. "
        ) + usage
