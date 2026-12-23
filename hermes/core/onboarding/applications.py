"""Match receipts, allow explicit triggers and expose only public application fields."""

from __future__ import annotations

from typing import Literal

from ...ports.client import ClientConfig
from ...ports.privacy import CredentialFormats
from ...ports.service import Record
from ..connection.identity import valid_subject_id
from .credentials import private_label

_TARGET = ("request_id", "subject_id", "space_id", "project_id")


def matches(row: Record, data: Record) -> bool:
    return all(not row.get(k) or row[k] == data.get(k) for k in _TARGET)


def fields(data: Record) -> Record:
    return {k: data[k] for k in (*_TARGET, "project_name") if data.get(k)}


def public(
    formats: CredentialFormats, /, row: Record, status: str, access: str | None = None
) -> Record:
    result = {"status": status, "server": row["server"]}
    for key in ("subject_id", "space_id", "project_id", "project_name"):
        value = row.get(key)
        if (
            isinstance(value, str)
            and 0 < len(value) <= 256
            and value.isprintable()
            and not private_label(formats, value)
        ):
            result[key] = value
    if access in ("admin", "member", "viewer"):
        result["access"] = access
    return result


def may_recheck(trigger: str, project_id: str | None) -> bool:
    return trigger in {"session_start", "status", "project_use"} and (
        trigger != "project_use" or bool(project_id)
    )


def keep_for_resume(status: str) -> bool:
    return status in (
        "pending_approval",
        "unverified",
        "needs_confirmation",
        "awaiting_confirmation",
    )


def saved_progress(row: Record) -> str:
    """A retained receipt alone does not prove submission for administrator approval."""
    state = row.get("last_status")
    return state if isinstance(state, str) and keep_for_resume(state) else "unverified"


def changed_application(
    cfg: ClientConfig, row: Record
) -> Literal["remove", "hold", "verify"]:
    """A changed credential alone proves neither a switch nor continuity."""
    if cfg.profile_error or cfg.needs_approval or not cfg.connected:
        return "hold"
    if cfg.url != row["server"]:
        return "remove"
    if not valid_subject_id(cfg.subject) or not valid_subject_id(row.get("subject_id")):
        return "hold"
    if cfg.subject != row["subject_id"]:
        return "remove"
    if cfg.space_id != row.get("space_id"):
        return "remove" if cfg.space_id and row.get("space_id") else "hold"
    # Never deliver a previously issued credential into a newer selection.
    if row.get("candidate") or row.get("received") or row.get("rejected"):
        return "hold"
    return "verify"


def progress_status(state: object) -> str:
    if state in ("awaiting_confirmation", "needs_confirmation"):
        return str(state)
    if state in ("pending_approval", "confirming"):
        return "pending_approval"
    if state in ("rejected", "denied"):
        return "rejected"
    if state in ("revoked", "expired"):
        return "revoked"
    return "joined" if state == "joined" else "unverified"


def approved_target(entry: Record, data: Record, *, sent_auth: bool) -> bool:
    """An acknowledged preview cannot grant a different identity or project."""
    reused = data.get("key_reused", False)
    return bool(
        matches(entry, data)
        and valid_subject_id(data.get("subject_id"))
        and type(reused) is bool
        and reused is sent_auth
        and not (reused and data.get("key"))
    )
