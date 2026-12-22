"""Render the exact effect of a change to a shared credential."""

from __future__ import annotations

from typing import Any

from ....assembly import service
from ....core.onboarding.decisions import recording_choice
from ....ports.client import ClientConfig
from .connection_summary import display_name, use_chinese


def recording_prompt(
    cfg: ClientConfig, identity: dict[str, Any], scope: dict[str, Any], *, outside: bool
) -> tuple[str, str, dict[str, bool]]:
    zh = use_chinese(cfg.lang)
    name = (
        display_name(identity["subject"], service.includes_credential)
        or identity["subject"]["id"]
    )
    target = service.target_label(cfg.url, identity)
    decision = recording_choice(
        "outside_projects" if outside else "writable_projects", scope
    )
    details = f"{name} · {target}\n"
    details += (
        "设置影响共用这把密钥的所有助手，不补传历史。"
        if zh
        else "All assistants sharing this key are affected. No history is imported. "
    )
    if outside:
        enable = decision.value
        action = (
            ("开启项目外记忆" if enable else "关闭项目外记忆")
            if zh
            else ("Enable personal memory" if enable else "Disable personal memory")
        )
        details += (
            "开启后，项目外的新对话将上传到这里，生成仅本人可见的记忆。"
            if zh
            else "When on, new conversations outside projects upload here as private memory."
        )
    else:
        action = (
            "允许所有匹配的可写项目" if zh else "Allow all matching writable projects"
        )
        details += (
            "以后匹配可写项目的目录和仓库都可以记录新对话。"
            if zh
            else "Record new conversations in matching directories of all writable projects."
        )
    return details, action, {decision.setting: decision.value}
