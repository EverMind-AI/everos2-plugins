"""Private per-account directory choices shared with the standalone assistants."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any


def links(
    server: str, space: str | None, subject: str, update: tuple | None = None
) -> list[dict[str, Any]]:
    if not server or not subject:
        raise ValueError("Unknown location owner")
    key = json.dumps(
        [server, space, subject], ensure_ascii=False, separators=(",", ":")
    )
    folder = Path.home() / ".everos2" / "project-links"
    target = folder / (hashlib.sha256(key.encode()).hexdigest() + ".json")

    def read():
        try:
            rows = json.loads(target.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        if not isinstance(rows, list) or any(
            not isinstance(row, dict)
            or not row.get("project")
            or not row.get("identity")
            or not isinstance(row.get("path"), str)
            or not os.path.isabs(row["path"])
            or not isinstance(row.get("git"), bool)
            or not isinstance(row.get("children"), bool)
            or "origin" not in row
            for row in rows
        ):
            raise ValueError("Invalid local links")
        return rows

    if update is None:
        return read()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = Path(str(target) + ".lock")
    lock.mkdir(mode=0o700)
    tmp = lock / "next"
    try:
        before, after = update
        if read() != before:
            raise ValueError("Local links changed")
        with os.fdopen(
            os.open(tmp, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600),
            "w",
            encoding="utf-8",
        ) as file:
            json.dump(after, file, ensure_ascii=False, separators=(",", ":"))
        tmp.replace(target)
        return after
    finally:
        tmp.unlink(missing_ok=True)
        lock.rmdir()


def folder(root: str, relative: str = ".") -> dict[str, Any]:
    if (
        not root
        or not os.path.isabs(root)
        or os.path.isabs(relative)
        or ".." in Path(relative).parts
    ):
        raise ValueError("Invalid directory")
    target = Path(root).resolve(strict=True) / relative
    if (
        not target.is_dir()
        or target.resolve(strict=True) != target
        or target.parent == target
    ):
        raise ValueError("Choose a directory inside this workspace")
    stat = target.stat()
    return {
        "path": str(target),
        "identity": f"{stat.st_dev}:{stat.st_ino}",
        "git": os.path.lexists(target / ".git"),
    }


def discover(root: str) -> tuple[list[str], bool]:
    omit = {
        "node_modules",
        "dist",
        "build",
        "target",
        "vendor",
        "venv",
        "__pycache__",
        "coverage",
        "out",
    }
    queue = [(".", 0)]
    paths = []
    truncated = False
    for relative, depth in queue:
        try:
            directory = folder(root, relative)
            if directory["git"]:
                paths.append(relative)
                if len(paths) >= 40:
                    return sorted(paths), True
            with os.scandir(directory["path"]) as children:
                for entry in children:
                    if (
                        entry.name.startswith(".")
                        or entry.name in omit
                        or not entry.is_dir(follow_symlinks=False)
                    ):
                        continue
                    if depth >= 5 or len(queue) >= 500:
                        truncated = True
                        break
                    queue.append((str(Path(relative) / entry.name), depth + 1))
        except (OSError, ValueError):
            truncated = True
    return sorted(paths), truncated
