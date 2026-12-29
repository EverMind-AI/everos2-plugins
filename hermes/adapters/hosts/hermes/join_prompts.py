"""Messages, commands, and assistant instructions for Hermes onboarding."""

from __future__ import annotations

import os
import re

from ....assembly import local, service
from ....ports.client import ClientConfig
from ....ports.service import Record

OWNER_HINT = "This management key has no personal identity. Use a personal connection code from your EverOS service."
SELECTION = "Verified a new identity. Your saved connection has not changed. Ask to choose a connection for Hermes only, or cancel."
ADD_HERE = "Keep the current connection, or type /everos:profile add here followed by the invitation or connect."

_REJECTED_KEY = (
    "EverOS: your saved key was rejected. Nothing was redeemed. Reconnect with a "
    "fresh personal connection code for the original identity, then retry the invitation. "
    "Use a separate connection to change identities."
)

_PENDING_APPROVAL = (
    "EverOS: waiting for project administrator approval. Your request is saved. "
    "No need to sign in again or resubmit. Ask for progress whenever you like."
)
_BOOTSTRAP_CHOICE = (
    "EverOS: this invitation may change your current identity. Nothing was redeemed. "
    + ADD_HERE
)


def onboarding(cfg: ClientConfig | None = None) -> str:
    cfg = cfg or local.profiles.inspect_client_config()
    if cfg.profile_error:
        return f"EverOS: {cfg.profile_error} Memory is off."
    if cfg.needs_approval:
        confirm = f"/everos:confirm {cfg.needs_approval[:8]}"
        locale = (
            os.getenv("LC_ALL") or os.getenv("LC_MESSAGES") or os.getenv("LANG", "")
        )
        if cfg.lang == "zh" or (
            cfg.lang == "auto" and re.match(r"^zh(?:[-_.]|$)", locale, re.I)
        ):
            return (
                f"自动记忆已暂停。连接已变更为「{cfg.profile}」（{cfg.url}）。\n"
                "请用 /everos:profile list 核对身份，再选「仅当前助手」「全局默认」或「取消」。\n"
                "复用同一连接的助手共用记忆设置，撤销后都会断开。独立连接可以只断开当前助手。\n"
                f"确认是同一 EverOS 身份且要复用时，请本人输入\n{confirm}"
            )
        return (
            f'Automatic memory is paused. Your target changed to "{cfg.profile}" ({cfg.url}).\n'
            "Check the identity with /everos:profile list. Choose this assistant only, shared default, or cancel.\n"
            "Reuse shares memory settings. Revoking the connection disconnects all assistants using it. "
            "Connect separately to disconnect just this assistant later.\n"
            f"Only if you recognize this identity and want to reuse the connection, type\n{confirm}"
        )
    hint = service.connection_hint(cfg.url, os.environ)
    return (
        "Use everos_join with the original invitation or connection code. "
        f"{hint} Only the user may choose whether to include personal memory and confirm. "
        "Never ask for an API key."
    )


def join_instructions(cfg: ClientConfig) -> str:
    """Keep local setup instructions in the assistant's tool description."""
    prompt = onboarding(cfg)
    if not cfg.needs_approval:
        return prompt
    return (
        "Show these options in the user's language. Keep the command exact. "
        "Never confirm for the user. Offer /everos:profile list to select an identity. For manual separate access, use "
        "python client.py --independent --stdin in the plugin directory.\n" + prompt
    )


def is_join_tool(name: str) -> bool:
    return isinstance(name, str) and bool(
        re.search(r"(?:^|__|[.:/]|^mcp_everos_)everos_join$", name, re.I)
    )


def notice(progress: list[Record], *, zh: bool) -> str:
    """Describe the application, independently of any existing key."""
    messages = {
        "pending_approval": (
            "Waiting for administrator approval. No need to sign in again or resubmit.",
            "正在等待管理员审批，无需重新登录或重复申请。",
        ),
        "awaiting_confirmation": (
            "Please confirm your account and destination in EverOS.",
            "请在 EverOS 页面确认账号和目标。",
        ),
        "rejected": ("The request was declined.", "申请未获批准。"),
        "approved": (
            "The request was approved, but you do not currently have access to this project.",
            "申请曾获批准，你目前没有该项目的访问权限。",
        ),
        "revoked": ("The request was revoked or expired.", "原申请已撤销或失效。"),
        "needs_confirmation": (
            "Check the identity and destination on the original request before continuing.",
            "请先核对原申请的身份和目标，再继续办理。",
        ),
        "key_limit": (
            "The credential limit was reached. Check existing credentials before retrying.",
            "密钥数量达到上限，请先核对已有密钥。",
        ),
        "unverified": (
            "The request could not be verified. Check progress later without reapplying.",
            "暂时无法核实原申请，请稍后查看进度，无需重复申请。",
        ),
    }
    reasons = (
        messages.get(row["status"], messages["unverified"])[int(zh)]
        for row in progress
        if row["status"] != "joined"
    )
    return ("" if zh else " ").join(dict.fromkeys(reasons))


KEY_LIMIT = "Key limit reached. Reuse an existing connection with /everos:profile list, or remove an unused key in EverOS."


def confirmed_profile(profile: str) -> str:
    return f"EverOS: confirmed {profile} for Hermes. Only future messages within the existing memory scope can be saved."


def other_identity(target: str) -> str:
    return f"This connection code belongs to another person on {target}. Your current identity is unchanged. Only if this is your other identity, type /everos:profile add here followed by its code."


def login_prompt(url: str, challenge: str) -> str:
    return (
        "Only the person may confirm. Use the visible in-app browser first, then the default browser if unavailable. Open once. "
        "Otherwise point to Confirm connection. Never echo the link.\n"
        'Before replying, check the original request once with everos_status(purpose="continue"). '
        "Follow its current result.\n"
        f"确认连接 / Confirm connection\n{url}\n"
        f"Check the account and destination, then compare {challenge[:4].upper()} {challenge[4:8].upper()}. Never forward these characters."
    )
