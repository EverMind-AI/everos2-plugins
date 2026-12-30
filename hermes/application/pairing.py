"""Manage one local verification worker. An application awaiting a decision is not polled."""

from __future__ import annotations

import json
import os
import secrets
import time
from pathlib import Path
from typing import Any

from ..core.connection.bindings import same_snapshot
from ..ports.client import ClientConfig, EverosError
from ..ports.onboarding import Onboarding
from .approvals import held_request, run_claim_application
from .join_transaction import service_revision
from .verification import run_after_join


def run_pairing_status(
    ports: Onboarding, /, cfg: ClientConfig
) -> dict[str, str] | None:
    selected = run_pair_state(ports, cfg)
    if selected or cfg.independent or ports.local.pinned(os.environ):
        return selected
    independent = ports.local.profiles.inspect_client_config(independent=True)
    if independent.global_file == cfg.global_file:
        return run_pair_state(ports, independent)
    return None


def run_pair_modes(ports: Onboarding, /) -> tuple[bool, ...]:
    return (False,) if ports.local.pinned(os.environ) else (False, True)


def run_cancel_pairing(ports: Onboarding, /) -> None:
    """Cancel this assistant's live verification, not other application receipts."""
    selected = ports.local.profiles.inspect_client_config()
    if selected.profile_error or selected.needs_approval:
        return
    with ports.local.exclusive(
        selected.global_file or selected.client_config, join=True
    ):
        for independent in run_pair_modes(ports):
            cfg = ports.local.profiles.inspect_client_config(independent=independent)
            if (
                cfg.profile_error
                or cfg.needs_approval
                or cfg.global_file != selected.global_file
            ):
                continue
            if (run_pair_state(ports, cfg) or {}).get("connection") == "pending":
                ports.local.remove_pair(ports.local.pair_path(cfg))


def _unexpired(state: dict[str, Any]) -> bool:
    until = state.get("until")
    return type(until) in (int, float) and time.time() < until < 253402300800


def _confirmation_issue(state: dict[str, Any]) -> dict[str, str] | None:
    if not state.get("connection_request"):
        return None
    stage = state.get("failure")
    if state.get("verifier") and not _unexpired(state):
        stage = "confirmation_timeout"
    if stage not in ("confirmation_expired", "confirmation_timeout"):
        return None
    expired = stage == "confirmation_expired"
    return {
        "connection": "not_authorized" if expired else "unverified",
        "stage": stage,
        "message": (
            "EverOS reported an expired confirmation. " if expired
            else "Local confirmation ended. Server result unknown. "
        ) + "Never reuse the old link. If already confirmed, check progress first. "
        "Otherwise ask for a new console message and use everos_join once.",
    }


def run_pair_state(ports: Onboarding, /, cfg: ClientConfig) -> dict[str, str] | None:
    try:
        state = ports.local.read_pair(ports.local.pair_path(cfg))
    except (OSError, ValueError):
        return {
            "connection": "unverified",
            "message": "Could not safely read the local confirmation. Check its file permissions before retrying. Saved credentials were kept.",
        }
    if not ports.local.applications.matches_baseline(
        cfg, state.get("baseline")
    ):
        return None
    if not _unexpired(state) and not state.get("verifier"):
        return None
    issue = _confirmation_issue(state)
    if issue:
        server, web = ports.service.login_endpoints(
            os.environ, state.get("server"), state.get("web")
        )
        if web and (server, web) == (state.get("server"), state.get("web")):
            issue["message"] += " Console: " + web
            issue["console_url"] = web
        return issue
    if not _unexpired(state):
        return None
    if (state.get("review") and ports.local.worker_alive(state)) or state.get(
        "verifier"
    ):
        return {
            "connection": "pending",
            "stage": "awaiting_confirmation",
            "session_recording": "not_verified",
            "message": (
                "Call everos_join once for a new console link, even while an earlier confirmation is pending. "
                "Never reuse an earlier reply's link. Only the person can confirm in EverOS."
                if state.get("connection_request")
                else "Ask only for confirmation on the EverOS page. No technical details, links or check-in request."
            ),
        }
    if state.get("failure") == "interrupted":
        return {
            "connection": "not_authorized",
            "message": "Sign-in was interrupted. Check your saved connection before retrying.",
        }
    if state.get("failure") == "select":
        return {
            "connection": "needs_confirmation",
            "message": ports.host.notice(
                [{"status": "needs_confirmation"}], zh=ports.host.language(cfg.lang)
            ),
        }
    if state.get("failure") == "key_limit":
        return {
            "connection": "key_limit",
            "message": "Review unused keys and plan limits before retrying. Do not disconnect other assistants automatically.",
        }
    if state.get("failure") in ("rejected", "revoked"):
        return {
            "connection": "not_authorized",
            "stage": state["failure"],
            "message": ports.host.notice(
                [{"status": state["failure"]}], zh=ports.host.language(cfg.lang)
            ),
        }
    if state.get("failure"):
        return {
            "connection": "not_authorized",
            "message": "Check the identity and service before starting again.",
        }
    return None


def run_resume_pairing(ports: Onboarding, /) -> None:
    for independent in run_pair_modes(ports):
        cfg = ports.local.profiles.inspect_client_config(independent=independent)
        file = ports.local.pair_path(cfg)
        try:
            if not ports.local.read_pair(file).get("verifier"):
                continue
            with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
                selected = ports.local.profiles.inspect_client_config(
                    independent=independent
                )
                state = ports.local.read_pair(file)
                if (
                    ports.local.pair_path(selected) == file
                    and state.get("verifier")
                    and _unexpired(state)
                    and ports.local.applications.matches_baseline(
                        selected, state.get("baseline")
                    )
                    and (state.get("server"), state.get("web"))
                    == ports.service.login_endpoints(
                        os.environ, state.get("server"), state.get("web")
                    )
                    and not ports.local.worker_alive(state)
                ):
                    ports.host.launch(file, state, independent, os.environ)
        except (OSError, ValueError):
            # The explicit status command reports the unreadable confirmation.
            continue


def run_begin_pair(
    ports: Onboarding,
    /,
    code: str,
    cfg: ClientConfig,
    env: dict[str, str],
    *,
    action: str = "join",
    expected: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Compatibility for callers initiating sign-in on the configured service."""
    return run_begin_login(
        ports,
        ports.service.login_endpoints(env)[0],
        code,
        cfg,
        env,
        action=action,
        expected=expected,
    )


def run_begin_login(
    ports: Onboarding,
    /,
    target: str | None,
    code: str,
    cfg: ClientConfig,
    env: dict[str, str],
    *,
    action: str = "join",
    invitation_session: str | None = None,
    expected: dict[str, str] | None = None,
) -> dict[str, Any]:
    """A settings change during preview cannot move an invitation to a different server."""
    expected = expected or {}
    server, web = ports.service.login_endpoints(env, target)
    refused = {
        "ok": False,
        "message": f"EverOS: check your EverOS address and profile. Existing credentials were kept. Target: {server or 'unavailable'}. "
        + ports.host.hints["add_here"],
    }
    if (
        not server
        or cfg.profile_error
        or cfg.needs_approval
        or server != target
        or not web
        or (cfg.url and cfg.url != server and (cfg.key or env.get("EVEROS_URL")))
    ):
        return refused
    prior = held_request(ports, cfg, server, code)
    if prior:
        return prior
    revision = service_revision(ports, env, server)
    auth = ports.service.credential_status(cfg, server)
    if auth == "pending_approval":
        return {"ok": False, "reason": "pending_approval", "message": ports.host.hints["pending"]}
    if auth == "management":
        return {"ok": False, "reason": "management", "message": ports.host.hints["owner"]}
    if auth == "unverified":
        return {
            "ok": False,
            "message": "Cannot reach this service or verify your identity. Check the address and VPN before retrying.",
        }
    # This lookup can only confirm an existing membership. It cannot grant
    # membership or issue credentials, including in inspect mode.
    if auth == "verified" and ports.service.membership_only(code):
        try:
            service = ports.service.login_service(server, web, env)
            if service is None:
                return refused
            outcome, verified = ports.service.existing_membership(
                server, cfg.key, code, expected, service=service
            )
        except EverosError:
            return refused
        if outcome == "joined":
            data = {
                "subject_id": verified["subject"]["id"],
                "space_id": verified.get("space_id"),
            }
            if action == "inspect":
                return {
                    "ok": True,
                    "data": {"status": "joined", "space_id": data["space_id"]},
                    "message": "Already a member. No request was submitted.",
                }
            return {
                "ok": True,
                "data": {
                    **ports.service.public({**data, "server": server}, "joined"),
                    "key_reused": True,
                    "kind": "team",
                },
                "message": run_after_join(
                    ports,
                    server,
                    cfg.key,
                    verified,
                    ports.host.language(cfg.lang, env),
                ),
            }
        if outcome != "login":
            return refused
    if action == "inspect":
        return {
            "ok": False,
            "message": "Sign in on the original invitation page to inspect it. No application was submitted.",
        }
    if action == "join_only":
        return {
            "ok": True,
            "pending": True,
            "data": {"status": "web_only", "submitted": False},
            "message": "Join on the original invitation page. This assistant will stay unchanged.",
        }
    # Serialize worker publication, never the network lookup or the person's decision.
    with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
        current = ports.local.profiles.inspect_client_config(
            env, independent=cfg.independent
        )
        if (
            not same_snapshot(current, cfg)
            or service_revision(ports, env, server) != revision
        ):
            return refused
        prior = held_request(ports, cfg, server, code)
        if prior:
            return prior
        file = ports.local.pair_path(cfg)
        try:
            state = ports.local.read_pair(file)
        except (OSError, ValueError):
            return refused
        issue = _confirmation_issue(state)
        if (
            issue
            and state.get("context") == ports.service.request_context(code)
            and ports.local.applications.matches_baseline(cfg, state.get("baseline"))
        ):
            return {"ok": False, **issue, "console_url": web}
        if (
            state.get("verifier") and _unexpired(state)
            and state.get("invitation_session")
            and state["invitation_session"] != invitation_session
            and (state.get("connection_request") or ports.service.connection_request(code))
        ):
            return {"ok": False, "message": "Finish the connection in the original chat first."}
        labels = ports.local.digest(json.dumps(expected, sort_keys=True))
        if (
            state.get("context") != ports.service.request_context(code)
            or state.get("labels") != labels
            or not _unexpired(state)
            or state.get("server") != server
            or state.get("web") != web
            or not ports.local.applications.matches_baseline(cfg, state.get("baseline"))
            or not state.get("verifier")
        ):
            state = {
                "verifier": secrets.token_hex(32),
                **(
                    {"invitation_session": invitation_session}
                    if invitation_session
                    else {}
                ),
                "context": ports.service.request_context(code),
                "labels": labels,
                "project": ports.service.project_invitation(code),
                "connection_request": ports.service.connection_request(code),
                "rejected": auth == "rejected",
                "until": time.time() + 600,
                "server": server,
                "web": web,
                "baseline": ports.local.applications.baseline(cfg),
            }
        if not ports.local.worker_alive(state):
            try:
                ports.host.launch(file, state, cfg.independent, env)
            except (OSError, ValueError):
                return {
                    "ok": False,
                    "message": "Could not start verification. Check local permissions and retry.",
                }
    challenge = ports.local.digest(state["verifier"])
    suffix = ".connected" if auth == "verified" and not ports.local.pinned(env) else ""
    url = ports.service.invitation_page(
        web, code, expected, f"{ports.host.name}.{challenge}{suffix}"
    )
    return {
        "ok": True,
        "pending": True,
        "data": {
            "status": "awaiting_confirmation",
            "submitted": False,
            "target_verified": False,
            "session_recording": "not_verified",
        },
        "message": ports.host.login_prompt(url, challenge),
    }


def run_watch_pair(ports: Onboarding, /, independent: bool) -> None:
    cfg = ports.local.profiles.inspect_client_config(independent=independent)
    file = ports.local.pair_path(cfg)
    try:
        state = ports.local.read_pair(file)
    except (OSError, ValueError):
        return
    server, web = ports.service.login_endpoints(
        os.environ, state.get("server"), state.get("web")
    )
    if not server or not web or not state.get("verifier"):
        return

    def owned() -> bool:
        try:
            current = ports.local.read_pair(file)
        except (OSError, ValueError):
            return False
        return (
            current.get("pid") == os.getpid()
            and current.get("verifier") == state["verifier"]
        )

    interrupted = False
    try:
        run_poll_pair(ports, cfg, independent, server, web, state, file)
    except (OSError, ValueError, OverflowError):
        interrupted = True
    finally:
        # Do not overwrite a request published while this worker was checking.
        with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
            if owned():
                if interrupted:
                    ports.local.save_pair(
                        file,
                        {
                            "baseline": ports.local.applications.baseline(cfg),
                            "until": time.time() + 600,
                            "failure": "interrupted",
                        },
                    )
                else:
                    ports.local.remove_pair(file)


def run_poll_pair(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    independent: bool,
    server: str,
    web: str,
    state: dict[str, Any],
    file: Path,
) -> None:
    if not _unexpired(state) or not isinstance(state.get("context"), str):
        return

    def same() -> bool:
        snapshot = ports.local.read_pair(file)
        return (
            snapshot.get("pid") == os.getpid()
            and state["verifier"] == snapshot.get("verifier")
            and (server, web)
            == (state.get("server"), state.get("web"))
            == ports.service.login_endpoints(os.environ, server)
            and ports.local.applications.matches_baseline(
                ports.local.profiles.inspect_client_config(independent=independent),
                state.get("baseline"),
            )
        )

    delay = 1.3
    row = dict(state)
    while _unexpired(state) and same():
        # Wait only for the person at the browser. A pending application
        # outlives this worker and is checked only by a foreground trigger.
        writes = []
        try:
            result = run_claim_application(
                ports, cfg, row, same, os.environ, stage=writes.append
            )
        except EverosError:
            result = {"status": "unverified"}
        with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
            if not same():
                return
            if result["status"] == "joined" and writes and not writes[0]():
                result = {"status": "needs_confirmation"}
            if result["status"] == "joined":
                ports.local.applications.keep(cfg, row, remove=True, completed=result)
                return
            if not same():
                return
            status = result["status"]
            if status == "unverified" and not row.get("received"):
                delay = min(delay * 2, 30)
            elif status in ("pending_approval", "unverified"):
                ports.local.applications.keep(cfg, {**row, "last_status": status})
                return
            elif status != "awaiting_confirmation":
                if status != "joined":
                    ports.local.save_pair(
                        file,
                        {
                            "baseline": ports.local.applications.baseline(cfg),
                            "until": time.time() + 600,
                            **(
                                {"context": state["context"], "connection_request": True,
                                 "server": server, "web": web}
                                if status == "confirmation_expired" else {}
                            ),
                            "failure": "select"
                            if status == "needs_confirmation"
                            else status,
                        },
                    )
                return
        time.sleep(delay)
    if state.get("connection_request") and not _unexpired(state):
        with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
            if same():
                ports.local.save_pair(file, {
                    "baseline": state["baseline"], "context": state["context"],
                    "server": server, "web": web,
                    "connection_request": True, "until": time.time() + 600,
                    "failure": "confirmation_timeout",
                })
