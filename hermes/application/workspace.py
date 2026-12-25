"""Project setup, repository anchor and connector API operations."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..core.project.access import valid_memberships
from ..core.project.workspace import (
    _ACTIONS,
    WorkspaceError,
    review_plan,
    select_project,
)
from ..core.tools.workspace import PROJECT_TOOLS
from ..ports.interaction import Interaction
from ..ports.onboarding import Onboarding
from .interaction import incomplete_choice
from .local_links import manage


class Workspace:
    def __init__(
        self,
        client: Any,
        identity: dict[str, Any],
        pinned: str | None,
        *,
        ports: Onboarding,
    ):
        self.client = client
        self.ports = ports
        self.api = ports.service.workspace(client)
        if not valid_memberships(identity):
            raise WorkspaceError(
                "Project access could not be verified. Check the connection and retry."
            )
        self.projects = [
            p for p in identity.get("projects", []) if not p.get("archived_at")
        ]
        self.identity = {
            **({"space_id": identity["space_id"]} if identity.get("space_id") else {}),
            "subject_id": identity["subject"]["id"],
            "server": client.url,
        }
        self.pinned = pinned

    def run(
        self,
        tool: str,
        args: dict[str, str],
        cwd: str | None,
        *,
        ask: Interaction | None = None,
        active: Callable[[], bool] | None = None,
        present: Callable[[str, str, Callable[[], bool]], bool] | None = None,
    ) -> dict[str, Any]:
        """An old preview token identifies the plan, never the user's choice."""
        args = dict(args)
        result = self._execute(tool, args, cwd)
        if not result.get("confirm") or not args.get("confirm"):
            return result
        unavailable = {
            "ok": False,
            "status": "unavailable",
            "message": "Confirmation unavailable. Nothing changed.",
        }
        if not ask or not active or not active():
            return unavailable
        if self.ports.service.includes_credential(
            result
        ) or self.client.key in json.dumps(result):
            raise WorkspaceError("Sensitive response omitted.")
        details = json.dumps(
            {**self.identity, "plan": result["plan"]}, ensure_ascii=False, indent=2
        )
        action = (
            args.get("action", "Set up project and memory sources")
            if tool == "everos_project_init"
            else "Connector: " + args["action"]
        )
        if args.get("action") == "sync":
            action += " (import for project members)"
        if args.get("action") == "preview":
            action += " (external read only)"
        choice = ask(details, action)

        def apply() -> dict[str, Any]:
            if not active():
                raise WorkspaceError(
                    "Conversation or connection changed. Review again."
                )
            checked = self.client.identity()
            if checked.get("management") or not active():
                raise WorkspaceError("Identity changed. Review again.")
            fresh = Workspace(self.client, checked, self.pinned, ports=self.ports)
            return fresh._execute(
                tool, args, cwd, approved=result["confirm"], active=active
            )

        if choice is True or choice == "accept":
            return apply()
        if choice == "cancel" or choice is False:
            return {
                "ok": True,
                "status": "cancelled",
                "message": "Cancelled. Nothing changed.",
            }
        if pending := incomplete_choice(
            str(choice) if choice is not None else "unanswered"
        ):
            return pending
        if (
            choice == "unavailable"
            and present
            and active()
            and present(details, action, lambda: bool(apply()))
        ):
            return {"ok": True, "status": "awaiting_confirmation", "submitted": False}
        return unavailable

    def _execute(
        self,
        tool: str,
        args: dict[str, str],
        cwd: str | None,
        *,
        approved: str | None = None,
        active: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        self._approved = approved
        self._active = active
        spec = next(t["parameters"] for t in PROJECT_TOOLS if t["name"] == tool)
        if self.ports.service.includes_credential(args) or any(
            k not in spec["properties"] or not isinstance(v, str) or len(v) > 1024
            for k, v in args.items()
        ):
            raise WorkspaceError("Invalid arguments. Do not send credentials.")
        if "confirm" in args and not re.fullmatch(r"[a-f0-9]{24}", args["confirm"]):
            raise WorkspaceError("Invalid plan value. Preview again.")
        # Resolve names from the verified /me response without reading sources
        # or changing the project that owns this conversation.
        if tool == "everos_connector" and args == {"action": "list"}:
            return {
                "projects": [
                    {k: p.get(k) for k in ("id", "name", "access")}
                    for p in self.projects
                ]
            }
        if self.pinned and self.pinned != args.get("project_id"):
            raise WorkspaceError("Use the current project ID or start a new session.")
        self.args = args
        if tool == "everos_project_init":
            if "action" in args:
                if (
                    args["action"] not in spec["properties"]["action"]["enum"]
                    or ("selection" in args and args["action"] == "discover_local")
                    or ("descendants" in args and args["action"] != "link_local")
                ):
                    raise WorkspaceError("Invalid local action.")
                try:
                    return manage(self, cwd)
                except (OSError, ValueError) as error:
                    raise WorkspaceError(
                        "Verify the location and review again."
                    ) from error
            if "selection" in args or "descendants" in args:
                raise WorkspaceError("Choose a local action.")
            return self._init_project(cwd)
        if args.get("action") not in _ACTIONS:
            raise WorkspaceError("Choose a connector action.")
        return self._connector()

    def _plan(
        self, plan: dict[str, Any], config: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        preview = review_plan(
            self.identity,
            self.client.key,
            self.args,
            plan,
            config,
            approved=self._approved,
        )
        if preview is None and (not self._active or not self._active()):
            raise WorkspaceError("Conversation or connection changed. Review again.")
        return preview

    def _init_project(self, cwd: str | None) -> dict[str, Any]:
        cwd = cwd or self.args.get("cwd")
        if not cwd:
            raise WorkspaceError("Open the working directory first.")
        anchors = self.ports.local.project_anchors(cwd, self.args.get("cwd"))
        if not anchors or re.search(r"[?#@\r\n]", anchors[0]):
            raise WorkspaceError(
                "Check the repository origin for embedded credentials."
            )
        kind, value = anchors[0].split("=", 1)
        anchor = {"kind": kind, "value": value}
        name = self.args.get("name", "").strip() or Path(value).name
        if not name or len(name) > 128 or "\n" in name:
            raise WorkspaceError("Choose a short project name.")

        def bound(row: dict[str, Any]) -> bool:
            return any(
                a["kind"] == kind and a["value"] == value
                for a in row.get("anchors") or []
            )

        matched = [p for p in self.projects if bound(self.api.project(p["id"]))]
        project = select_project(self.projects, matched, name, self.args)
        pid = project.get("id")
        features = {
            "readers": {"read_group_chats": True, "read_agent_memory": True},
            "mcp": {"on": True},
        }
        plan = self._plan(
            {
                "project": project["name"],
                "project_id": pid,
                "create": not pid,
                "attach": not matched,
                "anchor": anchor,
                "enable": features,
            }
        )
        if plan:
            return plan
        if not pid:
            made = self.api.create(name)
            if not made.get("created"):
                raise WorkspaceError("Name in use. Check projects again.")
            pid = made["id"]
        if not matched:
            self.api.attach(pid, anchor)
        if not bound(self.api.project(pid)):
            raise WorkspaceError(
                "Location not verified. Review the project before retrying."
            )
        for feature, settings in features.items():
            if not settings.items() <= self.api.settings(pid, feature).items():
                self.api.configure(pid, feature, settings)
                if not settings.items() <= self.api.settings(pid, feature).items():
                    raise WorkspaceError("Project settings could not be verified.")
        return {
            "verified": True,
            "project": project["name"],
            "project_id": pid,
            "anchor": anchor,
            "enabled": features,
        }

    def _connector(self) -> dict[str, Any]:
        args = self.args
        pid = args.get("project_id")
        cid = args.get("connector_id")
        action = args["action"]
        project = next((p for p in self.projects if p["id"] == pid), None)
        if not project or not pid:
            raise WorkspaceError("Select an accessible project from list.")
        target = {"project_id": pid, "project": project["name"]}

        def owned(row: dict[str, Any]) -> dict[str, Any]:
            if (
                row.get("project_id") != pid
                or not row.get("id")
                or (cid and cid != row["id"])
            ):
                raise WorkspaceError("Connector and project must match.")
            return row

        auth = "Authorize this provider only in project settings, never in chat."
        if action in ("list", "create"):
            if cid:
                raise WorkspaceError("Do not supply a connector ID for list/create.")
            rows = [owned(r) for r in self.api.connectors(pid)]
            kinds = self.api.sources()
            if action == "list":
                return {
                    **target,
                    "kinds": kinds,
                    "connectors": list(map(self.api.summarize, rows)),
                }
            source = args.get("source", "")
            if source not in kinds:
                raise WorkspaceError("Choose a listed provider.")
            name = args.get("name", "").strip() or source
            matches = [r for r in rows if (r.get("name") or r["source"]) == name]
            if matches:
                if len(matches) != 1 or matches[0]["source"] != source:
                    raise WorkspaceError("Choose a unique source name.")
                return {
                    **target,
                    "connector": self.api.summarize(matches[0]),
                    "reused": True,
                    "authorize": auth,
                }
            draft = {
                "name": name,
                "source": source,
                "mode": "paused",
                "every_minutes": 0,
            }
            return self._plan({**target, **draft}) or {
                **target,
                "connector": self.api.summarize(
                    owned(self.api.create_connector(pid, draft))
                ),
                "authorize": auth,
            }
        if not cid or not re.fullmatch(r"[\w-]+", cid):
            raise WorkspaceError("Choose a listed connector.")
        row = owned(self.api.connector(cid))
        current = self.api.summarize(row)
        if action == "status":
            result = self.api.progress(pid)
            if current["runs"] and (current["runs"][0]["skipped"] or {}).get(
                "registered_elsewhere"
            ):
                result["next"].append(
                    "This source is already registered by another connector."
                )
            return {**target, "connector": current, **result, "authorize": auth}
        if action == "check":
            valid = self.api.check(cid)
            return {"ok": valid, "next": "Browse and select scope." if valid else auth}
        if action == "browse":
            reply = self.api.browse(cid, args.get("query", ""), args.get("parent", ""))
            return {
                "nodes": [
                    {k: r.get(k) for k in ("id", "name", "selectable", "expandable")}
                    for r in reply["nodes"][:40]
                ],
                "more": reply.get("more") or len(reply["nodes"]) > 40,
            }
        if action != "pause" and any(r["ok"] is None for r in current["runs"]):
            raise WorkspaceError("Sync in progress.")
        if action == "select":
            selection = args.get("selection", "").strip()
            if row["mode"] != "paused" or not selection:
                raise WorkspaceError("Select one ID for a paused source.")
            change = self.api.select(row, selection, current["scope"])
            if change is None:
                return {**target, "connector": current}
        elif action == "pause":
            change = {"mode": "paused"}
        else:
            if not current["scope"]:
                raise WorkspaceError("Choose a source before syncing.")
            change = {"mode": "auto" if action == "sync" else "observe"}
            if row["mode"] != change["mode"] and row.get("every_minutes"):
                raise WorkspaceError("Review scheduled source settings first.")
        plan = self._plan(
            {**target, "current": current, "change": change, "action": action},
            row.get("config"),
        )
        if plan:
            return plan
        if change.get("mode") != row["mode"]:
            row = owned(self.api.update(cid, change))
        if action in ("select", "pause"):
            return {**target, "connector": self.api.summarize(row)}
        if (
            row["mode"] != change["mode"]
            or self.api.summarize(row)["scope"] != current["scope"]
        ):
            raise WorkspaceError("Source changed. Check status.")
        return {
            **target,
            "task_id": self.api.sync(cid),
            "next": "Check status for run results.",
        }
