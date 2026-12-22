"""Compare and save profiles using the shared CLI file, lock and receipt format."""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from ..core.connection.addresses import normalize_url
from ..core.connection.bindings import binding_action
from ..core.connection.identity import valid_saved_identity
from ..ports.client import AGENT_NAME, ClientConfig
from ..profile_store import _FIELDS as _FIELDS
from ..profile_store import ASSISTANTS as ASSISTANTS
from ..profile_store import DEFAULT_PROFILE as DEFAULT_PROFILE
from ..profile_store import PROFILE_ENV as PROFILE_ENV
from ..profile_store import _atomic as _atomic
from ..profile_store import _entry as _entry
from ..profile_store import _owner_gone as _owner_gone
from ..profile_store import _reap as _reap
from ..profile_store import _receipt as _receipt
from ..profile_store import _recover_bindings as _recover_bindings
from ..profile_store import approve as approve
from ..profile_store import approved as approved
from ..profile_store import check_assistant as check_assistant
from ..profile_store import check_name as check_name
from ..profile_store import exclusive as exclusive
from ..profile_store import fingerprint as fingerprint
from ..profile_store import fresh_name as fresh_name
from ..profile_store import has_receipt as has_receipt
from ..profile_store import known_target as known_target
from ..profile_store import legacy as legacy
from ..profile_store import load as load
from ..profile_store import locked as locked
from ..profile_store import migrate as migrate
from ..profile_store import profiles as profiles
from ..profile_store import read as read
from ..profile_store import remember_binding as remember_binding
from ..profile_store import remember_default_locked as remember_default_locked
from ..profile_store import reset as reset
from ..profile_store import rotate_targets as rotate_targets
from ..profile_store import save as save
from ..profile_store import selected as selected
from ..profile_store import update as update
from ..profile_store import use as use
from ..profile_store import write as write
from .receipts import _hash


def profile_pool(path: Path) -> dict[str, Any]:
    return load(path)


def has_legacy_profile(path: Path) -> bool:
    return legacy(path, AGENT_NAME).exists()


def read_profiles(path: Path) -> tuple[str | None, dict[str, dict[str, Any]]]:
    data = profile_pool(path)
    return data["default"], data["profiles"]


def _snapshot(data: dict, name: str, *, legacy: bool = False) -> str:
    """A pinned assistant is independent of the shared default."""
    bound = data["assistants"].get(AGENT_NAME)
    return _hash(
        json.dumps(
            [
                data["default"] if legacy or not bound else None,
                bound,
                data["profiles"].get(name),
                data["profiles"].get(bound or data["default"]),
            ],
            sort_keys=True,
        )
    )


def _legacy_snapshot(shared: dict, local: dict, name: str) -> str:
    """Only a new explicit binding can supersede this separate installation."""
    binding = shared["assistants"].get(AGENT_NAME)
    return _hash(json.dumps(binding)) + _snapshot(local, name, legacy=True)


def previous_snapshots(cfg: ClientConfig) -> Iterator[str]:
    """Reconstruct a pre-upgrade digest only for the same explicit binding.

    Older receipts included the shared default's name even when the host
    was independently pinned. No other part of the snapshot may differ.
    """
    if cfg.profile_error or cfg.needs_approval or not cfg.global_file:
        return
    data = load(cfg.global_file)
    suffix = ""
    if cfg.client_config != cfg.global_file:
        local = load(cfg.client_config)
        if (
            AGENT_NAME in data["assistants"]
            or has_receipt(cfg.global_file, AGENT_NAME)
            or cfg.profile_snapshot != _legacy_snapshot(data, local, cfg.profile)
        ):
            return
        suffix = _snapshot(local, cfg.profile, legacy=True)
    elif not data["assistants"].get(AGENT_NAME) or cfg.profile_snapshot != _snapshot(
        data, cfg.profile
    ):
        return
    for default in (None, *data["profiles"]):
        yield _snapshot({**data, "default": default}, cfg.profile, legacy=True) + suffix


def _pending_snapshot(snapshot: str, prior: str) -> str:
    return _hash(snapshot + ":" + prior)


def approve_shared(cfg: ClientConfig, digest: str) -> None:
    """Commit a verified default after rechecking both it and our prior choice."""
    path = cfg.client_config
    with locked(path) as data:
        prior = _receipt(path, AGENT_NAME).read_text(encoding="ascii").strip()
        entry = data["profiles"].get(cfg.profile)
        if (
            not digest
            or cfg.needs_approval != digest
            or cfg.profile_error
            or cfg.independent
            or data["default"] != cfg.profile
            or AGENT_NAME in data["assistants"]
            or not entry
            or fingerprint(cfg.profile, entry) != digest
            or _pending_snapshot(_snapshot(data, cfg.profile), prior)
            != cfg.profile_snapshot
        ):
            raise ValueError("The connection changed before confirmation. Check again.")
        approve(path, AGENT_NAME, digest)


def write_client_config(
    path: Path,
    *,
    url: str,
    key: str,
    subject: str | None,
    profile: str | None = None,
    env: dict[str, str] | None = None,
    independent: bool = False,
    global_file: Path | None = None,
    expected: str | None = None,
    authorized: bool = False,
    space_id: str | None = None,
    device_receipt: str | None = None,
    recover: bool = False,
) -> str:
    if not normalize_url(url) or not valid_saved_identity(subject, space_id):
        raise ValueError("Invalid service address or identity.")
    e = env if env is not None else os.environ
    env_profile = (e.get("EVEROS_PROFILE") or "").strip() or None
    dest = global_file or path
    from_legacy = path != dest
    with locked(dest) as data:
        name = profile or env_profile or data["default"] or "default"
        snapshot = (
            _legacy_snapshot(data, load(path), name)
            if from_legacy
            else _snapshot(data, name)
        )
        previous = data["profiles"].get(name)
        if expected is not None and (
            expected != snapshot
            or (from_legacy and has_receipt(dest, AGENT_NAME))
            or (
                previous
                and not (
                    from_legacy or independent or env_profile or e.get("EVEROS_KEY")
                )
                and AGENT_NAME not in data["assistants"]
                and name == data["default"]
                and not known_target(dest, AGENT_NAME, fingerprint(name, previous))
            )
        ):
            raise ValueError("The connection changed before saving. Start again.")

        action = binding_action(
            previous,
            previous_url=normalize_url(previous["url"])
            if recover and previous and not independent and not from_legacy and subject
            else None,
            url=url,
            key=key,
            subject=subject,
            space_id=space_id,
            independent=independent,
            legacy=from_legacy,
            recover=recover,
            authorized=authorized,
            default=data["default"],
            pinned=bool(env_profile),
        )
        if action == "save_separately":
            name = fresh_name(data["profiles"], AGENT_NAME)
        elif action == "pin":
            if env_profile:
                raise ValueError(
                    "EVEROS_PROFILE pins a different identity. Unset it before switching."
                )
            name = fresh_name(
                data["profiles"], AGENT_NAME if from_legacy or previous else name
            )
            data["assistants"][AGENT_NAME] = name

        elif action == "default":
            # Rotation and receipt refresh must preserve a private binding.
            data["default"] = name
        entry = {"url": url, "key": key, "subject": subject}
        if device_receipt:
            entry["device_receipt"] = device_receipt
        if space_id:
            entry["space_id"] = space_id
        if not subject:
            entry.pop("subject", None)
        update(data, name, entry)
        entry = data["profiles"][name]
        save(dest, data)

        if action == "rotate" and previous:
            rotate_targets(dest, name, previous, entry)
        if authorized and action != "save_separately":
            approve(dest, AGENT_NAME, fingerprint(name, entry))
    return name
