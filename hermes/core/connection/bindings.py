"""Choose how an authorized credential affects existing bindings. No I/O."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal

from ...ports.client import ClientConfig
from ...ports.profiles import ProfileDecision


def profile_choice(
    command: str,
    name: str,
    *,
    host: str,
    default: str | None,
    bindings: Mapping[str, str],
    legacy: bool,
    verified: bool = False,
) -> ProfileDecision:
    """Plan the local effects of a literal command or a trusted user selection."""
    bound = bindings.get(host)
    if command == "cancel":
        return ProfileDecision("REUSE", "cancel", name, "assistant", bound, default)
    if command in ("here", "default") and verified is not True:
        scope = "assistant" if command == "here" else "default"
        return ProfileDecision("BLOCK", "unverified", name, scope, bound, default)
    if command == "here":
        return ProfileDecision("COMMIT", "here", name, "assistant", name, default)
    if command == "default":
        # The legacy command switches this assistant AND updates the default.
        # An older per-assistant file must not take precedence on the next load.
        return ProfileDecision(
            "COMMIT", "default", name, "default", name if legacy else None, name
        )
    if command == "remove":
        return ProfileDecision(
            "ASK_USER", "confirm_removal", name, "local", bound, default
        )
    if command == "forget":
        if any(h != host and value == name for h, value in bindings.items()):
            return ProfileDecision("BLOCK", "in_use", name, "local", bound, default)
        if bound == name and legacy:
            return ProfileDecision("BLOCK", "legacy", name, "local", bound, default)
        return ProfileDecision(
            "COMMIT",
            "forget",
            name,
            "local",
            None if bound == name else bound,
            None if default == name else default,
        )
    return ProfileDecision("BLOCK", "invalid_choice", name, "local", bound, default)


def binding_action(
    previous: dict[str, Any] | None,
    *,
    previous_url: str | None,
    url: str,
    key: str,
    subject: str | None,
    space_id: str | None,
    independent: bool,
    legacy: bool,
    recover: bool,
    authorized: bool,
    default: str | None,
    pinned: bool,
) -> Literal["rotate", "save_separately", "pin", "default", "update"]:
    """Rotation must match both the service and the original identity."""
    if recover and previous:
        if (
            not independent
            and not legacy
            and subject
            and previous_url == url
            and previous.get("subject") == subject
            and previous.get("space_id") == space_id
        ):
            return "rotate"
        return "save_separately"
    if (
        legacy
        or independent
        or (
            authorized
            and previous
            and (
                previous["key"] != key
                or previous["url"] != url
                or (
                    previous.get("subject")
                    and subject
                    and subject != previous["subject"]
                )
                or (
                    previous.get("space_id")
                    and space_id
                    and space_id != previous["space_id"]
                )
            )
        )
    ):
        return "pin"
    if (not previous and not default) or not (authorized or pinned):
        return "default"
    return "update"


def same_snapshot(current: ClientConfig, expected: ClientConfig) -> bool:
    """Check the fields read under the join lock before any one-shot action."""
    return (
        current.client_config == expected.client_config
        and current.profile_snapshot == expected.profile_snapshot
        and current.key == expected.key
        and current.url == expected.url
        and current.profile == expected.profile
        and current.global_file == expected.global_file
        and current.independent == expected.independent
        and current.subject == expected.subject
        and current.space_id == expected.space_id
        and current.needs_approval == expected.needs_approval
        and current.profile_error == expected.profile_error
    )


def can_refresh_receipt(
    cfg: ClientConfig,
    *,
    reused: bool,
    saved_device: bool,
    overridden: bool,
    saved_profile: dict[str, Any],
    target: str,
    grant: dict[str, Any],
) -> bool:
    return bool(
        reused
        and saved_device
        and cfg.client_config == cfg.global_file
        and not overridden
        and saved_profile.get("url") == target
        and saved_profile.get("subject") in (None, grant.get("subject_id"))
        and saved_profile.get("space_id") in (None, grant.get("space_id"))
    )
