"""Only a current, named transfer can be accepted in a fresh conversation."""

from __future__ import annotations

import re
from dataclasses import dataclass

from ..connection.sessions import valid_client_id

_ID = r"[A-Za-z0-9_-]{1,64}"
REQUEST = re.compile(
    rf"(?:新会话接手|新对话接手|新对话接受)(?:[ \t]+task:({_ID}))?[。！!]?"
)
PROMPT = (
    "请在这里核对项目 {} 的 task:{} 是否仍待我接手，确认后用本会话领取并继续。"
    "请先用看板和任务详情核对，若项目、接收人、待接手状态不符或已有持有人，请停止。禁止强制领取。"
)
DESTINATION = re.compile(PROMPT.format(f"({_ID})", f"({_ID})"))


@dataclass(frozen=True)
class Pending:
    owner: tuple[str, str | None]
    project: str
    ids: tuple[str, ...]

    def select(self, requested: str | None, previous: Pending | None) -> str | None:
        if not requested and len(self.ids) != 1:
            return None
        task = requested or self.ids[0]
        if previous and (
            self.project != previous.project
            or self.owner != previous.owner
            or task not in previous.ids
            or (not requested and previous.ids != self.ids)
        ):
            return None
        return task if self.ids.count(task) == 1 else None


def pending(owner, project, nav) -> Pending | None:
    rows = nav.get("handoffs")
    if not owner or not valid_client_id(project) or not isinstance(rows, list):
        return None
    if not all(
        isinstance(row, dict) and valid_client_id(row.get("task_id")) for row in rows
    ):
        return None
    return Pending(owner, project, tuple(row["task_id"] for row in rows))


def can_accept(snapshot: Pending, task: str, detail: dict) -> bool:
    transfer = detail.get("handoff")
    return (
        detail.get("id") == task
        and detail.get("project_id") == snapshot.project
        and detail.get("status") == "pending_handoff"
        and not detail.get("readonly")
        and "holder" in detail
        and detail["holder"] is None
        and not detail.get("holder_session_id")
        and isinstance(transfer, dict)
        and transfer.get("to_subject_id") == snapshot.owner[0]
        and bool(detail.get("assignee"))
        and detail["assignee"] in (snapshot.owner[0], transfer.get("to_name"))
    )
