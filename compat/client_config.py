"""Persist named client connections and per-assistant choices.

Keep this module standard-library only. The standalone Hermes adapter ships a
copy. Its write lock, selection order and receipt digest match profile-store.cjs.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal, get_args

DEFAULT_PROFILE = "default"
PROFILE_ENV = "EVEROS_PROFILE"
# Generated from clients/plugins/build/plugin-registry.mjs by sync-shared.mjs.
AssistantId = Literal[
    "antigravity",
    "claude-code",
    "codex",
    "cursor",
    "doubaowork",
    "dsh",
    "hermes",
    "opencode",
    "pi",
    "qwenwork",
    "workbuddy",
]
ASSISTANTS = get_args(AssistantId)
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


def load(path: Path, *, repair_default: str | None = None) -> dict[str, Any]:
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
        if not repair_default:
            raise ValueError(
                "Conflicting default and current profiles. Review both targets, "
                "then use everos profile use NAME --repair."
            )
        data["current"] = data["default"] = repair_default
    recover = "assistants" not in data and "profiles" in data and "current" in data
    implicit_default = "current" not in data and "default" not in data
    current = data.pop("current", data.get("default"))
    pool = data.get("profiles", {})
    bindings = data.get("assistants", {})
    if not isinstance(pool, dict) or not isinstance(bindings, dict):
        raise ValueError("Invalid profiles or assistants.")
    if "profiles" not in data and ("url" in data or "key" in data) and not _entry(data):
        raise ValueError("Incomplete client configuration.")
    if "profiles" not in data and _entry(data):
        pool = {DEFAULT_PROFILE: {k: data[k] for k in _FIELDS if k in data}}
    if implicit_default and DEFAULT_PROFILE in pool:
        current = DEFAULT_PROFILE
    if current is not None:
        check_name(current)
    for name, entry in pool.items():
        check_name(name)
        if not _entry(entry):
            raise ValueError("Invalid profile URL or key.")
    if recover:
        bindings = _recover_bindings(path.expanduser(), pool, current)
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
            if (
                not name
                and not (os.environ.get("EVEROS_AUTH__CLIENT_CONFIG") or "").strip()
                and old.exists()
                and not has_receipt(path, assistant)
            ):
                data = load(old)
            else:
                target = name or data["default"]
                entry = data["profiles"].get(target)
                if not entry:
                    return None
                digest = fingerprint(target, entry)
                if name:
                    remember_binding(path, assistant, name, digest)
                elif not known_target(path, assistant, digest, remember=True):
                    return None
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


def _recover_bindings(
    path: Path, pool: dict[str, Any], current: str | None
) -> dict[str, str]:
    """An old writer discarded bindings. Only an exact, unique digest proves a target."""
    candidates: dict[str, str | None] = {}
    for name, entry in pool.items():
        digest = fingerprint(name, entry)
        candidates[digest] = name if digest not in candidates else None
    bindings = {}
    for host in ASSISTANTS:
        try:
            digest = _receipt(path, host).read_text(encoding="ascii").strip()
        except (OSError, UnicodeError):
            # Each host checks its own receipt again before using the default.
            continue
        name = candidates.get(digest)
        if name and name != current:
            bindings[host] = name
    return bindings


def _owner_gone(pid: int) -> bool:
    if os.name == "nt":
        # os.kill(pid, 0) can terminate a process on Windows.
        import ctypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if handle:
            kernel.CloseHandle(ctypes.c_void_p(handle))
            return False
        return ctypes.get_last_error() == 87
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except (OverflowError, OSError):
        return False
    # kill(pid, 0) still succeeds for an unreaped worker. Never reap a lock
    # solely because the process state is unavailable.
    try:
        state = subprocess.run(
            ["/bin/ps", "-o", "stat=", "-p", str(pid)],
            check=False,
            capture_output=True,
            timeout=1,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return state.returncode == 0 and state.stdout.strip().startswith(b"Z")


def _reap(lock: Path) -> None:
    """Only the contender removing the dead owner's unique token can reap it."""
    try:
        if lock.is_symlink() or not lock.is_dir():
            return
        modified = lock.stat().st_mtime_ns
        files = list(lock.iterdir())
        if not files:
            # Use the same filesystem clock, even on a mounted home directory.
            with tempfile.TemporaryFile(dir=lock.parent) as probe:
                if os.fstat(probe.fileno()).st_mtime_ns - modified < 60_000_000_000:
                    return
        else:
            match = re.fullmatch(r"([1-9][0-9]{0,9})-[0-9a-f]{24}", files[0].name)
            if len(files) != 1 or not match or not _owner_gone(int(match[1])):
                return
            files[0].unlink()
        lock.rmdir()
    except OSError:
        return


@contextmanager
def exclusive(
    path: Path, *, join: bool = False, submission: str | None = None
) -> Iterator[None]:
    """Coordinate writers and redemptions separately with profile-store.cjs."""
    path = path.expanduser()
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    suffix = ".join-lock" if join else ".profiles-lock"
    if submission is not None:
        # Same ephemeral claim as profile-store.cjs. Never queue a second
        # attempt or block unrelated submissions during credential verification.
        if join or not re.fullmatch(r"[0-9a-f]{64}", submission):
            raise ValueError("Invalid submission identifier")
        suffix = f".{submission}.redeeming"
    lock = path.with_name(path.name + suffix)
    owner = lock / f"{os.getpid()}-{secrets.token_hex(12)}"
    deadline = time.monotonic() + (15 if join else 1)
    while True:
        try:
            lock.mkdir(mode=0o700)
            break
        except FileExistsError:
            if submission is not None:
                _reap(lock)
                try:
                    lock.mkdir(mode=0o700)
                except FileExistsError:
                    raise OSError(
                        "A request is already in progress. Check EverOS status."
                    ) from None
                break
            if time.monotonic() >= deadline:
                raise OSError(
                    "Client configuration busy. Check EverOS status before retrying."
                ) from None
            _reap(lock)
            time.sleep(0.03 if join else 0.01)
    try:
        owner.touch(mode=0o600, exist_ok=False)
        try:
            yield
        finally:
            owner.unlink()
    finally:
        lock.rmdir()


@contextmanager
def locked(
    path: Path, *, repair_default: str | None = None
) -> Iterator[dict[str, Any]]:
    with exclusive(path):
        yield load(path, repair_default=repair_default)


def save(path: Path, data: dict[str, Any]) -> None:
    """Called under locked(). Preserve unknown fields and flat-reader compatibility."""
    active = data["profiles"].get(data["default"])
    for field in _FIELDS:
        data.pop(field, None)
        if active and field in active:
            data[field] = active[field]
    # Keep the same per-assistant evidence even for a CLI binding which
    # has never been opened by the plugin. Do not record other identities.
    for host, name in data["assistants"].items():
        if host in ASSISTANTS and name in data["profiles"]:
            digest = fingerprint(name, data["profiles"][name])
            if not approved(path, host, digest):
                approve(path, host, digest)
    data["current"] = data["default"]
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
    if previous.get("key") != entry["key"] or previous.get("url") != entry["url"]:
        extra.pop("device_receipt", None)
    pool[name] = {**extra, **entry}


def write(
    path: Path,
    *,
    url: str,
    key: str,
    subject: str | None = None,
    profile: str = DEFAULT_PROFILE,
    make_current: bool = True,
    space_id: str | None = None,
    rejected_key: str | None = None,
) -> str:
    check_name(profile)
    entry = {"url": url, "key": key}
    if subject:
        entry["subject"] = subject
    if space_id:
        entry["space_id"] = space_id
    with locked(path) as data:
        pool = data["profiles"]
        previous = pool.get(profile)
        if rejected_key:
            # Only the caller can verify rejection. Recheck the target under
            # lock before replacing a credential that other assistants share.
            if not (
                subject
                and previous
                and previous["key"] == rejected_key
                and previous["url"] == url
                and previous.get("subject") == subject
                and previous.get("space_id") == space_id
            ):
                raise ValueError(
                    "The saved identity changed. Check it before reconnecting."
                )
        elif previous and (previous["key"] != key or previous["url"] != url):
            # Reconnecting must not silently retarget a pinned assistant.
            profile = next(
                (
                    name
                    for name, item in pool.items()
                    if all(item.get(k) == entry.get(k) for k in _FIELDS)
                ),
                fresh_name(pool, profile),
            )
        update(data, profile, entry)
        if make_current or data["default"] is None:
            data["default"] = profile
        save(path, data)
        if rejected_key and previous:
            rotate_targets(path, profile, previous, pool[profile])
        return profile


def use(
    path: Path, profile: str, *, assistant: str | None = None, repair: bool = False
) -> bool:
    check_name(profile)
    if assistant is not None:
        check_assistant(assistant)
    if repair and assistant:
        raise ValueError("Choose a shared default without --assistant for --repair.")
    with locked(path, repair_default=profile if repair else None) as data:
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
        # Explicit reset asks this assistant to follow the shared default.
        current = data["default"]
        if current in data["profiles"]:
            approve(path, assistant, fingerprint(current, data["profiles"][current]))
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
            if old.is_symlink():
                raise ValueError("Legacy configuration or backup needs manual review.")
            if not old.exists():
                continue
            backup = old.with_suffix(".json.pre-profiles")
            if backup.exists() or backup.is_symlink():
                raise ValueError("Legacy configuration or backup needs manual review.")
            previous = load(old)
            if previous["default"] not in previous["profiles"]:
                raise ValueError("Legacy assistant has no active profile.")
            for name, entry in previous["profiles"].items():
                pool = data["profiles"]
                target = name
                if (name in pool and pool[name] != entry) or (
                    data["default"] is None and name == DEFAULT_PROFILE
                ):
                    target = fresh_name(pool, (host + "-" + name)[:128].rstrip())
                check_name(target)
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
    return path.expanduser().with_name(path.name + ".approvals") / assistant


def has_receipt(path: Path, assistant: str) -> bool:
    """An old per-assistant file must not override a later recorded choice."""
    return _receipt(path, assistant).exists()


def remember_binding(path: Path, assistant: str, name: str, digest: str) -> None:
    """Adopt an existing explicit choice, never overwrite a more recent one."""
    if approved(path, assistant, digest):
        return
    with locked(path) as current:
        entry = current["profiles"].get(name)
        if (
            current["assistants"].get(assistant) != name
            or not entry
            or fingerprint(name, entry) != digest
        ):
            raise ValueError("The selected connection changed. Check status again.")
        approve(path, assistant, digest)


def known_target(
    path: Path, assistant: str, digest: str, *, remember: bool = False
) -> bool:
    """An unchanged default needs no setup. A different prior target needs consent."""
    file = _receipt(path, assistant)
    try:
        return file.read_text(encoding="ascii").strip() == digest
    except FileNotFoundError:
        if not remember:
            return True
        try:
            with exclusive(path):
                return remember_default_locked(path, assistant, digest, load(path))
        except PermissionError:
            # A read-only existing profile is still usable.
            return True


def remember_default_locked(
    path: Path, assistant: str, digest: str, current: Mapping[str, Any]
) -> bool:
    """Publish once under the profile lock. Never expose an empty receipt."""
    name = current["assistants"].get(assistant) or current["default"]
    entry = current["profiles"].get(name)
    if not entry or fingerprint(name, entry) != digest:
        return False
    if has_receipt(path, assistant):
        return approved(path, assistant, digest)
    approve(path, assistant, digest)
    return True


def rotate_targets(
    path: Path, name: str, old: dict[str, Any], new: dict[str, Any]
) -> None:
    for host in ASSISTANTS:
        if approved(path, host, fingerprint(name, old)):
            approve(path, host, fingerprint(name, new))


def approved(path: Path, assistant: str, digest: str) -> bool:
    try:
        return _receipt(path, assistant).read_text(encoding="ascii").strip() == digest
    except (OSError, UnicodeError):
        return False


def approve(path: Path, assistant: str, digest: str) -> None:
    _atomic(_receipt(path, assistant), digest + "\n")
