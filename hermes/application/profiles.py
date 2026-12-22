"""Revalidate each requested binding before committing the snapshot under its lock."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace

from ..core.connection.addresses import normalize_url
from ..core.connection.bindings import profile_choice
from ..core.connection.identity import valid_saved_identity
from ..ports.client import SHORT_TIMEOUT_S, ClientConfig
from ..ports.onboarding import Onboarding


def _verify_default(ports: Onboarding, cfg: ClientConfig, target: dict) -> str:
    url = normalize_url(target["url"])
    if not url or not valid_saved_identity(
        target.get("subject"), target.get("space_id")
    ):
        return "unverified"
    check = replace(
        cfg,
        url=url,
        key=target["key"],
        subject=target.get("subject"),
        space_id=target.get("space_id"),
    )
    return ports.service.credential_status(check, url, SHORT_TIMEOUT_S)


def run_profile_choice(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    pool: dict,
    action: str,
    name: str,
    *,
    active: Callable[[], bool] | None,
) -> str:
    profiles = ports.local.profiles
    path = cfg.global_file or cfg.client_config
    target = pool["profiles"].get(name)
    if not target or ports.service.includes_credential(name) or target["key"] in name:
        return "changed"
    # A verified snapshot cannot be transferred to a different target.
    status = (
        _verify_default(ports, cfg, target) if action in ("here", "default") else None
    )
    decision = profile_choice(
        action,
        name,
        host=ports.host.name,
        default=pool["default"],
        bindings=pool["assistants"],
        legacy=profiles.has_legacy_profile(path),
        verified=status == "verified",
    )
    if decision.action != "COMMIT":
        if decision.reason == "unverified" and status == "pending_approval":
            return "pending_approval"
        return decision.reason
    if not profiles.commit_profile_choice(cfg, pool, decision, active=active):
        return "changed"
    return "committed"


# Preserve the original two-argument Python helper for by-path integrations.
