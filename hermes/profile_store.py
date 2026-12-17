"""Persist named client connections and per-assistant choices.

Keep this module standard-library only. The standalone Hermes adapter ships a
copy. Its write lock, selection order and receipt digest match profile-store.cjs.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any

DEFAULT_PROFILE = "default"
PROFILE_ENV = "EVEROS_PROFILE"
ASSISTANTS = (
    "antigravity",
    "claude-code",
    "codex",
    "cursor",
    "dsh",
    "hermes",
    "opencode",
    "pi",
)
_FIELDS = ("url", "key", "subject", "space_id")


def check_assistant(name: str) -> None:
    if name not in ASSISTANTS:
        raise ValueError("Unknown assistant. Choose " + ", ".join(ASSISTANTS))


def check_name(name: str) -> None:
    if (
        not isinstance(name, str)
        or not 1 <= len(name) <= 128
        or not name.isprintable()
        or name != name.strip()
        or name in ("__proto__", "constructor", "prototype")
    ):
        raise ValueError("Invalid profile name. Use 1 to 128 printable characters.")


def _entry(value: object) -> bool:
    return isinstance(value, dict) and all(
        isinstance(value.get(k), str) and value[k].strip() for k in ("url", "key")
    )


def load(path: Path) -> dict[str, Any]:
    """Decode flat or named profiles. A bad file never becomes an empty write."""
    try:
        data = json.loads(path.expanduser().read_text(encoding="utf-8"))
    except FileNotFoundError:
        data = {}
    except (ValueError, UnicodeError) as exc:
        raise ValueError("Invalid client configuration JSON.") from exc
    if not isinstance(data, dict):
        raise ValueError("Invalid client configuration object.")
    if "default" in data and "current" in data and data["default"] != data["current"]:
        raise ValueError("Conflicting default and current profiles.")
    current = data.pop("current", data.get("default"))
    pool = data.get("profiles", {})
    bindings = data.get("assistants", {})
    if not isinstance(pool, dict) or not isinstance(bindings, dict):
        raise ValueError("Invalid profiles or assistants.")
    if "profiles" not in data and ("url" in data or "key" in data) and not _entry(data):
        raise ValueError("Incomplete client configuration.")
    if "profiles" not in data and _entry(data):
        pool = {DEFAULT_PROFILE: {k: data[k] for k in _FIELDS if k in data}}
    if current is None and "default" not in data and DEFAULT_PROFILE in pool:
        current = DEFAULT_PROFILE
    if current is not None:
        check_name(current)
    for name, entry in pool.items():
        check_name(name)
        if not _entry(entry):
            raise ValueError("Invalid profile URL or key.")
    for name in bindings.values():
        check_name(name)
    return {**data, "default": current, "profiles": pool, "assistants": bindings}


def profiles(path: Path) -> tuple[str, dict[str, dict[str, Any]]]:
    try:
        data = load(path)
    except (OSError, ValueError):
        return DEFAULT_PROFILE, {}
    return data["default"] or ("" if data["profiles"] else DEFAULT_PROFILE), data[
        "profiles"
    ]


def selected(profile: str | None = None) -> str | None:
    return profile or (os.environ.get(PROFILE_ENV) or "").strip() or None


def legacy(path: Path, assistant: str) -> Path:
    check_assistant(assistant)
    return path.expanduser().parent / "assistants" / assistant / "client.json"


def read(
    path: Path, profile: str | None = None, *, assistant: str | None = None
) -> dict[str, Any] | None:
    """Never fall through a broken mapping to a different identity."""
    try:
        data = load(path)
        name = selected(profile)
        if not name and assistant:
            check_assistant(assistant)
            name = data["assistants"].get(assistant)
            old = legacy(path, assistant)
            if not name and old.exists():
                data = load(old)
        return data["profiles"].get(name or data["default"])
    except (OSError, ValueError):
        return None


def _atomic(path: Path, value: str) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(10)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(value)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


@contextmanager
def locked(path: Path) -> Iterator[dict[str, Any]]:
    """Coordinate all clients via mkdir. Never steal another writer's lock."""
    path = path.expanduser()
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = path.with_name(path.name + ".profiles-lock")
    for _ in range(100):
        try:
            lock.mkdir(mode=0o700)
            break
        except FileExistsError:
            time.sleep(0.01)
    else:
        raise OSError(
            "Client configuration busy. Retry when the other writer finishes."
        )
    try:
        yield load(path)
    finally:
        lock.rmdir()


def save(path: Path, data: dict[str, Any]) -> None:
    """Called under locked(). Preserve unknown fields and flat-reader compatibility."""
    active = data["profiles"].get(data["default"])
    for field in _FIELDS:
        data.pop(field, None)
        if active and field in active:
            data[field] = active[field]
    _atomic(path.expanduser(), json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def update(data: dict[str, Any], name: str, entry: Mapping[str, Any]) -> None:
    check_name(name)
    if not _entry(entry):
        raise ValueError("Expect a nonempty URL and key.")
    pool = data["profiles"]
    previous = pool.get(name, {})
    extra = {k: v for k, v in previous.items() if k not in _FIELDS}
    if previous.get("url") == entry["url"] and previous.get("key") == entry["key"]:
        extra.update({k: previous[k] for k in ("subject", "space_id") if k in previous})
    pool[name] = {**extra, **entry}


def write(
    path: Path,
    *,
    url: str,
    key: str,
    subject: str | None = None,
    profile: str = DEFAULT_PROFILE,
    make_current: bool = True,
) -> str:
    check_name(profile)
    with locked(path) as data:
        previous = data["profiles"].get(profile)
        if previous and (previous["key"] != key or previous["url"] != url):
            # Reconnecting must not silently retarget a pinned assistant.
            profile = fresh_name(data["profiles"], profile)
        update(
            data,
            profile,
            {"url": url, "key": key, **({"subject": subject} if subject else {})},
        )
        if make_current or data["default"] is None:
            data["default"] = profile
        save(path, data)
        return profile


def use(path: Path, profile: str, *, assistant: str | None = None) -> bool:
    check_name(profile)
    if assistant is not None:
        check_assistant(assistant)
    with locked(path) as data:
        if profile not in data["profiles"]:
            return False
        if assistant is None:
            data["default"] = profile
        else:
            data["assistants"][assistant] = profile
        save(path, data)
        return True


def reset(path: Path, assistant: str) -> bool:
    """Unpin one assistant without deleting credentials or revoking a key."""
    old = legacy(path, assistant)
    with locked(path) as data:
        if old.exists():
            raise ValueError(
                "Run everos profile migrate before resetting a legacy assistant."
            )
        if assistant not in data["assistants"]:
            return False
        del data["assistants"][assistant]
        save(path, data)
        return True


def fresh_name(pool: Mapping[str, Any], stem: str) -> str:
    name = stem
    index = 1
    while name in pool:
        index += 1
        name = f"{stem[:115]}-{index}"
    return name


def migrate(path: Path) -> list[str]:
    """Import assistant files explicitly, keeping a recoverable local backup."""
    path = path.expanduser()
    with locked(path) as data:
        moved = {}
        for host in ASSISTANTS:
            old = legacy(path, host)
            if not old.exists():
                continue
            if old.is_symlink() or old.with_suffix(".json.pre-profiles").exists():
                raise ValueError("Legacy configuration or backup needs manual review.")
            previous = load(old)
            if previous["default"] not in previous["profiles"]:
                raise ValueError("Legacy assistant has no active profile.")
            for name, entry in previous["profiles"].items():
                pool = data["profiles"]
                target = name
                if name in pool and pool[name] != entry:
                    target = fresh_name(pool, (host + "-" + name)[:128])
                pool[target] = entry
                if name == previous["default"]:
                    active = data["assistants"].get(host)
                    if active and active not in pool:
                        raise ValueError(
                            "Repair the missing assistant binding before importing."
                        )
                    # Explicit choices win. Keep prior credentials selectable.
                    if not active:
                        data["assistants"][host] = target
            moved[host] = old
        if moved:
            if path.exists():
                backup = path.with_name(
                    path.name + ".pre-profiles-" + secrets.token_hex(6)
                )
                _atomic(backup, path.read_text(encoding="utf-8"))
            save(path, data)
            for old in moved.values():
                old.chmod(0o600)
                old.rename(old.with_suffix(".json.pre-profiles"))
        return list(moved)


def fingerprint(name: str, entry: Mapping[str, Any]) -> str:
    """Bind local approval to this exact target, never store the credential twice."""
    return hashlib.sha256(
        json.dumps(
            [name, *(entry.get(k) or "" for k in _FIELDS)],
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()


def _receipt(path: Path, assistant: str) -> Path:
    check_assistant(assistant)
    return path.with_name(path.name + ".approvals") / assistant


def approved(path: Path, assistant: str, digest: str) -> bool:
    try:
        return _receipt(path, assistant).read_text(encoding="ascii").strip() == digest
    except (OSError, UnicodeError):
        return False


def approve(path: Path, assistant: str, digest: str) -> None:
    _atomic(_receipt(path, assistant), digest + "\n")
