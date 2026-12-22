"""Handle startup, active status checks and previously observed application failures."""

from __future__ import annotations

import contextlib
from typing import TYPE_CHECKING, Any

from ....assembly import local
from ....core.tools.access import project_activity_allowed
from ....ports.memory import ControlBlockedError
from .workflows import resume_applications, resume_pairing

if TYPE_CHECKING:
    from .provider import NativeProvider


def _resume_session(provider: NativeProvider, sid: str) -> None:
    with contextlib.suppress(ControlBlockedError, OSError, ValueError):
        state = provider._controls(sid, local.profiles.inspect_client_config()).read()
        # Lifecycle dispatches only primary sessions here, before it records
        # the incoming session's role on the provider.
        if project_activity_allowed(state, primary=True):
            resume_pairing()
            failures = [
                row
                for row in resume_applications("session_start")
                if row["status"]
                in ("rejected", "revoked", "needs_confirmation", "key_limit")
            ]
            if failures:
                with provider._lock:
                    provider._application_failures = (
                        local.applications.baseline(
                            local.profiles.inspect_client_config()
                        ),
                        failures,
                    )


def _check_progress(
    provider: NativeProvider, project_id: str | None = None
) -> list[dict[str, Any]]:
    results = resume_applications("status", project_id=project_id)
    with provider._lock:
        previous = provider._application_failures
        if previous:
            signature, rows = previous
            provider._application_failures = None
            if (
                local.applications.baseline(local.profiles.inspect_client_config())
                == signature
            ):
                remaining = []
                for row in rows:
                    if project_id and row.get("project_id") != project_id:
                        remaining.append(row)
                    elif not any(
                        current.get("project_id") == row.get("project_id")
                        for current in results
                    ):
                        results.append(row)
                if remaining:
                    provider._application_failures = signature, remaining
    return results
