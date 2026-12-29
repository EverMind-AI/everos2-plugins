"""Report verified identity, application progress and observed memory capabilities separately."""

from __future__ import annotations

import json
import os
from typing import TYPE_CHECKING, Any

from ....application.guarded_client import GuardedClient
from ....application.introduction import joined_context
from ....assembly import local, service
from ....core.memory.evidence import _recording_evidence
from ....core.project.access import valid_memberships
from ....core.tools.access import same_tool_context
from ....ports.client import SHORT_TIMEOUT_S, ClientConfig, EverosError
from ....ports.memory import ControlBlockedError
from .automation import automation_review
from .connection_summary import (
    _SWITCH_HINT,
    connection_summary,
    display_name,
    prompt_language,
    recording_notice,
    use_chinese,
)
from .interaction import active_conversation
from .join_prompts import notice as application_notice
from .join_prompts import onboarding
from .project_hint import PROJECT_READS_HINT
from .workflows import connection_details, pairing_status, project_progress, welcome

if TYPE_CHECKING:
    from .provider import NativeProvider


def _session_destination_view(
    provider: NativeProvider,
    sid: str,
    cfg: ClientConfig,
    state: dict[str, Any],
) -> tuple[str | None, bool]:
    project = (
        state["project_id"]
        if "project_id" in state
        else state.get("initial_project")
    )
    personal = state["destination"] == "personal"
    if state["destination"] == "auto":
        if (
            "project_id" in state and state["project_id"] is None
        ) or (
            "project_id" not in state
            and "initial_project" in state
            and state["initial_project"] is None
        ):
            personal = True
        with provider._lock:
            if provider._cfg_sig == cfg.binding:
                if sid in provider._project_by_session:
                    project = provider._project_by_session[sid]
                    personal = project is None
                elif sid in provider._initial_project:
                    project = provider._initial_project[sid]
                    personal = project is None
    return project, personal


def _render_memory_message(
    provider: NativeProvider,
    sid: str,
    cfg: ClientConfig,
    state: dict[str, Any],
    identity: dict[str, Any],
    scope: dict[str, Any] | None,
    *,
    observed: bool,
    language: str | None,
) -> tuple[str | None, str]:
    project, personal = _session_destination_view(provider, sid, cfg, state)
    zh = prompt_language(cfg.lang, language) == "zh"
    off = not state.get("upload", True)
    pause = state.get("recording_pause") if state["destination"] == "auto" else None
    message = connection_summary(
        identity,
        scope,
        lambda text: service.includes_credential(text) or cfg.key in text,
        zh=zh,
        observed=observed,
        session_project=None if (off or pause) else project,
        personal=personal and not off and not pause,
        **({"paused": True} if off else {}),
    )
    if not off and pause:
        message += ("" if zh else " ") + recording_notice(pause, zh=zh)
    return project, message


def _memory_status(
    provider: NativeProvider,
    sid: str,
    cfg: ClientConfig,
    client: GuardedClient,
    state: dict[str, Any],
    identity: dict[str, Any],
) -> tuple[dict[str, Any] | None, str]:
    # A separate command process may not have seen this session yet.
    # Only describe a destination we know belongs to this connection.
    project, personal = _session_destination_view(provider, sid, cfg, state)
    zh = use_chinese(cfg.lang)
    off = not state.get("upload", True)
    pause = state.get("recording_pause") if state["destination"] == "auto" else None
    scope, message = connection_details(
        client,
        identity,
        zh=zh,
        session_project=None if (off or pause) else project,
        personal=personal and not off and not pause,
        paused=off,
    )
    if not off and pause:
        message += ("" if zh else " ") + recording_notice(pause, zh=zh)
    return scope, message


def status_tool(
    provider: NativeProvider,
    cfg: ClientConfig,
    client: GuardedClient | None,
    args: dict[str, Any],
    sid: str,
    state: dict[str, Any],
    identity: dict[str, Any],
    checked_applications: list[dict[str, Any]],
    notice: str,
) -> str:
    pairing = pairing_status(cfg)
    if not cfg.connected and pairing:
        return json.dumps(
            {
                "ok": True,
                "connected": False,
                **automation_review(cfg.lang, {}),
                "capture": "not_verified",
                "recall": "not_verified",
                "applications": checked_applications,
                **pairing,
            }
        )
    if not cfg.connected and checked_applications:
        latest = checked_applications[-1]["status"]
        return json.dumps(
            {
                "ok": True,
                "connected": False,
                "connection": latest if latest != "joined" else "unverified",
                **automation_review(cfg.lang, {}),
                "capture": "not_verified",
                "recall": "not_verified",
                "applications": checked_applications,
                "message": notice
                or "Check the original application. No new submission.",
            }
        )
    if not cfg.connected:
        return json.dumps(
            {
                "ok": True,
                "connected": False,
                **automation_review(cfg.lang, {}),
                "capture": "not_verified",
                "recall": "not_verified",
                "connection": "broken"
                if cfg.profile_error
                else "needs_confirmation"
                if cfg.needs_approval
                else "not_configured",
                "message": onboarding(cfg),
            },
            ensure_ascii=False,
        )
    status_snap = (
        provider._probe_status(cfg, client, timeout=SHORT_TIMEOUT_S, force=True)
        if client
        else {"ok": False, "raw": {}}
    )
    tracks = (status_snap.get("raw") or {}).get("tracks") or {}
    scope: dict[str, Any] | None = None
    if client is not None:
        try:
            scope = client.assistant_scope()
        except ControlBlockedError as err:
            return json.dumps(
                {
                    "ok": False,
                    "connected": False,
                    "connection": "unverified",
                    "capture": "not_verified",
                    "recall": "not_verified",
                    "message": str(err),
                }
            )
        except (EverosError, OSError, ValueError):
            scope = None
    try:
        latest_state = provider._controls(sid, cfg).read()
    except (ControlBlockedError, OSError) as err:
        return json.dumps(
            {
                "ok": False,
                "connected": False,
                "connection": "unverified",
                "capture": "not_verified",
                "recall": "not_verified",
                "message": str(err),
            }
        )
    if latest_state.get("target_paused"):
        return json.dumps(
            {
                "ok": True,
                "upload": latest_state["upload"],
                "connection": "target_paused",
                "target_paused": True,
                "capture": "paused",
                "recall": "paused",
                "destination": latest_state["destination"],
                "message": _SWITCH_HINT,
            }
        )
    if not same_tool_context(state, latest_state):
        return json.dumps(
            {
                "ok": False,
                "connected": False,
                "connection": "unverified",
                "capture": "not_verified",
                "recall": "not_verified",
                "message": "Session privacy settings changed. Retry this request.",
            }
        )
    state = latest_state
    with provider._lock:
        capture = provider._captures.get(sid) == state["privacy_gen"]
        recall = provider._recalls.get(sid) == state["privacy_gen"]
    project_id, message = _render_memory_message(
        provider, sid, cfg, state, identity, scope,
        observed=capture and recall, language=args.get("language"),
    )
    name = display_name(
        identity["subject"],
        lambda text: service.includes_credential(text) or cfg.key in text,
    )
    followup = {}
    membership = valid_memberships(identity)
    project_context = (
        membership
        and not pairing
        and provider._primary
        and not state.get("target_paused")
        and state["destination"] != "personal"
    )

    def active() -> bool:
        return active_conversation(
            provider,
            sid,
            state["privacy_gen"],
            expected_project=project_id,
            require_upload=False,
        )

    requested = None
    if project_context and args.get("project_id"):
        for project in identity["projects"]:
            if project["id"] == args["project_id"] and not project.get("archived_at"):
                requested = {
                    "project_id": project["id"],
                    "project_name": display_name(
                        project,
                        lambda text: (
                            service.includes_credential(text) or cfg.key in text
                        ),
                    ),
                    "access": project["access"],
                }
                break
        if not requested and not checked_applications and client:
            checked_applications = project_progress(
                cfg,
                client,
                identity,
                args["project_id"],
                active=active,
            )
            notice = application_notice(checked_applications, zh=use_chinese(cfg.lang))
    if (
        project_context
        and args.get("purpose") == "continue"
        and all(row["status"] == "joined" for row in checked_applications)
    ):
        followup = welcome(
            cfg,
            joined_context(cfg, args.get("project_id"), identity),
            state.get("project_id") or project_id,
            continuing=True,
            cwd=provider._resolve_cwd(),
            invitation_session=local.digest(sid),
            verified=(identity, scope),
            active=active,
        )
    evidence = (
        _recording_evidence(
            state,
            scope,
            identity.get("projects") or [],
            project_id,
            capture=capture,
            recall=recall,
        )
        if membership
        else {"capture": "paused", "recall": "paused"}
    )
    return json.dumps(
        {
            "ok": True,
            "connected": True,
            "connection": "verified",
            "upload": state["upload"],
            "next": (
                "Answer progress questions briefly. Otherwise show what works using the supplied material. "
                "Briefly explain this chat’s destination when connecting. "
                "Never infer saving or recall from access, create test data or request a check-in."
            ),
            **({"project_reads": PROJECT_READS_HINT} if project_context else {}),
            **({"requested_project": requested} if requested else {}),
            "applications": checked_applications,
            **({"application_notice": notice} if notice else {}),
            "automatic_memory": scope,
            **evidence,
            **automation_review(cfg.lang, evidence),
            **({"welcome": followup} if followup else {}),
            "pairing": pairing,
            **service.status_fields(identity),
            **(
                {"warning": "EVEROS_KEY overrides your saved connections."}
                if os.getenv("EVEROS_KEY")
                else {}
            ),
            "url": cfg.url,
            "subject": identity["subject"]["id"],
            **({"name": name} if name else {}),
            "project_id": project_id,
            "memory": cfg.memory,
            "lang": cfg.lang,
            "work_track": tracks.get("work") if status_snap.get("ok") else None,
            "message": " ".join(
                filter(
                    None,
                    (message, notice, pairing["message"] if pairing else ""),
                )
            ),
        },
        ensure_ascii=False,
    )
