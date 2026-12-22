"""Upgrade a single, unambiguous per-assistant profile under the shared file lock."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from ..infra import profile_store as store
from ..ports.client import AGENT_NAME


def migrate_single_profile(
    data: dict[str, Any], global_file: Path, *, expected: dict[str, Any] | None = None
) -> bool:
    item = data["profiles"].get(data["default"])
    if item and len(data["profiles"]) == 1:
        old = store.legacy(global_file, AGENT_NAME)
        with store.locked(global_file) as pool:
            if (
                (expected is not None and expected != pool)
                or AGENT_NAME in pool["assistants"]
                or store.has_receipt(global_file, AGENT_NAME)
                or old.is_symlink()
                or store.load(old) != data
            ):
                raise ValueError(
                    "The connection changed before migration. Check again."
                )
            name = next(
                (n for n, entry in pool["profiles"].items() if entry == item),
                store.fresh_name(pool["profiles"], AGENT_NAME),
            )
            pool["profiles"].setdefault(name, item)
            pool["assistants"][AGENT_NAME] = name
            store.save(global_file, pool)

        return True
    return False
