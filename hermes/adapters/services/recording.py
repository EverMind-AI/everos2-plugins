"""Read and change the service scope only on the verified credential."""

from __future__ import annotations

from typing import Any

from . import results
from .memory import Everos2Client, MemoryOperations, workspace_request

_SCOPE = "/me/assistant-scope"


def read_scope(client: Everos2Client | MemoryOperations) -> dict[str, Any]:
    return results.scope(workspace_request(client, "GET", _SCOPE))


def change_scope(
    client: Everos2Client | MemoryOperations, update: dict[str, bool]
) -> None:
    workspace_request(client, "PATCH", _SCOPE, update)


def request_offer(client: Everos2Client | MemoryOperations) -> bool:
    deadline = {"timeout": 1.5} if isinstance(client, MemoryOperations) else {}
    reply = workspace_request(client, "POST", _SCOPE + "/prompt", {}, **deadline)
    return isinstance(reply, dict) and reply.get("offer") is True
