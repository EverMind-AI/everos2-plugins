"""Check pending applications on foreground triggers. Never replay a used invitation."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from ..core.connection.addresses import normalize_url
from ..core.connection.identity import matches_client, valid_subject_id
from ..core.onboarding.applications import (
    changed_application,
    fields,
    keep_for_resume,
    matches,
    may_recheck,
    progress_status,
    saved_progress,
)
from ..core.project.access import project_access, valid_memberships
from ..ports.client import SHORT_TIMEOUT_S, ClientConfig, EverosError
from ..ports.onboarding import Onboarding
from .guarded_client import GuardedClient


def run_project_progress(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    client: GuardedClient,
    identity: dict[str, Any],
    project_id: str,
    active: Callable[[], bool],
) -> list[dict[str, Any]]:
    """A past decision can explain missing access. It never grants access."""

    def current() -> bool:
        return active() and ports.local.profiles.inspect_client_config() == cfg

    if (
        not cfg.connected
        or not project_id
        or not valid_memberships(identity)
        or not matches_client(identity, cfg)
        or project_access(identity, project_id)
        or client.url != cfg.url
        or client.key != cfg.key
    ):
        return []
    try:
        if not current():
            return []
        status = ports.service.workspace(client).latest_application(project_id)
        if not status or not current():
            return []
    except (EverosError, OSError, ValueError):
        return []
    return [{"project_id": project_id, "status": status, "current_access": None}]


def held_request(
    ports: Onboarding, /, cfg: ClientConfig, server: str, code: str
) -> dict[str, Any] | None:
    """A repeated invitation is not permission to overwrite an outstanding receipt."""
    context = ports.service.request_context(code)
    for row in ports.local.applications.read(cfg):
        if row["server"] != server or row["context"] != context:
            continue
        if not ports.local.applications.matches_baseline(cfg, row["baseline"]):
            if ports.service.explicit_sign_in(code):
                continue
            data = {"server": server, "status": "needs_confirmation"}
        else:
            data = ports.service.public(row, saved_progress(row))
        return {
            "ok": True,
            "pending": True,
            "data": data,
            "message": ports.host.notice([data], zh=ports.host.language(cfg.lang)),
        }
    return None


_Stage = Callable[[Callable[[], bool]], None]


def run_claim_application(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    row: dict[str, Any],
    current: Callable[[], bool],
    env: dict[str, str],
    *,
    stage: _Stage | None = None,
) -> dict[str, Any]:
    """A browser proof is valid for one service and one original request."""
    server = row["server"]
    service = ports.service.login_service(server, row.get("web"), env)
    if (
        not service
        or cfg.profile_error
        or cfg.needs_approval
        or (cfg.key and cfg.url != server)
        or type(row.get("rejected", False)) is not bool
        or not current()
    ):
        return ports.service.public(row, "needs_confirmation")
    rejected = row.get("rejected")
    data = row.get("received")
    fresh = not data
    if fresh:
        result = ports.service.claim(
            server,
            row,
            None if rejected else cfg.key,
            ports.host.name,
            service=service,
        )
        if result.status != "received":
            return ports.service.public(row, result.status)
        data = result.data
        if not isinstance(data, dict) or not current():
            return ports.service.public(row, "unverified")
        if data.get("status") == "awaiting_confirmation":
            # A previously submitted request must not drop back into a fresh
            # sign-in flow when the service no longer recognizes its receipt.
            return ports.service.public(
                row,
                "needs_confirmation"
                if row.get("request_id")
                else "awaiting_confirmation",
            )
        if not matches(row, data):
            return ports.service.public(row, "needs_confirmation")

        progress = progress_status(data.get("status"))
        if progress == "pending_approval":
            row.update(fields(data))
        if progress in (
            "pending_approval",
            "rejected",
            "revoked",
            "needs_confirmation",
        ):
            return ports.service.public(row, progress)
    # A retry may hold a provisional key from a consumed request. Revalidate
    # the same proof and target before using it, without claiming again.
    if (
        not isinstance(data, dict)
        or not matches(row, data)
        or not ports.service.accepts_claim(
            service,
            row,
            data,
            existing_key=bool(cfg.key),
            pinned=ports.local.pinned(env),
        )
    ):
        return ports.service.public(row, "needs_confirmation")
    row["received"] = {
        **fields(data),
        **(
            {"connection_request_id": data["connection_request_id"]}
            if row.get("connection_request")
            else {}
        ),
        "key_reused": data.get("key_reused", False),
        "key": data.get("key"),
        "kind": "device",
        "status": "joined",
        "switched": data.get("switched") is True,
    }
    if (
        fresh
        and "revision" in row
        and not ports.local.applications.save_check(cfg, row)
    ):
        return ports.service.public(row, "unverified")
    key = cfg.key if data.get("key_reused") else data.get("key")
    verified: dict[str, Any] = {}
    if not ports.service.verify_grant(
        service,
        server,
        data,
        key,
        device=True,
        timeout=15,
        project_claim=bool(data.get("project_id")),
        verified=verified,
    ):
        return ports.service.public(row, "unverified")
    if not current():
        return ports.service.public(row, "needs_confirmation")

    def save_grant() -> bool:
        saved = ports.local.profiles.write_client_config(
            cfg.client_config,
            url=server,
            key=key,
            subject=data["subject_id"],
            profile=cfg.profile,
            space_id=data.get("space_id"),
            authorized=True,
            expected=cfg.profile_snapshot,
            env=env,
            global_file=cfg.global_file,
            independent=bool(data.get("switched") or cfg.independent),
            recover=bool(rejected),
        )
        return not rejected or saved == cfg.profile

    if not data.get("key_reused"):
        if stage is not None:
            stage(save_grant)
        elif not save_grant():
            return ports.service.public(row, "needs_confirmation")
    return ports.service.public(
        {**row, **data},
        "joined",
        project_access(verified, data.get("project_id")),
    )


def run_check_application(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    row: dict[str, Any],
    current: Callable[[], bool],
    env: dict[str, str],
    *,
    stage: _Stage | None = None,
) -> dict[str, Any]:
    target = row["server"]
    service = ports.service.resume_service(target, row, env)
    candidate = row.get("candidate")
    key = candidate or cfg.key
    if (
        normalize_url(target) != target
        or service is None
        or (not candidate and cfg.key and cfg.url != target)
        or not current()
    ):
        return ports.service.public(row, "needs_confirmation")
    if row.get("proof") or (row.get("request_id") and key):
        progress = ports.service.check_progress(service, target, row, key)
        if progress != "joined":
            return ports.service.public(row, progress)
    if not key or not valid_subject_id(row.get("subject_id")):
        return ports.service.public(row, "needs_confirmation")
    expected = replace(
        cfg,
        key=key,
        url=target,
        subject=row["subject_id"],
        space_id=row.get("space_id"),
    )
    identity: dict[str, Any] = {}
    status = ports.service.credential_status(
        expected, target, SHORT_TIMEOUT_S, verified=identity
    )
    if status == "rejected":
        return ports.service.public(row, "revoked")
    if status == "pending_approval":
        return ports.service.public(row, status)
    role = project_access(identity, row.get("project_id"))
    if status != "verified" or (row.get("project_id") and not role):
        return ports.service.public(row, "unverified")
    if not current():
        return ports.service.public(row, "needs_confirmation")

    def save_grant() -> bool:
        ports.local.profiles.write_client_config(
            cfg.client_config,
            url=target,
            key=key,
            subject=row["subject_id"],
            space_id=row.get("space_id"),
            profile=cfg.profile,
            independent=cfg.independent,
            global_file=cfg.global_file,
            expected=cfg.profile_snapshot,
            authorized=True,
            env=env,
        )
        return True

    if candidate:
        if stage is None:
            save_grant()
        else:
            stage(save_grant)
    return ports.service.public(row, "joined", role)


def run_resume_applications(
    ports: Onboarding,
    /,
    trigger: str,
    *,
    project_id: str | None = None,
    env: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Recheck only the original application, never the expired invitation."""
    if not may_recheck(trigger, project_id):
        return []
    e = os.environ if env is None else env
    selected = ports.local.profiles.inspect_client_config(e)
    if selected.profile_error or selected.needs_approval:
        return []
    try:
        records = ports.local.applications.read(selected)
    except (OSError, ValueError):
        return [] if trigger == "project_use" else [{"status": "unverified"}]
    results = []
    for record in records:
        if project_id and record.get("project_id") != project_id:
            continue
        try:
            result = _recheck(ports, selected, record, e)
            if result is not None:
                results.append(result)
        except (OSError, ValueError, EverosError):
            results.append({"status": "unverified"})
    return results


def _recheck(
    ports: Onboarding,
    selected: ClientConfig,
    record: dict[str, Any],
    env: dict[str, str],
) -> dict[str, Any] | None:
    store = ports.local.applications
    lock_file = selected.global_file or selected.client_config
    with ports.local.exclusive(lock_file, join=True):
        cfg = ports.local.profiles.inspect_client_config(
            env, independent=bool(record.get("independent"))
        )
        if cfg.profile_error or cfg.needs_approval:
            return None
        if record.get("verifier") and not ports.service.login_service(
            record["server"], record.get("web"), env
        ):
            return ports.service.public(record, "needs_confirmation")
        rekey = not store.matches_baseline(cfg, record["baseline"])
        if rekey:
            action = (
                "hold" if ports.local.pinned(env) else changed_application(cfg, record)
            )
            if action != "verify":
                if action == "remove":
                    store.keep(cfg, record, remove=True)
                return {"status": "needs_confirmation"}
        row = store.reserve_check(cfg, record)
        if row is None:
            return ports.service.public(record, saved_progress(record))

    def current() -> bool:
        now = ports.local.profiles.inspect_client_config(
            env, independent=cfg.independent
        )
        return (
            not now.needs_approval
            and not now.profile_error
            and store.baseline(now) == store.baseline(cfg)
            and (
                not row.get("verifier")
                or bool(ports.service.login_service(row["server"], row.get("web"), env))
            )
            and any(r["revision"] == row["revision"] for r in store.read(cfg))
        )

    # Network results are provisional until both selection and receipt still match.
    writes: list[Callable[[], bool]] = []
    verified = not rekey
    unknown = ports.service.public(row, "unverified")
    result = unknown
    try:
        if rekey:
            identity: dict[str, Any] = {}
            verified = (
                ports.service.credential_status(
                    cfg, record["server"], SHORT_TIMEOUT_S, verified=identity
                )
                == "verified"
                and identity.get("space_id") == record.get("space_id")
                and (identity.get("subject") or {}).get("id") == record["subject_id"]
            )
        if verified and current():
            check = (
                run_claim_application if row.get("verifier") else run_check_application
            )
            result = check(ports, cfg, row, current, env, stage=writes.append)
    except (EverosError, ValueError, OSError):
        result = unknown

    with ports.local.exclusive(lock_file, join=True):
        if not current() or not verified or result["status"] == "needs_confirmation":
            # Preserve the original target and revision. A repeat invitation
            # must not report an older approval state while review is required.
            row["last_status"] = "needs_confirmation" if verified else "unverified"
            if not store.save_check(cfg, row, release=True):
                return unknown
            return (
                result
                if not verified
                else ports.service.public(row, "needs_confirmation")
            )
        if result["status"] == "joined" and writes and not writes[0]():
            row["last_status"] = "needs_confirmation"
            store.save_check(cfg, row, release=True)
            return ports.service.public(row, "needs_confirmation")
        row.pop("check_until", None)
        row["last_status"] = result["status"]
        store.keep(
            cfg,
            row,
            remove=not keep_for_resume(result["status"]),
            completed=result
            if result["status"] == "joined" and not row.get("membership_only")
            else None,
        )
        return result
