"""Prepare a manual /new and restrict task calls during both handoff turns."""

from __future__ import annotations

from dataclasses import dataclass

from ....core.memory.scope import verified_projects, writable
from ....core.project.destination import embedded_session
from ....core.tools.handoff import PROMPT, Pending, can_accept, pending
from ....ports.client import EverosError
from ....ports.memory import HandoffClient
from .transcript import _host_has_earlier_turn

STOP = "无法核对本人、项目或待接手任务，未领取。请检查项目和交接状态。"


@dataclass(frozen=True)
class Claim:
    generation: int
    session: str
    snapshot: Pending
    task: str


def prepare(
    provider,
    client: HandoffClient,
    sid,
    esid,
    project,
    gen,
    request,
    destination,
    fresh,
    remaining,
):
    if not project or not esid or not client.verified_owner:
        return STOP
    if destination and (
        destination[1] != project
        or not fresh
        or _host_has_earlier_turn(sid, provider._hermes_home, before_reply=True)
    ):
        return "请在同一项目单独运行 /new，再在新会话中发送接手首句。未领取。"
    nav = client.navigation(project, esid, timeout=remaining(2.5))
    snapshot = pending(client.verified_owner, project, nav)
    if not snapshot:
        return STOP
    requested = request[1] if request else destination[2]
    with provider._lock:
        previous = provider._pending_handoffs.get(sid)
        if provider._cfg_gen != gen or provider._session_id != sid:
            return STOP
        if not previous:
            provider._pending_handoffs[sid] = snapshot
    task = snapshot.select(requested, previous)
    if not task:
        if not requested and len(snapshot.ids) > 1:
            return "请指定一项，回复「新会话接手 task:任务ID」。未领取。\n" + "、".join(
                "task:" + tid for tid in snapshot.ids[:10]
            )
        return STOP
    if not can_accept(snapshot, task, client.collab_task(task, timeout=remaining(2.5))):
        return STOP
    if request:
        return (
            "原会话未领取。请先复制下方首句，在同一账号和项目中单独运行\n/new\n"
            "确认切换到新会话后，粘贴并发送以下首句。\n" + PROMPT.format(project, task)
        )
    with provider._lock:
        if provider._cfg_gen != gen or provider._session_id != sid:
            return STOP
        provider._handoff_turn[sid] = Claim(gen, esid, snapshot, task)
    return f"请核对看板和任务详情，只允许使用本会话 {esid} 领取 task:{task}。"


def allow_claim(
    client: HandoffClient, guard: Claim | None, gen, sid, state, tool, args
):
    if not guard or tool != "task":
        return False
    esid, snapshot, task = guard.session, guard.snapshot, guard.task
    if (
        gen != guard.generation
        or state.get("engine_id") != esid
        or state.get("project_id") != snapshot.project
        or not state.get("upload")
        or state.get("target_paused")
        or state.get("destination") == "personal"
        or args
        != {
            "action": "update",
            "id": task,
            "status": "in_progress",
            "project_id": snapshot.project,
            "session": esid,
        }
    ):
        return False
    try:
        identity = client.me(session_id=esid, timeout=2.5)
        _, session = embedded_session(identity, esid)
        if (
            not session
            or session.get("project_id") != snapshot.project
            or client.verified_owner != snapshot.owner
            or not any(
                p["id"] == snapshot.project and writable(p)
                for p in verified_projects(identity)
            )
        ):
            return False
        nav = client.navigation(snapshot.project, esid, timeout=2.5)
        current = pending(client.verified_owner, snapshot.project, nav)
        return bool(
            current
            and current.select(task, snapshot)
            and can_accept(current, task, client.collab_task(task, timeout=2.5))
            and client.capture_state(sid)["privacy_gen"] == state["privacy_gen"]
        )
    except (EverosError, OSError):
        return False
