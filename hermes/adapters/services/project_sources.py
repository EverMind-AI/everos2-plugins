"""Read a project's home and two recent task headers, without a conversation or cursor."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

from ...core.onboarding.credentials import private_label
from ...core.project.introduction import project_introduction
from ...ports.client import EverosError
from ...ports.memory import Record
from ...ports.workspace import ObservedRead
from .mcp import project_material
from .memory import Everos2Client, MemoryOperations, workspace_request
from .privacy import FORMATS, includes_credential


def _available_board(row: Record, args: Record) -> bool:
    tasks = row.get("tasks")
    return bool(
        isinstance(tasks, dict)
        and tasks.get("view") != "summary"
        and isinstance(tasks.get("items"), list)
        and (
            tasks["items"]
            or args.keys()
            <= {"project_id", "view", "section", "sort", "limit", "session"}
        )
    )


def project_sources(
    client: MemoryOperations | Everos2Client, pid: str, prior: ObservedRead | None
) -> Record:
    """Reuse a completed read for this project. Never infer a target from the current directory."""

    def sensitive(text: str) -> bool:
        return bool(
            client.key
            and client.key in text
            or private_label(FORMATS, text)
            or includes_credential(text)
        )

    def read(tool: str, **args: object) -> Record | None:
        reply = client.call_mcp_tool(tool, {"project_id": pid, **args}, timeout=2.0)
        return project_material(reply)

    wiki = board = None
    if prior:
        name, args, response = prior
        value = project_material(response)
        if value and (
            value.get("denied") or value.get("project_id") not in (None, pid)
        ):
            return {}
        if value and value.get("project_id") == pid:
            if name == "read" and value.get("kind") == "wiki_index":
                wiki = value
            elif name == "board" and _available_board(value, args):
                board = value

    # Neither response can be released before both checks for refusal have run.
    with ThreadPoolExecutor(max_workers=2) as pool:
        home = None if wiki else pool.submit(read, "read", ref="wiki:index.md")
        tasks = (
            None
            if board
            else pool.submit(
                read,
                "board",
                section="tasks",
                view="compact",
                sort="updated_desc",
                limit=2,
            )
        )
        if home is not None:
            wiki = home.result()
        if tasks is not None:
            board = tasks.result()
    if wiki and wiki.get("denied") and board and board.get("denied"):
        # Only a verified project setting distinguishes disabled tools from denial.
        try:
            settings = workspace_request(
                client,
                "GET",
                f"/collab/projects/{quote(pid, safe='')}/mcp",
                timeout=2.0,
            )
        except (EverosError, OSError, ValueError):
            settings = None
        if isinstance(settings, dict) and settings.get("on") is False:
            return {"source_status": "tools_off", "sources": []}
    return project_introduction(pid, wiki, board, sensitive)
