"""Render the exact effect of a change to a shared credential."""

from __future__ import annotations

from typing import Any

from ....assembly import service
from ....core.onboarding.decisions import recording_choice
from ....ports.client import ClientConfig
from .connection_summary import display_name, use_chinese


def recording_prompt(
    cfg: ClientConfig, identity: dict[str, Any], scope: dict[str, Any]
) -> tuple[str, str, dict[str, bool]]:
    zh = use_chinese(cfg.lang)
    name = (
        display_name(identity["subject"], service.includes_credential)
        or identity["subject"]["id"]
    )
    target = service.target_label(cfg.url, identity)
    decision = recording_choice("outside_projects", scope)
    details = f"{name} · {target}\n"
    details += (
        "此设置按你的账号同步到所有编程助手，不会翻看以前的历史对话。开启后，在非项目文件夹聊天时自动保存仅自己可见的个人记忆；不影响已加入的团队项目。"
        if zh
        else "Applies to your account across all connected assistants. Past conversations are not imported. When on, chats outside team projects save to your private personal memory without affecting team projects."
    )
    enable = decision.value
    action = (
        ("开启非项目文件夹（个人记忆）" if enable else "关闭非项目文件夹（个人记忆）")
        if zh
        else (
            "Enable personal memory outside projects"
            if enable
            else "Disable personal memory outside projects"
        )
    )
    return details, action, {decision.setting: decision.value}
