"""Local choices dispatched by the host from a user command only."""

import os
import re
import unicodedata
from dataclasses import replace

if __package__:
    from . import client
    from . import profile_store as store
    from .connection_summary import use_chinese
else:
    # Launched by the standalone local confirmation page.
    import client
    import profile_store as store
    from connection_summary import use_chinese

USAGE = "Type /everos:profile list to see connections. Use /everos:profile add here followed by the invitation or connect to add one for Hermes. Use /everos:profile cancel to cancel."


def _label(name: str, entry: dict) -> str:
    def safe(text):
        if client.includes_credential(text):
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
            client.normalize_url(entry["url"]) or "invalid address",
            display(entry.get("subject")),
            display(entry.get("space_id")),
        )
        if value
    )


def _choices(name: str, zh: bool, is_default: bool) -> str:
    if client.includes_credential(name):
        return ""
    actions = ["仅当前助手" if zh else "here"]
    if not is_default:
        actions.append("设为默认" if zh else "default")
    actions.append("remove")
    return "".join(f"\n/everos:profile {action} {name}" for action in actions)


def _verify_default(cfg: client.ClientConfig, target: dict) -> str:
    url = client.normalize_url(target["url"])
    if not url:
        return "unverified"
    check = replace(
        cfg,
        url=url,
        key=target["key"],
        subject=target.get("subject"),
        space_id=target.get("space_id"),
    )
    return client.credential_status(check, url, client.SHORT_TIMEOUT_S)


def manage_profiles(raw: str, *, expected: dict | None = None) -> str:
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
    cfg = client.load_client_config()
    path = cfg.global_file or cfg.client_config
    host = client.AGENT_NAME
    zh = verb in aliases or use_chinese(cfg.lang)
    usage = (
        "输入 /everos:profile 列表 查看可用连接，输入 /everos:profile 取消 保持不变。"
        if zh
        else USAGE
    )
    try:
        if raw == "cancel":
            client.cancel_pairing()
            return (
                "已取消，原连接不变。"
                if zh
                else "Cancelled. Saved connections are unchanged."
            )
        if raw in ("", "list"):
            pool = store.load(path)
            rows = [
                _label(name, entry)
                + (
                    ("（当前助手）" if zh else " (selected)")
                    if name == cfg.profile and not cfg.needs_approval
                    else ""
                )
                + (
                    ("（默认）" if zh else " (default)")
                    if name == pool["default"]
                    else ""
                )
                + _choices(name, zh, name == pool["default"])
                for name, entry in pool["profiles"].items()
            ]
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
            return client.redeem_invite(
                raw_code=raw[9:].strip(),
                config=client.load_client_config(independent=True),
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
        pool = store.load(path)
        if expected is not None and pool != expected:
            return "Connection changed. Check your saved connections again."
        target = pool["profiles"].get(name)
        if not target or client.includes_credential(name):
            return ("没有找到这个连接。" if zh else "No matching connection. ") + usage
        label = _label(name, target)
        if action == "remove":
            if zh:
                return f"只从本机移除「{label}」？服务端仍然有效。确认请输入 /everos:profile forget {name} confirm，取消请输入 /everos:profile 取消。"
            return f"Remove {label} from this computer? This does not revoke its key. Type /everos:profile forget {name} confirm or /everos:profile cancel."
        # Verify before taking the write lock. A different target must not
        # inherit a successful verification if another client edits the file.
        if action in ("here", "default"):
            status = _verify_default(cfg, target)
            if status == "pending_approval":
                return (
                    "请等审批通过后再选择这条连接。原设置不变。"
                    if zh
                    else "Wait for approval before switching. Your settings are unchanged."
                )
            if status != "verified":
                return (
                    "无法核验此连接的身份，原默认连接不变。请先在 Hermes 中检查连接。"
                    if zh
                    else "Could not verify the identity for this connection. Your settings are unchanged."
                )
        with store.locked(path) as data:
            if data != pool:
                return "Connection changed. Check /everos:profile list before choosing again."
            bindings = data["assistants"]
            legacy = store.legacy(path, host).exists()
            if action == "forget":
                if any(h != host and n == name for h, n in bindings.items()):
                    return "Another assistant uses this connection. Switch that assistant before removing it."
                if bindings.get(host) == name:
                    if legacy:
                        return "An earlier installation still uses this connection. Select a different connection for Hermes before removing it."
                    # A CLI/legacy binding may have no receipt. Removing it
                    # must not authorize its replacement as a first connection.
                    if data["default"] and data["default"] != name:
                        store.approve(path, host, store.fingerprint(name, target))
                    del bindings[host]
                if data["default"] == name:
                    data["default"] = None
                del data["profiles"][name]
            elif action == "here":
                bindings[host] = name
            else:
                data["default"] = name
                if legacy:
                    bindings[host] = name
                else:
                    bindings.pop(host, None)
            store.save(path, data)
            if action != "forget":
                store.approve(path, host, store.fingerprint(name, target))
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
