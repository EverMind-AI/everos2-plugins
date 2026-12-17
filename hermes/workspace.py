"""Personal-key project setup and source management for the standalone Hermes plugin."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

from .client import Everos2Client, EverosError, includes_credential, resolve_anchors

_FIELDS = {
    "github": "repos",
    "gitlab": "projects",
    "confluence": "scope",
    "jira": "projects",
    "slack": "channels",
    "gdocs": "folders",
    "gdrive": "folders",
    "feishu": "chats",
    "feishu_docs": "folders",
    "linear": "teams",
    "notion": "pages",
    "tanka": "groups",
    "zoom": "users",
}
_ACTIONS = [
    "list",
    "create",
    "check",
    "browse",
    "select",
    "preview",
    "sync",
    "status",
    "pause",
]


def _tool(name: str, description: str, params: str) -> dict[str, Any]:
    fields = {k: {"type": "string"} for k in params.split()}
    if "action" in fields:
        fields["action"] = {"type": "string", "enum": _ACTIONS}
    return {
        "name": name,
        "description": description
        + " For writes, first show the plan and only repeat with confirm after user approval.",
        "parameters": {
            "type": "object",
            "properties": fields,
            "additionalProperties": False,
            "required": ["action"] if "action" in fields else [],
        },
    }


PROJECT_TOOLS = [
    _tool(
        "everos_project_init",
        "Initialize the current repository. Review location and project tools, group chat and agent memory settings.",
        "name project_id cwd confirm",
    ),
    _tool(
        "everos_connector",
        "List projects, then list sources by project. Create paused, authorize in project settings only, check, browse, select an ID, preview, inspect status, sync into the project. Never send secrets.",
        "action project_id connector_id source name query parent selection confirm",
    ),
]


class WorkspaceError(Exception):
    """Only safe, local instructions may be returned to the model."""


def _summary(row: dict[str, Any]) -> dict[str, Any]:
    config = row.get("config") or {}
    fields = (
        ("scope", "spaces", "pages")
        if row["source"] == "confluence"
        else (_FIELDS.get(row["source"]),)
    )
    scope = [
        item if isinstance(item, str) else f"{item['type']}:{item['id']}"
        for field in fields
        for item in (config.get(field) or [])
        if isinstance(item, (str, dict))
    ]
    runs = [
        {
            key: r.get(key)
            for key in (
                "ok",
                "observed",
                "accepted",
                "duplicates",
                "started_at",
                "task_id",
                "skipped",
            )
        }
        for r in (row.get("runs") or [])[:3]
    ]
    return {
        **{
            key: row.get(key)
            for key in (
                "id",
                "name",
                "source",
                "mode",
                "every_minutes",
                "has_credentials",
                "health",
            )
        },
        "scope": scope,
        "runs": runs,
    }


class Workspace:
    def __init__(
        self, client: Everos2Client, identity: dict[str, Any], pinned: str | None
    ):
        self.client = client
        self.projects = [
            p for p in identity.get("projects", []) if not p.get("archived_at")
        ]
        self.identity = {
            **({"space_id": identity["space_id"]} if identity.get("space_id") else {}),
            "subject_id": identity["subject"]["id"],
            "server": client.url,
        }
        self.pinned = pinned

    def run(self, tool: str, args: dict[str, str], cwd: str | None) -> dict[str, Any]:
        spec = next(t["parameters"] for t in PROJECT_TOOLS if t["name"] == tool)
        if includes_credential(args) or any(
            k not in spec["properties"] or not isinstance(v, str) or len(v) > 1024
            for k, v in args.items()
        ):
            raise WorkspaceError("Invalid arguments. Do not send credentials.")
        if (
            self.pinned
            and tool == "everos_connector"
            and args.get("action") == "list"
            and not args.get("project_id")
        ):
            return {
                "projects": [
                    {k: p.get(k) for k in ("id", "name", "access")}
                    for p in self.projects
                    if p["id"] == self.pinned
                ]
            }
        if self.pinned and self.pinned != args.get("project_id"):
            raise WorkspaceError("Use the current project ID or start a new session.")
        self.args = args
        if tool == "everos_project_init":
            return self._init_project(cwd)
        if args.get("action") not in _ACTIONS:
            raise WorkspaceError("Choose a connector action.")
        return self._connector()

    def _plan(
        self, plan: dict[str, Any], config: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        payload = json.dumps(
            [self.identity, self.args.get("action"), plan, config], sort_keys=True
        )
        token = hmac.new(
            self.client.key.encode(), payload.encode(), hashlib.sha256
        ).hexdigest()[:24]
        confirm = self.args.get("confirm")
        if not confirm:
            return {**self.identity, "plan": plan, "confirm": token}
        if confirm != token:
            raise WorkspaceError("Target or plan changed. Review again.")
        return None

    def _init_project(self, cwd: str | None) -> dict[str, Any]:
        cwd = cwd or self.args.get("cwd")
        if (
            not cwd
            or not Path(cwd).is_absolute()
            or not Path(cwd).is_dir()
            or Path(cwd).parent == Path(cwd)
        ):
            raise WorkspaceError("Open the working directory first.")
        if (
            "cwd" in self.args
            and Path(self.args["cwd"]).resolve() != Path(cwd).resolve()
        ):
            raise WorkspaceError("Working directory changed.")
        anchors = resolve_anchors(cwd)
        if not anchors or re.search(r"[?#@\r\n]", anchors[0]):
            raise WorkspaceError(
                "Check the repository origin for embedded credentials."
            )
        kind, value = anchors[0].split("=", 1)
        anchor = {"kind": kind, "value": value}
        ask = self.client.workspace
        name = self.args.get("name", "").strip() or Path(value).name
        if not name or len(name) > 128 or "\n" in name:
            raise WorkspaceError("Choose a short project name.")

        def bound(row: dict[str, Any]) -> bool:
            return any(
                a["kind"] == kind and a["value"] == value
                for a in row.get("anchors") or []
            )

        matched = [
            p
            for p in self.projects
            if bound(ask("GET", "/projects/" + quote(p["id"], safe="")))
        ]
        candidates = matched or [p for p in self.projects if p["name"] == name]
        if len(candidates) > 1 or (
            matched and self.args.get("name") and matched[0]["name"] != name
        ):
            raise WorkspaceError(
                "Ambiguous or conflicting project. Check this repository's location."
            )
        project = candidates[0] if candidates else {"name": name}
        pid = project.get("id")
        if self.args.get("project_id") and pid != self.args["project_id"]:
            raise WorkspaceError("Project and workspace must match.")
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
            made = ask("POST", "/projects", {"name": name})
            if not made.get("created"):
                raise WorkspaceError("Name in use. Check projects again.")
            pid = made["id"]
        root = "/projects/" + quote(pid, safe="")
        if not matched:
            ask("POST", root + "/anchors", anchor)
        if not bound(ask("GET", root)):
            raise WorkspaceError(
                "Location not verified. Review the project before retrying."
            )
        for feature, settings in features.items():
            route = "/collab" + root + "/" + feature
            if not settings.items() <= ask("GET", route).items():
                ask("PUT", route, settings)
                if not settings.items() <= ask("GET", route).items():
                    raise WorkspaceError("Project settings could not be verified.")
        return {
            "verified": True,
            "project": project["name"],
            "project_id": pid,
            "anchor": anchor,
            "enabled": features,
        }

    def _progress(self, root: str) -> dict[str, Any]:
        def read(suffix: str) -> dict[str, Any] | None:
            try:
                return self.client.workspace("GET", "/collab" + root + suffix)
            except EverosError:
                return None

        cold = read("/coldstart")
        wiki = read("/wiki-compile/config")
        next_steps = []
        if cold and cold.get("held"):
            next_steps.append("Publish the project introduction to release extraction.")
        if wiki and wiki.get("memory") == "knowledge":
            next_steps.append(
                "Repository snapshots are outside the knowledge-only Wiki scope. Review scope with the admin."
            )
        return {
            "extraction": {
                **cold["extraction"],
                "sources": cold["sources"],
                "held": cold["held"],
            }
            if cold
            else None,
            "wiki": {
                "scope": wiki["memory"],
                "eligible": wiki["sources"],
                "pending": wiki["pending"],
                "pages": wiki["pages"],
                "auto": wiki["auto"],
            }
            if wiki
            else None,
            "next": next_steps,
        }

    def _connector(self) -> dict[str, Any]:
        args = self.args
        pid = args.get("project_id")
        cid = args.get("connector_id")
        action = args["action"]
        ask = self.client.workspace
        if not pid and action == "list":
            return {
                "projects": [
                    {k: p.get(k) for k in ("id", "name", "access")}
                    for p in self.projects
                ]
            }
        project = next((p for p in self.projects if p["id"] == pid), None)
        if not project or not pid:
            raise WorkspaceError("Select an accessible project from list.")
        target = {"project_id": pid, "project": project["name"]}
        root = "/projects/" + quote(pid, safe="")
        collection = root + "/connectors"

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
            rows = [owned(r) for r in ask("GET", collection)["items"]]
            kinds = [
                k["kind"]
                for k in ask("GET", "/connector-kinds")["items"]
                if k["kind"] in _FIELDS
            ]
            if action == "list":
                return {
                    **target,
                    "kinds": kinds,
                    "connectors": list(map(_summary, rows)),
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
                    "connector": _summary(matches[0]),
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
                "connector": _summary(owned(ask("POST", collection, draft))),
                "authorize": auth,
            }
        if not cid or not re.fullmatch(r"[\w-]+", cid):
            raise WorkspaceError("Choose a listed connector.")
        route = "/connectors/" + cid
        row = owned(ask("GET", route))
        current = _summary(row)
        if action == "status":
            result = self._progress(root)
            if current["runs"] and (current["runs"][0]["skipped"] or {}).get(
                "registered_elsewhere"
            ):
                result["next"].append(
                    "This source is already registered by another connector."
                )
            return {**target, "connector": current, **result, "authorize": auth}
        if action == "check":
            valid = ask("POST", route + "/check", {})["ok"]
            return {"ok": valid, "next": "Browse and select scope." if valid else auth}
        if action == "browse":
            params = urlencode(
                {"q": args.get("query", ""), "parent": args.get("parent", "")}
            )
            reply = ask("GET", route + "/browse?" + params)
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
            if row["mode"] != "paused" or not selection or row["source"] not in _FIELDS:
                raise WorkspaceError("Select one ID for a paused source.")
            field = _FIELDS[row["source"]]
            item: str | dict[str, str] = selection
            if row["source"] == "confluence":
                kind, _, value = selection.partition(":")
                if not value or kind not in ("space", "page"):
                    raise WorkspaceError("Choose a page or space.")
                item = {
                    "type": kind,
                    "id": value.split(":")[0] if kind == "space" else value,
                }
                selection = kind + ":" + item["id"]
            if selection in current["scope"]:
                return {**target, "connector": current}
            change = {"config": {field: [*row["config"].get(field, []), item]}}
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
            row = owned(ask("PATCH", route, change))
        if action in ("select", "pause"):
            return {**target, "connector": _summary(row)}
        if row["mode"] != change["mode"] or _summary(row)["scope"] != current["scope"]:
            raise WorkspaceError("Source changed. Check status.")
        return {
            **target,
            "task_id": ask("POST", route + "/sync", {})["task_id"],
            "next": "Check status for run results.",
        }
