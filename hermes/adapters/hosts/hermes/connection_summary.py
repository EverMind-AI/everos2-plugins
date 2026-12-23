"""User-visible identity, destination and recording notices."""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Mapping
from typing import Any

from ....core.memory.scope import writable
from ....core.project.access import valid_memberships

_SWITCH_HINT = (
    "This conversation belongs to your earlier EverOS account or destination. Automatic "
    "saving and recall are paused. Start a new conversation here or switch back. "
    "Paused turns will not be uploaded."
)


def use_chinese(lang: str, env: Mapping[str, str] = os.environ) -> bool:
    locale = env.get("LC_ALL") or env.get("LC_MESSAGES") or env.get("LANG") or ""
    return lang == "zh" or (
        lang != "en" and bool(re.match(r"zh(?:[-_.]|$)", locale, re.I))
    )


def display_name(row: dict[str, Any], sensitive: Callable[[str], bool]) -> str:
    name = row.get("name")
    value = name.strip() if isinstance(name, str) else ""
    if (
        not value
        or value == row.get("id")
        or len(value) > 80
        or sensitive(value)
        or re.search(
            r'[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f<>"“”「」]|[a-f0-9-]{24,}',
            value,
            re.I,
        )
    ):
        return ""
    return value


def recording_notice(reason: str, *, zh: bool) -> str:
    if reason == "pending_approval":
        return (
            "项目权限尚未核实，自动记忆已暂停，不会转存为个人记忆。"
            if zh
            else "Project access has not been verified. Automatic memory is paused. Nothing is saved as personal memory."
        )
    if reason == "unknown":
        return (
            "无法确认本次对话最初属于哪里，自动记忆已暂停。请开始新对话。"
            if zh
            else "The original destination of this conversation is unknown. Automatic memory is paused. Start a new conversation."
        )
    if reason == "upgrade":
        return (
            "当前 EverOS 服务无法核实本次对话的项目归属，自动记忆已暂停。请升级 EverOS 服务。"
            if zh
            else "Automatic memory is paused for this conversation. Upgrade the EverOS service to verify project access."
        )
    if reason == "unverified":
        return (
            "暂时无法核实项目归属，本次对话的自动记忆已暂停。"
            if zh
            else "Could not verify project access. Automatic memory is paused for this conversation."
        )
    return (
        "本次对话的自动记忆已暂停，不会转存为个人记忆。"
        if zh
        else "Automatic memory is paused for this conversation. It won't be saved as personal memory."
    )


def connection_summary(
    me: dict[str, Any],
    scope: dict[str, Any] | None,
    sensitive: Callable[[str], bool],
    *,
    zh: bool = False,
    reused: bool = False,
    joined_project: str | None = None,
    session_project: str | None = None,
    personal: bool = False,
) -> str:
    def say(en: str, cn: str) -> str:
        return cn if zh else en

    name = display_name(me["subject"], sensitive)
    who = say(f" as “{name}”", f"，当前身份为「{name}」") if name else ""
    parts = [
        say(
            f"EverOS: {'already connected' if reused else 'connected'}{who}.",
            f"{'已在使用' if reused else '已连接'} EverOS{who}。",
        )
    ]
    if not valid_memberships(me):
        return " ".join(
            [
                *parts,
                say(
                    "Project access could not be verified. Automatic memory is paused.",
                    "项目权限尚未核实，自动记忆已暂停。",
                ),
            ]
        )
    rows = me.get("projects")
    projects = (
        [
            p
            for p in rows
            if isinstance(p, dict) and p.get("id") and not p.get("archived_at")
        ]
        if isinstance(rows, list)
        else []
    )

    def project_name(project: dict[str, Any]) -> str:
        label = display_name(project, sensitive)
        return say(f"“{label}”", f"「{label}」") if label else ""

    if joined_project:
        joined = next((p for p in projects if p["id"] == joined_project), None)
        if joined:
            label = project_name(joined)
            parts.append(
                say(
                    f"You have access to {label or 'the invited project'}.",
                    f"你已能访问{label or '受邀项目'}。",
                )
            )
        else:
            parts.append(
                say(
                    "Project access has not been verified yet.",
                    "尚未核实受邀项目的访问权限。",
                )
            )
    if not scope:
        parts.append(
            say(
                "Automatic memory is paused until the settings can be checked.",
                "暂时无法核实设置，自动记忆已暂停。",
            )
        )
    else:
        ids = scope["project_ids"]
        allowed = [
            p for p in projects if writable(p) and (ids is None or p["id"] in ids)
        ]
        if ids is not None:
            parts.append(
                say(
                    "Previous project limits still apply. Changing them affects all assistants using the same key.",
                    "仍沿用原有项目范围。变更会影响共用这把密钥的所有助手。",
                )
            )
        if personal:
            parts.append(
                say(
                    "This conversation is outside projects.", "本次对话不属于任何项目。"
                )
            )
            if not scope["outside_projects"] and projects:
                parts.append(
                    say(
                        "You can still ask about project progress.",
                        "你仍可直接询问项目进展。",
                    )
                )
        elif session_project:
            matching = next((p for p in allowed if p["id"] == session_project), None)
            if matching:
                label = project_name(matching)
                parts.append(
                    say(
                        f"This conversation is eligible for automatic memory in {label or 'its project'}.",
                        f"这段对话已关联{label or '当前项目'}，符合自动记录条件。",
                    )
                )
            else:
                parts.append(
                    say(
                        "Automatic memory is paused for this project.",
                        "当前项目不可写或不在原范围内，记录已暂停。",
                    )
                )
        elif ids is None:
            parts.append(
                say(
                    "New conversations in linked repositories or folders can be recorded in projects you can edit, including projects you join later.",
                    "在项目关联的仓库或目录里新开的对话，可自动记录到你能编辑的对应项目，包括以后加入的项目。",
                )
            )
        elif not allowed:
            parts.append(
                say(
                    "No project is currently eligible for automatic memory.",
                    "当前没有已获自动记忆权限的项目。",
                )
            )
        else:
            labels = [project_name(p) for p in allowed]
            names = (
                say(", ", "、").join(labels)
                if len(labels) <= 3 and all(labels) and len(set(labels)) == len(labels)
                else say(
                    f"{len(labels)} approved projects", f"{len(labels)} 个已授权项目"
                )
            )
            parts.append(
                say(
                    f"Project memory is limited to conversations matching {names}.",
                    f"项目记忆仅适用于匹配{names}的对话。",
                )
            )
        parts.append(
            say(
                "Personal memory outside projects is allowed.", "已允许项目外个人记忆。"
            )
            if scope["outside_projects"]
            else say(
                "Personal memory outside projects is off.", "项目外的对话不会自动记录。"
            )
        )
    return ("" if zh else " ").join(parts)
