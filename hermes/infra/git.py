"""Inspect repository settings locally. Only a normalized remote becomes an anchor."""

from __future__ import annotations

import os
import socket
import subprocess
from pathlib import Path

from ..core.project.anchors import normalize_git_remote
from ..core.project.workspace import WorkspaceError


def _git(args: list[str], cwd: str) -> str | None:
    try:
        done = subprocess.run(
            ["git", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        out = (done.stdout or "").strip()
        return out if done.returncode == 0 and out else None
    except Exception:
        return None


def _probe(args: list[str], cwd: str) -> subprocess.CompletedProcess[str]:
    """Keep a failed probe distinct from Git explicitly reporting no checkout."""
    try:
        return subprocess.run(
            ["git", *args],
            cwd=cwd,
            env={**os.environ, "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0"},
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        # stderr and the exception may include a private path or remote URL.
        raise ValueError("Could not verify the repository.") from None


def _check_checkout_path(target: Path, root: Path | None) -> None:
    """Git can silently walk past a damaged nested .git into a parent repo."""
    if root is not None and not target.is_relative_to(root):
        raise ValueError("The reported repository is outside the working directory.")
    ceilings = set(os.environ.get("GIT_CEILING_DIRECTORIES", "").split(os.pathsep))
    for folder in (target, *target.parents):
        if folder == root or (folder != target and str(folder) in ceilings):
            return
        try:
            (folder / ".git").lstat()
        except FileNotFoundError:
            continue
        except OSError:
            raise ValueError("Could not verify the repository.") from None
        raise ValueError("The repository metadata is unreadable.")


def project_anchors(cwd: str, expected: str | None) -> list[str]:
    """Resolve the requested checkout only if it still matches the working directory."""
    path = Path(cwd)
    if not path.is_absolute() or not path.is_dir() or path.parent == path:
        raise WorkspaceError("Open the working directory first.")
    if expected is not None and Path(expected).resolve() != path.resolve():
        raise WorkspaceError("Working directory changed.")
    return resolve_anchors(cwd)


def resolve_anchors(cwd: str | None) -> list[str]:
    if cwd is None:
        return []
    raw = str(cwd).strip()
    if not raw:
        return []
    try:
        return _resolve_checkout(raw)
    except FileNotFoundError:
        # Preserve a host-declared remote/container path, never the process cwd.
        cleaned = raw.rstrip("/\\") or raw[:1]
        return [f"path={cleaned}"]
    except OSError:
        raise ValueError("Could not verify the working directory.") from None


def _resolve_checkout(raw: str) -> list[str]:
    target = Path(raw).resolve(strict=True)
    if not target.is_dir():
        raise ValueError("The working directory is unavailable.")
    probe = _probe(["rev-parse", "--show-toplevel"], str(target))
    if probe.returncode == 128 and probe.stderr.startswith(
        "fatal: not a git repository (or any "
    ):
        _check_checkout_path(target, None)
        return [f"path={target}"]
    top = probe.stdout.rstrip("\r\n")
    if probe.returncode or not os.path.isabs(top) or not os.path.isdir(top):
        raise ValueError("Could not verify the repository root.")
    root = Path(os.path.realpath(top))
    _check_checkout_path(target, root)
    # Use the configured URL, not Git's insteadOf expansion. A repository
    # without an origin may match its root path. An unreadable origin may not.
    origin = _probe(["config", "--get-all", "remote.origin.url"], str(root))
    if origin.returncode == 1 and not origin.stdout and not origin.stderr:
        return [f"path={root}"]
    values = origin.stdout.splitlines()
    if origin.returncode or len(values) != 1:
        raise ValueError("Could not verify the repository origin.")
    remote = normalize_git_remote(values[0])
    if not remote:
        raise ValueError("Could not verify the repository origin.")
    return [f"git_remote={remote}", f"path={root}"]


def resolve_recording_anchors(cwd: str | None) -> list[str]:
    """Require a locally verifiable directory before inferring permission."""
    if not cwd or not os.path.isabs(cwd):
        raise ValueError("The working directory could not be verified.")
    try:
        return _resolve_checkout(cwd)
    except (RuntimeError, OSError):
        raise ValueError("The working directory could not be verified.") from None


def git_user_name(cwd: str | None) -> str | None:
    target = cwd or os.getcwd()
    if not target or not os.path.isdir(target):
        return None
    return _git(["config", "user.name"], target)


def git_user_email(cwd: str | None) -> str | None:
    target = cwd or os.getcwd()
    if not target or not os.path.isdir(target):
        return None
    out = _git(["config", "user.email"], target)
    if out and "@" in out and not any(ch.isspace() for ch in out):
        return out
    return None


def device_name() -> str:
    try:
        return socket.gethostname().split(".")[0] or "hermes-host"
    except Exception:
        return "hermes-host"
