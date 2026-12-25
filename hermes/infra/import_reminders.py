"""Read only tiny reminders written by the bundled Node history importer."""

import hashlib
import json
import os
import re
from pathlib import Path


def _digest(parts):
    raw = json.dumps(parts, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()


def import_reminders(cfg, subject, space, project, consume=None):
    # Match connectionKey() and historyOwner() in the shared JS client.
    data = os.environ.get("CLAUDE_PLUGIN_DATA") or os.environ.get("PLUGIN_DATA")
    base = Path(data) if data else Path.home() / ".everos2" / "plugins" / "hermes"
    tag = hashlib.sha256(cfg.key.encode()).hexdigest()[:12]
    key = [cfg.url, cfg.profile, cfg.subject, tag]
    if cfg.space_id:
        key.append(cfg.space_id)
    scope = _digest([_digest([cfg.url, space, subject]), "hermes", project])
    root = base / "history-imports" / _digest(key)
    folder = root / "reminders" / scope
    valid = re.compile(r"[a-zA-Z0-9_-]{1,80}\.json").fullmatch
    if consume is not None:
        if not valid(consume):
            return False
        try:
            (folder / consume).unlink()
            return True
        except OSError:
            return False
    found = []
    if not folder.is_dir():
        return found
    for file in folder.iterdir():
        if not valid(file.name) or file.is_symlink() or not file.is_file():
            continue
        try:
            task = root / "tasks" / file.name
            if file.stat().st_size > 256 or task.is_symlink() or not task.is_file():
                continue
            value = json.loads(file.read_text(encoding="utf-8"))
            batch = value.get("id") if isinstance(value, dict) else None
            if isinstance(batch, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", batch):
                found.append((batch, file.name))
        except (OSError, ValueError):
            continue
        if len(found) == 3:
            break
    return found
