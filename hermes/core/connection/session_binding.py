"""Bind an existing conversation to its original identity and destination."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from typing import Any

from ...ports.client import ClientConfig


def connection_key(config: ClientConfig) -> str:
    return hashlib.sha256(
        json.dumps([config.url, config.key], separators=(",", ":")).encode()
    ).hexdigest()


def _identity(config: ClientConfig) -> str | None:
    """The same subject on a different service or in another space is distinct."""
    if not config.url or not config.subject:
        return None
    raw = json.dumps(
        [config.url, config.space_id, config.subject], separators=(",", ":")
    )
    return hashlib.sha256(raw.encode()).hexdigest()


def _bound(state: Mapping[str, Any]) -> bool:
    return bool(
        state["destination"] != "auto"
        or "initial_project" in state
        or "project_id" in state
        or state.get("sent")
        or state.get("pending")
        or "recording_pause" in state
        or "recording_hashes" in state
    )


def reconcile_session(
    previous: Mapping[str, Any], initial: Mapping[str, Any], *, now_ms: float
) -> dict[str, Any]:
    """Keep a bound destination across verified rekeys, detours and restarts.

    A saved identity cannot become anonymous. A session from an older client
    can learn its identity while the original credential still matches.
    """
    state = dict(previous)
    changed = state["connection"] != initial["connection"]
    known = state.get("identity")
    identity = initial["identity"]
    same_person = bool(identity and known == identity)
    diverted = (changed or bool(known)) and not same_person
    if diverted and _bound(state):
        if not state.get("target_paused"):
            state.update(
                target_paused=True,
                privacy_gen=state["privacy_gen"] + 1,
                pending={},
                await_next=True,
                rebaseline=True,
            )
        return state
    if diverted:
        return {
            **initial,
            "upload": state["upload"],
            "privacy_gen": state["privacy_gen"] + 1,
            "await_next": True,
            "connection_since": now_ms,
        }
    if state.pop("target_paused", False):
        state.update(
            privacy_gen=state["privacy_gen"] + 1,
            connection_since=now_ms,
            await_next=True,
            rebaseline=True,
        )
    if changed or (identity and not known):
        state.update(connection=initial["connection"], identity=identity)
    if (
        state["destination"] == "auto"
        and "project_id" in state
        and "initial_project" not in state
    ):
        # Older clients only stored project_id after a successful open and
        # did not track declined turns. Null confirms a personal destination.
        state.update(initial_project=state["project_id"], rebaseline=True)
    return state
