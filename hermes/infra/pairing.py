"""Private verification file, action lifetime and worker ownership."""

from __future__ import annotations

import os
import stat
from pathlib import Path

from ..ports.client import AGENT_NAME, ClientConfig
from ..ports.service import Record
from .applications import save
from .profile_store import _owner_gone
from .receipts import _hash, _read_json_dict


def pair_path(cfg: ClientConfig) -> Path:
    return Path(f"{cfg.client_config}.{AGENT_NAME}.{_hash(cfg.profile)[:12]}.pair")


def read_pair(file: Path) -> Record:
    try:
        mode = file.lstat().st_mode
    except FileNotFoundError:
        return {}
    if not stat.S_ISREG(mode) or (os.name != "nt" and mode & 0o077):
        raise ValueError("Cannot verify this request.")
    state = _read_json_dict(file)
    if not state or (
        "verifier" in state
        and (
            not isinstance(state["verifier"], str)
            or not state["verifier"].strip()
            or not isinstance(state.get("gateway"), str)
            or not isinstance(state.get("web"), str)
            or not isinstance(state.get("context"), str)
            or not isinstance(state.get("project", False), bool)
            or not isinstance(state.get("rejected", False), bool)
        )
    ):
        raise ValueError("Cannot verify this request.")
    return state


def request_state(record: Record) -> Record:
    """Normalize the old on-disk address only on a verified pairing record."""
    if "verifier" not in record or "gateway" not in record:
        return record
    state = dict(record)
    address = state.pop("gateway")
    if "server" in state and state["server"] != address:
        raise ValueError("Conflicting verification targets.")
    return {**state, "server": address}


def load_request(file: Path) -> Record:
    return request_state(read_pair(file))


def save_request(file: Path, state: Record) -> None:
    """Old workers and new workers share the exact same private file."""
    if "verifier" in state:
        state = dict(request_state(state))
        state["gateway"] = state.pop("server")
    save(file, state)


def remove_pair(file: Path) -> None:
    file.unlink(missing_ok=True)


def worker_alive(state: Record) -> bool:
    pid = state.get("pid")
    return type(pid) is int and 0 < pid < 2**31 and not _owner_gone(pid)
