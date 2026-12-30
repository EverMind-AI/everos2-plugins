"""Only an approved local action can add a location. Source hints are advisory."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from ..core.project.anchors import match_project_anchors
from ..core.project.workspace import WorkspaceError
from ..ports.client import EverosError, SHORT_TIMEOUT_S


def digests(anchors):
    return [hashlib.sha256(anchor.encode()).hexdigest() for anchor in anchors]


def local_project(local, server, identity, anchors, team):
    rows = local.links(server, identity.get("space_id"), identity["subject"]["id"])
    return _local_match(local, identity, anchors, team, rows)


def _local_match(
    local: Any, identity: dict, anchors: list[str], team: str | None, rows: list[dict]
) -> str | None:
    if not rows:
        return None
    root = Path(anchors[-1].removeprefix("path="))
    origin = digests(anchors)[0] if anchors[0].startswith("git_remote=") else None
    for path in (root, *root.parents):
        row = next((r for r in rows if r["path"] == str(path)), None)
        if not row:
            continue
        if path != root and (
            not row["children"] or row["git"] or local.folder(str(root))["git"]
        ):
            return None
        current = local.folder(str(path))
        pid = row["project"]
        if (
            current["identity"] != row["identity"]
            or row["origin"] != origin
            or current["git"] != row["git"]
            or team
            and pid != team
            or not any(
                p["id"] == pid and not p.get("archived_at")
                for p in identity["projects"]
            )
        ):
            raise EverosError("Conflicting or unavailable local project")
        return pid
    return None


def manage(ws: Any, cwd: str | None):
    args = ws.args
    action = args["action"]
    local = ws.ports.local
    pid = args.get("project_id")
    member = next((p for p in ws.projects if p["id"] == pid), None)
    if (
        not member
        or "name" in args
        or args.get("descendants", "include") not in ("include", "exact")
    ):
        raise WorkspaceError("Choose a current project and a valid folder scope.")
    root = local.folder(args.get("cwd") or cwd)
    owner = (ws.client.url, ws.identity.get("space_id"), ws.identity["subject_id"])
    rows = local.links(*owner)
    plan = {
        "action": action,
        "folder": root["path"],
        "project": member["name"],
        "project_id": pid,
    }
    discovery = action == "discover_local"
    if discovery:
        if preview := ws._plan(
            {
                **plan,
                "scope": "Directory names and Git metadata only. No files or chats.",
            },
            root,
        ):
            return preview
        paths, truncated = local.discover(root["path"])
    else:
        paths = json.loads(args.get("selection", '["."]'))
        if not isinstance(paths, list) or not 1 <= len(paths) <= 40:
            raise WorkspaceError("Select relative workspace folders.")
    projects = [ws.api.project(p["id"]) for p in ws.projects]
    if any(
        p.get("id") != m["id"] or p.get("archived_at")
        for p, m in zip(projects, ws.projects)
    ):
        raise WorkspaceError("Project unavailable.")
    target = next(p for p in projects if p["id"] == pid)
    identity = {"space_id": owner[1], "subject": {"id": owner[2]}, "projects": projects}

    def classify(
        path: str, links: list[dict], *, strict: bool
    ) -> tuple[str, list[str], str | None, str | None, str | None]:
        try:
            anchors = local.resolve_anchors(path)
            matched = match_project_anchors(anchors, projects)
            if not matched or anchors[-1] != "path=" + path:
                raise EverosError("Choose a repository root.")
            team = matched[0]
            linked = _local_match(local, identity, anchors, team, links)
            origin = (
                digests(anchors)[0] if anchors[0].startswith("git_remote=") else None
            )
            if (team or linked) and (team or linked) != pid:
                raise EverosError("Different project")
            status = (
                "linked"
                if team
                else "local_link"
                if linked
                else "candidate"
                if origin and origin in target.get("repository_hints", [])
                else "unlinked"
            )
        except (EverosError, ValueError, OSError):
            if strict:
                raise WorkspaceError(
                    "Verify the folder and resolve any conflicting links."
                ) from None
            return "conflict", [], None, None, None
        return status, anchors, team, linked, origin

    updated = list(rows)
    locations = []
    resolved = {}
    seen = set()
    unlink = action == "unlink_local"
    for relative in paths:
        if not isinstance(relative, str) or not relative.strip():
            raise WorkspaceError("Choose a folder.")
        item = local.folder(root["path"], relative)
        path = item["path"]
        if path in seen:
            raise WorkspaceError("Choose separate directories.")
        seen.add(path)
        resolved[relative] = path
        if unlink:
            old = next(
                (r for r in updated if r["path"] == path and r["project"] == pid), None
            )
            if not old:
                raise WorkspaceError("Choose an existing local link.")
            updated.remove(old)
            status = classify(path, rows, strict=False)[0]
            locations.append({"path": relative, "status": status})
            continue
        status, anchors, team, linked, origin = classify(
            path, rows, strict=not discovery
        )
        locations.append({"path": relative, "status": status})
        if discovery or team:
            continue
        if (
            ws.client.location_check(
                anchor_hashes=digests(anchors), timeout=SHORT_TIMEOUT_S
            )
            is not None
        ):
            raise WorkspaceError("Location restricted or unverified.")
        if not linked:
            updated.append(
                {
                    **item,
                    "origin": origin,
                    "project": pid,
                    "children": not item["git"] and args.get("descendants") != "exact",
                }
            )
    if discovery:
        return {"repositories": locations, "truncated": truncated, "changed": False}
    if rows == updated:
        return {"status": "already_linked", "locations": locations}
    plan.update(
        locations=locations,
        descendants=args.get("descendants", "include"),
        effect="This device only. New chats follow project settings. Nested repositories excluded. No history import.",
    )
    if preview := ws._plan(plan, {"before": rows, "after": updated, "root": root}):
        return preview
    local.links(*owner, (rows, updated))
    return {
        "status": "unlinked" if unlink else "linked",
        "locations": [
            {**row, "status": classify(resolved[row["path"]], updated, strict=False)[0]}
            for row in locations
        ],
        "existing_chats": "unchanged",
    }
