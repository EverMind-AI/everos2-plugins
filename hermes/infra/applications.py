"""Keep proof and revisions in a private, atomic receipt file owned by this installation."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import stat
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..core.connection.addresses import normalize_url
from ..core.project.access import project_access
from ..ports.client import AGENT_NAME, ClientConfig
from ..ports.service import Record
from .profile_store import _atomic, exclusive, previous_snapshots


def baseline(cfg: ClientConfig) -> str:
    values = [
        str(cfg.client_config),
        cfg.profile,
        cfg.url,
        cfg.key,
        cfg.profile_snapshot,
    ]
    return hashlib.sha256(json.dumps(values).encode()).hexdigest()


def matches_baseline(cfg: ClientConfig, value: object) -> bool:
    if cfg.profile_error or cfg.needs_approval or not isinstance(value, str):
        return False
    return value == baseline(cfg) or any(
        value == baseline(replace(cfg, profile_snapshot=old))
        for old in previous_snapshots(cfg)
    )


def file_for(cfg: ClientConfig) -> Path:
    return Path(f"{cfg.global_file or cfg.client_config}.{AGENT_NAME}.applications")


def _saved_address(value: object) -> bool:
    return (
        isinstance(value, str)
        and not re.search(r"\s", value)
        and normalize_url(value) == value
    )


def _valid_row(row: Any) -> bool:
    if not isinstance(row, dict):
        return False
    if "completed" in row:
        return bool(
            set(row) == {"completed", "introduced"}
            and isinstance(row.get("introduced"), bool)
            and isinstance(row["completed"], str)
            and re.fullmatch("[a-f0-9]{64}", row["completed"])
        )
    return bool(
        all(
            isinstance(row.get(k), str) and row[k].strip()
            for k in ("context", "server", "revision", "baseline")
        )
        and re.fullmatch("[a-f0-9]{64}", row["context"])
        and re.fullmatch("[a-f0-9]{64}", row["baseline"])
        and _saved_address(row["server"])
        and ("web" not in row or _saved_address(row["web"]))
        and (
            "received" not in row
            or isinstance(row["received"], dict)
            and row["received"]
        )
        and all(
            isinstance(row.get(flag, False), bool)
            for flag in ("independent", "project", "rejected", "paired")
        )
        and all(
            row.get(k) is None or (isinstance(row[k], str) and row[k].strip())
            for k in (
                "subject_id",
                "space_id",
                "project_id",
                "request_id",
                "proof",
                "candidate",
                "verifier",
                "last_status",
            )
        )
    )


def _records(cfg: ClientConfig) -> list[Record]:
    file = file_for(cfg)
    try:
        mode = file.lstat().st_mode
        if not stat.S_ISREG(mode) or (os.name != "nt" and mode & 0o077):
            raise ValueError("Unsafe application receipt file.")
        rows = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    if not isinstance(rows, list) or not all(_valid_row(row) for row in rows):
        raise ValueError("Could not verify application progress.")
    identities = {
        (row.get("server"), row.get("context"), row.get("completed")) for row in rows
    }
    revisions = [row["revision"] for row in rows if "revision" in row]
    if len(identities) != len(rows) or len(set(revisions)) != len(revisions):
        raise ValueError("Ambiguous application progress.")
    return rows


def read(cfg: ClientConfig) -> list[Record]:
    return [row for row in _records(cfg) if "completed" not in row]


def _completion(data: Record) -> str:
    target = [
        data["server"],
        data.get("space_id"),
        data["subject_id"],
        data["project_id"],
    ]
    return hashlib.sha256(
        json.dumps(target, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()


def awaiting_introduction(cfg: ClientConfig, data: Record) -> bool:
    """A receipt can select a hint but never establish project access."""
    digest = _completion(data)
    return any(
        row.get("completed") == digest and not row["introduced"]
        for row in _records(cfg)
    )


def introductions(cfg: ClientConfig, data: Record, identity: Record) -> list[str]:
    """Look up unconsumed hints only for projects returned by the current /me."""
    waiting = {
        row["completed"]
        for row in _records(cfg)
        if "completed" in row and not row["introduced"]
    }
    return [
        project["id"]
        for project in identity.get("projects", [])
        if isinstance(project, dict)
        and isinstance(project.get("id"), str)
        and project["id"]
        and project_access({"projects": [project]}, project["id"])
        and _completion({**data, "project_id": project["id"]}) in waiting
    ]


def claim_introduction(cfg: ClientConfig, data: Record) -> bool:
    """Only a verified caller in a relevant conversation may consume this hint."""
    digest = _completion(data)
    file = file_for(cfg)
    with exclusive(file):
        rows = _records(cfg)
        for row in rows:
            if row.get("completed") == digest and not row["introduced"]:
                row["introduced"] = True
                save(file, rows)
                return True
    return False


def find(cfg: ClientConfig, target: str, context: str) -> Record | None:
    return next(
        (
            row
            for row in read(cfg)
            if row["context"] == context
            and row["server"] == target
            and matches_baseline(cfg, row["baseline"])
        ),
        None,
    )


def save(file: Path, state: Record | list[Record]) -> None:
    _atomic(file, json.dumps(state))


# A read can span two requests. Limit recovery time after a process exit
# without keeping an installation-wide lock during either request.
_CHECK_SECONDS = 60


def reserve_check(cfg: ClientConfig, entry: Record) -> Record | None:
    file = file_for(cfg)
    with exclusive(file):
        rows = _records(cfg)
        now = time.time()
        for row in rows:
            if row.get("revision") != entry["revision"]:
                continue
            until = row.get("check_until")
            if isinstance(until, (float, int)) and now < until <= now + _CHECK_SECONDS:
                return None
            row.update(revision=secrets.token_hex(16), check_until=now + _CHECK_SECONDS)
            save(file, rows)
            return row
        return None


def save_check(cfg: ClientConfig, entry: Record, *, release: bool = False) -> bool:
    """Never rebase the original request on an unverified profile change."""
    file = file_for(cfg)
    with exclusive(file):
        rows = _records(cfg)
        for row in rows:
            if row.get("revision") != entry["revision"]:
                continue
            if release:
                row.pop("check_until", None)
            else:
                row["received"] = entry["received"]
                if not _valid_row(row):
                    raise ValueError("Invalid provisional credential.")
            save(file, rows)
            return True
        return False


def keep(
    cfg: ClientConfig,
    entry: Record,
    *,
    remove: bool = False,
    completed: Record | None = None,
    checking: bool = False,
) -> None:
    """Compare and advance one revision, without losing another request.

    The shared join lock covers redemption. This short, file-local transaction
    also protects independent receipt updates and legacy direct callers.
    """
    file = file_for(cfg)
    with exclusive(file):
        rows = _records(cfg)
        previous = next(
            (
                row
                for row in rows
                if row.get("server") == entry["server"]
                and row["context"] == entry["context"]
            ),
            None,
        )
        if "revision" in entry and (
            not previous or previous["revision"] != entry["revision"]
        ):
            return
        if previous:
            rows.remove(previous)
        if completed and completed.get("subject_id") and completed.get("project_id"):
            digest = _completion(completed)
            if not any(row.get("completed") == digest for row in rows):
                rows.append({"completed": digest, "introduced": False})
        if not remove:
            updated = {
                **entry,
                "revision": secrets.token_hex(16),
                "baseline": baseline(cfg),
                "independent": cfg.independent,
            }
            if checking:
                updated["check_until"] = time.time() + _CHECK_SECONDS
            if not _valid_row(updated):
                raise ValueError("Could not verify application progress.")
            rows.append(updated)
        if rows:
            save(file, rows)
        else:
            file.unlink(missing_ok=True)
