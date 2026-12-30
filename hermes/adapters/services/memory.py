"""REST and MCP operations on a single endpoint using the selected identity."""

from __future__ import annotations

import os
import re
import time
import urllib.parse
from typing import Any, Literal

from ...core.connection.addresses import _origin
from ...core.connection.identity import valid_subject_id
from ...core.connection.sessions import session_id_for, valid_client_id
from ...core.memory.scope import valid_scope
from ...core.project.access import recording_pause
from ...core.project.anchors import (
    anchor_key,
    anchor_matches,
    matched_destination,
    valid_anchor_hashes,
    valid_project_anchors,
)
from ...infra.git import resolve_anchors
from ...infra.http import _http_json
from ...ports.client import (
    AGENT_NAME,
    DEFAULT_TIMEOUT_S,
    RECALL_TIMEOUT_S,
    SHORT_TIMEOUT_S,
    EverosError,
)
from ...ports.memory import (
    PermissionLostError,
    ResourceMissingError,
    SessionConflictError,
    SessionGoneError,
)
from ...ports.service import Record
from . import results
from .browser import login_endpoints
from .endpoints import configured_endpoints
from .mcp import public_message, tool_reply
from .privacy import includes_credential
from .registry import service_for


class Everos2Client:
    """Thin stdlib HTTP client for EverOS 2.0 REST + `/mcp` endpoints."""

    def __init__(self, url: str, key: str) -> None:
        self.url = url.rstrip("/")
        self.key = key
        self._rpc_seq = 1

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        out = {"authorization": f"Bearer {self.key}"}
        if extra:
            out.update(extra)
        return out

    def _api(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        timeout: float = DEFAULT_TIMEOUT_S,
        identity_headers: dict[str, str] | None = None,
        require_data: bool = False,
    ) -> Any:
        if body and includes_credential(body):
            raise EverosError(
                "Remove credentials from the input.",
                status=400,
                code="CREDENTIAL_IN_INPUT",
            )
        headers = self._headers(
            {"X-Source": "hook"} if path == "/memories/search" else None
        )
        status, payload = _http_json(
            method,
            f"{self.url}/api/v3{path}",
            headers=headers,
            body=body,
            timeout=timeout,
            identity_headers=identity_headers,
        )
        if status < 200 or status >= 300:
            err = payload.get("error") if isinstance(payload, dict) else None
            msg = (
                err.get("message")
                if isinstance(err, dict) and err.get("message")
                else f"HTTP {status}"
            )
            code = (
                err.get("code")
                if isinstance(err, dict) and err.get("code")
                else f"HTTP_{status}"
            )
            failure = {
                401: PermissionLostError,
                403: PermissionLostError,
                404: ResourceMissingError,
                409: SessionConflictError,
            }.get(status, EverosError)
            if status == 410 and (
                path in ("/sessions", "/memories/add") or path.startswith("/sessions/")
            ):
                failure = SessionGoneError
            raise failure(
                public_message(str(msg), self.key, f"HTTP {status}"),
                status=status,
                code=public_message(str(code), self.key, f"HTTP_{status}"),
            )
        if require_data and (
            status != 200
            or not isinstance(payload, dict)
            or "data" not in payload
            or payload.get("error") is not None
        ):
            raise EverosError("Invalid EverOS response data")
        if isinstance(payload, dict) and "data" in payload:
            return payload["data"]
        return payload

    def web_login(self, code: str) -> str:
        """A host command, never a model tool. Do not forward user-supplied URLs."""
        try:
            service = service_for(self.url, configured_endpoints(os.environ)[0])
        except ValueError:
            return "Check the selected EverOS service."
        if service.browser_login:
            _, web = login_endpoints(os.environ, self.url)
            return web if web and not code else "Use the EverOS website to sign in."
        scheme, host, _ = _origin(self.url)
        local = host in ("localhost", "127.0.0.1", "::1")
        if scheme != "https" and not local:
            return "Use the service's HTTPS address for browser sign-in."
        if not code:
            note = " (this computer only)" if local else ""
            return f"Open EverOS{note}\n{self.url}/#web-login/hermes"
        if not re.fullmatch(r"[0-9]{6}", code):
            return "Use /everos:web with the six digits from your own browser."
        try:
            approved = self._api("POST", "/web-login/approve", body={"code": code})
        except EverosError:
            return "Could not confirm. Check the workspace and start again in your browser."
        if isinstance(approved, dict) and approved.get("approved") is True:
            return "Confirmed. Check your identity in the browser and choose Continue."
        return "This engine does not support browser sign-in."

    def identity(self) -> dict[str, Any]:
        return self.me()

    def workspace(
        self,
        method: str,
        route: str,
        body: dict[str, Any] | None = None,
        *,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        return self._api(method, route, body=body, identity_headers={}, timeout=timeout)

    def me(
        self,
        *,
        timeout: float = SHORT_TIMEOUT_S,
        assistant_scope: bool = False,
        anchors: bool = False,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        headers: dict[str, str] = {}
        includes: list[str] = []
        if assistant_scope:
            includes.append("assistant_scope")
        if anchors:
            includes.append("anchors")
        params: dict[str, str] = {}
        if session_id:
            includes.append("session")
            params["session_id"] = session_id_for(session_id)
        if includes:
            params["include"] = ",".join(includes)
        path = f"/me?{urllib.parse.urlencode(params)}" if params else "/me"
        res = self._api("GET", path, timeout=timeout, identity_headers=headers)
        if not isinstance(res, dict):
            return {}
        subject = res.get("subject")
        if subject is not None and (
            not isinstance(subject, dict) or not valid_subject_id(subject.get("id"))
        ):
            raise EverosError("Invalid EverOS identity")
        return {**res, "space_id": headers.get("space") or None}

    def assistant_scope(self, *, timeout: float = SHORT_TIMEOUT_S) -> dict[str, Any]:
        """Older servers cannot prove consent to processing non-project sessions."""
        try:
            data = self._api(
                "GET", "/me/assistant-scope", timeout=timeout, identity_headers={}
            )
        except EverosError as error:
            if error.status != 404:
                raise
            return {"outside_projects": False, "project_modes": {}}
        if valid_scope(data):
            return data
        raise EverosError("Could not verify automatic memory settings")

    def resolve_automatic_project(
        self, session: str, anchors: list[str], visible: set[str], timeout: float
    ) -> tuple[str | None, list[str] | None]:
        """Only a new, unmatched session needs to check its original anchors."""
        try:
            existing = self.get_session(session, timeout=timeout)
        except EverosError as error:
            if error.status != 404:
                raise
        else:
            return existing["project_id"], None
        return self.match_anchors(anchors, visible, timeout)

    def match_anchors(
        self, anchors: list[str], visible: set[str], timeout: float
    ) -> tuple[str | None, list[str] | None]:
        if not anchors:
            raise EverosError("The current folder is unknown")
        if any(not valid_client_id(pid) for pid in visible):
            raise EverosError("Could not verify the project list")
        # Include read-only projects. They must never fall through to personal memory.
        matches = anchor_matches(anchors)
        for pid in visible:
            project = self._api(
                "GET", "/projects/" + urllib.parse.quote(pid, safe=""), timeout=timeout
            )
            project_anchors = (
                valid_project_anchors(project)
                if isinstance(project, dict) and project.get("id") == pid
                else None
            )
            if project_anchors is None:
                raise EverosError("Could not verify the project's anchors")
            for anchor in project_anchors:
                match = matches.get(anchor_key(anchor["kind"], anchor["value"].strip()))
                if match is not None:
                    match.add(pid)
        return matched_destination(anchors, matches)

    def recording_check(
        self, *, anchor_hashes: list[str], timeout: float
    ) -> Literal["paused", "pending_approval", "upgrade", "unverified"] | None:
        """Never send the directory or repository URL to check revoked access."""
        if not valid_anchor_hashes(anchor_hashes):
            raise EverosError("Could not verify the original project anchors")
        try:
            data = self._api(
                "POST",
                "/me/recording-check",
                body={"anchor_hashes": anchor_hashes},
                timeout=timeout,
                identity_headers={},
                require_data=True,
            )
        except EverosError as error:
            return "upgrade" if error.status == 404 else "unverified"
        return recording_pause(data)

    def status(self, *, timeout: float = SHORT_TIMEOUT_S) -> dict[str, Any]:
        res = self._api("GET", "/status", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_session(
        self, session_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        sid = session_id_for(session_id)
        res = self._api(
            "GET",
            f"/sessions/{urllib.parse.quote(sid, safe='')}",
            timeout=timeout,
        )
        if (
            not isinstance(res, dict)
            or res.get("id") != sid
            or "project_id" not in res
            or res["project_id"] is not None
            and (
                not isinstance(res["project_id"], str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", res["project_id"])
            )
        ):
            raise EverosError("Could not verify the original session destination")
        return res

    def get_session_messages(
        self, session_id: str, *, from_seq: int = 1, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        sid = session_id_for(session_id)
        res = self._api(
            "GET",
            f"/sessions/{urllib.parse.quote(sid, safe='')}/messages?from={from_seq}&limit=1000",
            timeout=timeout,
        )
        if not isinstance(res, dict) or not isinstance(res.get("turns"), list):
            raise EverosError(
                "The engine did not return this session's original messages."
            )
        return res

    def open_session(
        self,
        *,
        session_id: str,
        anchors: list[str] | None = None,
        project_id: str | None = None,
        mode: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "id": session_id_for(session_id),
            "agent": {"name": AGENT_NAME},
        }
        if anchors is not None:
            body["anchors"] = anchors
        if project_id:
            body["project_id"] = project_id
        if mode:
            body["mode"] = mode
        res = self._api("POST", "/sessions", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def search(
        self,
        *,
        query: str,
        top_k: int = 100,
        tier: str = "medium",
        track: str = "work",
        caller_session_id: str | None = None,
        project_id: str | None = None,
        types: list[str] | None = None,
        budget_max_ms: int | None = None,
        timeout: float = RECALL_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "query": query,
            "top_k": top_k,
            "track": track,
            "tier": tier,
        }
        if caller_session_id:
            body["caller_session_id"] = session_id_for(caller_session_id)
        if project_id:
            body["project_id"] = project_id
        if types:
            body["types"] = list(types)
        if isinstance(budget_max_ms, int) and budget_max_ms >= 1:
            body["budget"] = {"max_ms": min(60000, budget_max_ms)}
        res = self._api("POST", "/memories/search", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_profile(self, *, timeout: float = SHORT_TIMEOUT_S) -> Any:
        deadline = time.monotonic() + timeout
        lines: list[str] = []
        cursor: str | None = None
        for _ in range(20):
            params: dict[str, str] = {
                "type": "profile_item",
                "scope_kind": "subject",
                "limit": "200",
            }
            if cursor:
                params["cursor"] = cursor
            qs = urllib.parse.urlencode(params)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            data = self._api("GET", f"/memories?{qs}", timeout=remaining)
            if not isinstance(data, dict):
                break
            items = data.get("items")
            if isinstance(items, list):
                for m in items:
                    if not isinstance(m, dict):
                        continue
                    scope = m.get("scope")
                    if isinstance(scope, dict) and scope.get("kind") != "subject":
                        continue
                    mdata = m.get("data")
                    if (
                        isinstance(mdata, dict)
                        and mdata.get("profile_kind")
                        and mdata.get("profile_kind") != "user"
                    ):
                        continue
                    text = m.get("content")
                    if isinstance(text, str) and text.strip():
                        # This client also runs as a standalone CLI. Keep its
                        # profile projection independent of provider imports.
                        labels = {
                            "purge": "source removed",
                            "correct": "source corrected",
                        }
                        reasons = sorted(
                            {
                                "source removed"
                                if r.get("note") == "upstream_memory_forgotten"
                                else labels.get(r.get("reason"), "source changed")
                                for r in m.get("reviews") or []
                                if isinstance(r, dict)
                            }
                        )
                        notice = (
                            "[Needs review: " + "; ".join(reasons) + "]"
                            if reasons
                            else "[Due for review]"
                            if m.get("stale")
                            else ""
                        )
                        lines.append(
                            "\n".join(
                                f"{notice} {line}" for line in text.strip().splitlines()
                            )
                            if notice
                            else text.strip()
                        )
            nxt = data.get("next_cursor")
            if not isinstance(nxt, str) or not nxt or nxt == cursor:
                break
            cursor = nxt
        return {"content": "\n".join(lines)} if lines else None

    def list_memories(
        self,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = SHORT_TIMEOUT_S,
    ) -> dict[str, Any]:
        qs = urllib.parse.urlencode(
            {k: str(v) for k, v in (params or {}).items() if v is not None}
        )
        suffix = f"?{qs}" if qs else ""
        res = self._api("GET", f"/memories{suffix}", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def consolidate(
        self,
        *,
        since: str | None = None,
        auto_trigger: dict[str, Any] | None = None,
        timeout: float = SHORT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if since:
            body["since"] = since
        if auto_trigger is not None:
            body["auto_trigger"] = auto_trigger
        res = self._api("POST", "/memories/consolidate", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_task(
        self, task_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        res = self._api(
            "GET",
            f"/tasks/{urllib.parse.quote(task_id, safe='')}",
            timeout=timeout,
        )
        return res if isinstance(res, dict) else {}

    def add_messages(
        self,
        *,
        session_id: str,
        messages: list[dict[str, Any]],
        project_id: str | None = None,
        end_of_session: bool = False,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "session_id": session_id_for(session_id),
            "messages": messages,
        }
        if isinstance(project_id, str) and project_id.strip():
            body["project_id"] = project_id
        if end_of_session:
            body["end_of_session"] = True
        res = self._api("POST", "/memories/add", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def import_status(self, batch: str, *, timeout: float) -> dict[str, Any]:
        identifier = urllib.parse.quote(batch, safe="")
        res = self._api("GET", f"/imports/{identifier}", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def collab_task(self, task_id: str, *, timeout: float) -> dict[str, Any]:
        task = urllib.parse.quote(task_id, safe="")
        res = self._api("GET", f"/collab/tasks/{task}", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def navigation(
        self, project_id: str, session_id: str, *, timeout: float
    ) -> dict[str, Any]:
        project = urllib.parse.quote(project_id, safe="")
        query = urllib.parse.urlencode({"session": session_id_for(session_id)})
        res = self._api(
            "GET", f"/collab/projects/{project}/navigation?{query}", timeout=timeout
        )
        return res if isinstance(res, dict) else {}

    def end_activity(
        self, project_id: str, session_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> None:
        self._api(
            "POST",
            f"/collab/projects/{urllib.parse.quote(project_id, safe='')}/activity/end",
            body={"session": session_id_for(session_id)},
            timeout=timeout,
        )

    def call_mcp_tool(
        self,
        tool_name: str,
        args: dict[str, Any] | None = None,
        *,
        cwd: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        if args and includes_credential(args):
            return {
                "ok": False,
                "text": "EverOS: remove credentials from the tool input.",
            }
        extra: dict[str, str] = {}
        if cwd:
            try:
                anchors = ",".join(
                    urllib.parse.quote(a, safe="") for a in resolve_anchors(cwd)
                )
            except (OSError, ValueError):
                return {
                    "ok": False,
                    "text": "EverOS: could not verify the current project.",
                }
            if anchors:
                extra["x-everos-anchors"] = anchors
        rpc_id = self._rpc_seq
        self._rpc_seq += 1
        try:
            status, payload = _http_json(
                "POST",
                f"{self.url}/mcp",
                headers=self._headers(extra),
                body={
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "tools/call",
                    "params": {"name": tool_name, "arguments": args or {}},
                },
                timeout=timeout,
            )
        except EverosError as err:
            return {
                "ok": False,
                "text": public_message(
                    f"EverOS: {err}", self.key, "EverOS: tool call failed."
                ),
            }
        return tool_reply(status, payload, rpc_id, self.key)


class MemoryOperations:
    """Only named operations enter the application. Keep native transport private."""

    def __init__(self, url: str, key: str) -> None:
        client = Everos2Client(url, key)
        self.url = client.url
        self.key = client.key
        self.web_login = client.web_login
        self._client = client
        self.resolve_automatic_project = client.resolve_automatic_project
        self.match_anchors = client.match_anchors
        self.recording_check = client.recording_check
        self.location_check = client.recording_check
        self.status = client.status
        self.get_session = client.get_session
        self.get_session_messages = client.get_session_messages
        self.open_session = client.open_session
        self.search = client.search
        self.get_profile = client.get_profile
        self.list_memories = client.list_memories
        self.consolidate = client.consolidate
        self.get_task = client.get_task
        self.add_messages = client.add_messages
        self.import_status = client.import_status
        self.collab_task = client.collab_task
        self.navigation = client.navigation
        self.end_activity = client.end_activity
        self.call_mcp_tool = client.call_mcp_tool
        self._workspace_request = client.workspace

    def identity(self) -> Record:
        return results.identity(self._client.identity())

    def me(
        self,
        *,
        timeout: float = SHORT_TIMEOUT_S,
        assistant_scope: bool = False,
        anchors: bool = False,
        session_id: str | None = None,
    ) -> Record:
        return results.identity(
            self._client.me(
                timeout=timeout,
                assistant_scope=assistant_scope,
                anchors=anchors,
                session_id=session_id,
            )
        )

    def assistant_scope(self, *, timeout: float = SHORT_TIMEOUT_S) -> Record:
        return results.scope(self._client.assistant_scope(timeout=timeout))


def workspace_request(
    client: MemoryOperations | Everos2Client, *args: Any, **kwargs: Any
) -> Any:
    """Older and guarded clients provide the original workspace operation."""
    send = getattr(client, "_workspace_request", None) or client.workspace
    return send(*args, **kwargs)
