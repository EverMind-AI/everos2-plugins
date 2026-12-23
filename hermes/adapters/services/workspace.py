"""Translate project operations into authenticated API requests."""

from __future__ import annotations

import os
from urllib.parse import quote, urlencode

from ...core.project.workspace import WorkspaceError
from ...ports.client import SHORT_TIMEOUT_S, EverosError
from ...ports.memory import Record
from ...ports.workspace import ObservedRead
from .connectors import _FIELDS, _summary, connector_progress
from .endpoints import configured_endpoints, valid_gateway
from .memory import Everos2Client, MemoryOperations, workspace_request
from .project_sources import project_sources
from .registry import service_for


def _project(pid: str) -> str:
    return "/projects/" + quote(pid, safe="")


def _connector(cid: str) -> str:
    return "/connectors/" + quote(cid, safe="")


class ProjectOperations:
    def __init__(self, client: MemoryOperations | Everos2Client) -> None:
        self._client = client

    def project(self, pid: str) -> Record:
        return workspace_request(self._client, "GET", _project(pid))

    def latest_application(self, pid: str) -> str | None:
        """The applicant endpoint returns up to fifty rows, newest first."""
        target = self._client.url
        gateway, _ = configured_endpoints(os.environ)
        if not valid_gateway(gateway, target):
            return None
        path = service_for(target, gateway).own_requests_path
        if not path:
            return None
        response = workspace_request(self._client, "GET", path, timeout=SHORT_TIMEOUT_S)
        rows = response.get("items") if isinstance(response, dict) else None
        if not isinstance(rows, list):
            return None
        for row in rows[:50]:
            if not isinstance(row, dict):
                return None
            if row.get("project_id") == pid:
                status = row.get("status")
                if status == "pending":
                    return "pending_approval"
                return status if status in ("approved", "rejected") else None
        return None

    def introduction(self, pid: str, prior: ObservedRead | None = None) -> Record:
        return project_sources(self._client, pid, prior)

    def create(self, name: str) -> Record:
        return workspace_request(self._client, "POST", "/projects", {"name": name})

    def attach(self, pid: str, anchor: Record) -> None:
        workspace_request(self._client, "POST", _project(pid) + "/anchors", anchor)

    def settings(self, pid: str, feature: str) -> Record:
        return workspace_request(
            self._client, "GET", "/collab" + _project(pid) + "/" + feature
        )

    def configure(self, pid: str, feature: str, settings: Record) -> None:
        workspace_request(
            self._client, "PUT", "/collab" + _project(pid) + "/" + feature, settings
        )

    def progress(self, pid: str) -> Record:
        def read(suffix: str) -> Record | None:
            try:
                return workspace_request(
                    self._client, "GET", "/collab" + _project(pid) + suffix
                )
            except EverosError:
                return None

        cold = read("/coldstart")
        wiki = read("/wiki-compile/config")
        return connector_progress(cold, wiki)

    def connectors(self, pid: str) -> list[Record]:
        return workspace_request(self._client, "GET", _project(pid) + "/connectors")[
            "items"
        ]

    def sources(self) -> list[str]:
        kinds = workspace_request(self._client, "GET", "/connector-kinds")["items"]
        return [kind["kind"] for kind in kinds if kind["kind"] in _FIELDS]

    def summarize(self, row: Record) -> Record:
        return _summary(row)

    def create_connector(self, pid: str, draft: Record) -> Record:
        return workspace_request(
            self._client, "POST", _project(pid) + "/connectors", draft
        )

    def connector(self, cid: str) -> Record:
        return workspace_request(self._client, "GET", _connector(cid))

    def check(self, cid: str) -> bool:
        return workspace_request(self._client, "POST", _connector(cid) + "/check", {})[
            "ok"
        ]

    def browse(self, cid: str, query: str, parent: str) -> Record:
        params = urlencode({"q": query, "parent": parent})
        return workspace_request(
            self._client, "GET", _connector(cid) + "/browse?" + params
        )

    def select(self, row: Record, selection: str, scope: list[str]) -> Record | None:
        if row["source"] not in _FIELDS:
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
        if selection in scope:
            return None
        return {"config": {field: [*row["config"].get(field, []), item]}}

    def update(self, cid: str, change: Record) -> Record:
        return workspace_request(self._client, "POST", _connector(cid), change)

    def sync(self, cid: str) -> str:
        return workspace_request(self._client, "POST", _connector(cid) + "/sync", {})[
            "task_id"
        ]


class WorkspaceAPI(ProjectOperations):
    """Compatibility for direct users of the original adapter."""

    def __init__(self, client: Everos2Client) -> None:
        super().__init__(client)
        self.client = client
