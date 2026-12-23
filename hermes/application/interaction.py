"""Launch one private review via a pipe. Neither secret nor code enters subprocess arguments."""

from __future__ import annotations

from typing import Any

from ..core.connection.addresses import normalize_url
from ..ports.client import ClientConfig
from ..ports.onboarding import Onboarding
from .join_transaction import service_revision
from .pairing import run_pair_state


def incomplete_choice(reason: str) -> dict[str, Any] | None:
    """Do not start another prompt after an inconclusive interaction."""
    message = {
        "busy": "A choice is already open. Nothing changed.",
        "timed_out": "The time to choose expired. Nothing changed.",
        "unanswered": "No choice was confirmed. Nothing changed.",
    }.get(reason)
    return {"ok": False, "status": reason, "message": message} if message else None


def run_offer_switch(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    target: str,
    code: str,
    env: dict[str, str],
    *,
    application: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Get the user's decision locally, before sending anything to the new service."""
    if (
        not cfg.url
        or not target
        or normalize_url(target) != target
        or any(
            len(value) > 2048
            or not value.isprintable()
            or ports.service.includes_credential(value)
            for value in (cfg.url, target)
        )
        or len(code) > 16384
    ):
        return {
            "ok": False,
            "message": "Check the service address and use one original invitation.",
        }
    fresh = ports.local.profiles.inspect_client_config(env, independent=True)
    if fresh.profile_error or ports.local.applications.baseline(
        ports.local.profiles.inspect_client_config(env)
    ) != ports.local.applications.baseline(cfg):
        return {
            "ok": False,
            "message": "The connection changed. Check the current identity and try again.",
        }
    if any(
        (run_pair_state(ports, c) or {}).get("connection") in ("pending", "unverified")
        for c in (cfg, fresh)
    ):
        return {
            "ok": False,
            "message": "A connection request is already open. Finish it or cancel it before trying again.",
        }
    return run_request_review(
        ports,
        fresh,
        target,
        code,
        "",
        env,
        switching=cfg.url,
        source_baseline=ports.local.applications.baseline(cfg),
        application=application,
    )


def run_request_review(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    target: str,
    code: str,
    secret: str,
    env: dict[str, str],
    *,
    switching: str | None = None,
    source_baseline: str | None = None,
    application: dict[str, Any] | None = None,
    member: dict[str, Any] | None = None,
    choose: bool = False,
) -> dict[str, Any]:
    """Send the invitation over a private pipe. It never enters process arguments."""
    if (run_pair_state(ports, cfg) or {}).get("connection") == "unverified":
        return {
            "ok": False,
            "message": "Check local confirmation file permissions. Nothing was submitted.",
        }
    return ports.host.review(
        dict(
            code=code,
            invitation=ports.local.digest(secret),
            target=target,
            switching=switching,
            source_baseline=source_baseline,
            application=application,
            member=member,
            choose=choose,
            endpoints=ports.service.login_endpoints(env, target),
            revision=service_revision(ports, env, target),
            independent=cfg.independent,
            baseline=ports.local.applications.baseline(cfg),
        ),
        env,
    )
