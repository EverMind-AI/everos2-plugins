"""User-visible identity, destination and recording notices."""

from __future__ import annotations

import locale as _locale
import os
import re
from collections.abc import Callable, Mapping
from typing import Any

from ....core.memory.scope import effective_project_mode, memory_policy
from ....core.project.access import valid_memberships

_SWITCH_HINT = (
    "This conversation belongs to your earlier EverOS account or destination. Automatic "
    "saving and recall are paused. Start a new conversation here or switch back. "
    "Paused turns will not be uploaded."
)


def prompt_language(
    lang: str, ui_locale: str | None = None, env: Mapping[str, str] = os.environ
) -> str:
    if lang in ("zh", "en"):
        return lang
    if isinstance(ui_locale, str):
        match = re.match(r"(zh|en)(?:[-_.]|$)", ui_locale.strip(), re.I)
        if match:
            return match.group(1).lower()
    explicit = env.get("LC_ALL") or env.get("LC_MESSAGES") or env.get("LANG") or ""
    if not explicit and env is os.environ:
        explicit = _locale.getlocale()[0] or ""
    return "zh" if re.match(r"zh(?:[-_.]|$)", explicit, re.I) else "en"


def use_chinese(lang: str, env: Mapping[str, str] = os.environ) -> bool:
    return prompt_language(lang, env=env) == "zh"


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


def pause_message(reason: str, *, zh: bool = False) -> str:
    if reason == "read_only":
        return (
            "EverOS 提示：当前项目为只读模式——助手会自动参考本项目历史与你的个人习惯，但本次对话仅留本机、不保存。如需调整，请前往 EverOS「设置 → 自动记忆」。"
            if zh
            else "EverOS: this project is in read-only mode — your assistant references project history and personal habits, while this chat stays local and is not saved. Adjust in EverOS Settings → Automatic memory."
        )
    if reason == "outside":
        return (
            "EverOS 提示：你的「非项目文件夹（个人记忆）」开关已关闭，本次对话仅留本机、不保存。如需开启，请前往 EverOS「设置 → 自动记忆」。"
            if zh
            else "EverOS: personal memory outside projects is off, so this chat stays local and is not saved. Enable it in EverOS Settings → Automatic memory."
        )
    if reason == "project_off":
        return (
            "EverOS 提示：当前项目的自动记忆已关闭，本次对话仅留本机，不参考历史也不保存。如需开启，请前往 EverOS「设置 → 自动记忆」。"
            if zh
            else "EverOS: automatic memory is turned off for this project, so this chat stays local with no recall or saving. Change it in EverOS Settings → Automatic memory."
        )
    return recording_notice(reason, zh=zh)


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
    paused: bool = False,
    observed: bool = False,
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
        return ("" if zh else " ").join(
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
        collab = [p for p in projects if effective_project_mode(scope, p) == "collab"]
        if paused:
            parts.append(
                say(
                    "Automatic memory is off for this conversation (explicit tools remain available within session scope).",
                    "本会话的自动记忆已关闭（显式工具仍可在会话范围内使用）。",
                )
            )
        elif personal:
            parts.append(
                say(
                    "This chat stays personal. It is not assigned to a team project.",
                    "当前对话归个人，不会记入团队项目。",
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
            policy = memory_policy(scope, projects, session_project)
            matching = next((p for p in projects if p["id"] == session_project), None)
            label = project_name(matching) if matching else ""
            if policy["mode"] == "collab":
                parts.append(
                    say(
                        f"This chat is in {label or 'its project'}.",
                        f"当前对话属于{label or '该项目'}。",
                    )
                )
                parts.append(
                    say(
                        "Automatic saving and recall have both run in this chat.",
                        "已确认自动保存和回忆都在本次对话中运行。",
                    )
                    if observed
                    else say(
                        "Automatic saving and recall have yet to be verified together in this chat.",
                        "尚未确认本次对话的自动保存和回忆都已运行。",
                    )
                )
            elif policy["mode"] == "readonly":
                parts.append(
                    say(
                        f"{label or 'This project'} is in read-only mode. Automatic saving is off.",
                        f"{label or '本项目'}当前为只读，不会自动保存对话。",
                    )
                )
            else:
                parts.append(
                    say(
                        f"Automatic memory is off for {label or 'this project'}.",
                        f"{label or '本项目'}的自动记忆已关闭。",
                    )
                )
        elif collab:
            parts.append(
                say(
                    f"Collaborative memory is on for {len(collab)} project{'' if len(collab) == 1 else 's'} (adjust in Settings → Automatic memory).",
                    f"已开启协作读写的项目共 {len(collab)} 个（可在「设置 → 自动记忆」按项目调整）。",
                )
            )
        elif not projects:
            parts.append(say("No team projects joined yet.", "暂未加入团队项目。"))
        else:
            parts.append(
                say(
                    "No team project currently has collaborative writing enabled.",
                    "当前没有开启协作读写的团队项目。",
                )
            )
        parts.append(
            say(
                "Personal memory outside projects is on.",
                "非项目文件夹（个人记忆）已开启。",
            )
            if scope["outside_projects"]
            else say(
                "Personal memory outside projects is off.",
                "非项目文件夹（个人记忆）已关闭。",
            )
        )
    return ("" if zh else " ").join(parts)
