"""Bind the standalone host once. The application itself takes explicit ports."""

from __future__ import annotations

from functools import partial
from typing import Any

from ....application import (
    approvals,
    assignment,
    delivery,
    interaction,
    introduction,
    join,
    pairing,
    preview,
    profiles,
    recording,
    redemption,
    rejection,
    verification,
    workspace,
)
from ....ports.onboarding import Onboarding
from .assembly import native

_claim_application = partial(approvals.run_claim_application, native)
_check_application = partial(approvals.run_check_application, native)
resume_applications = partial(approvals.run_resume_applications, native)
project_progress = partial(approvals.run_project_progress, native)
assign_project = partial(assignment.run_assign_project, native)
deliver_credential = partial(delivery.run_deliver_credential, native)
_offer_switch = partial(interaction.run_offer_switch, native)
_request_review = partial(interaction.run_request_review, native)
welcome = partial(introduction.run_welcome, native)
redeem_invite = partial(join.run_redeem_invite, native)
pairing_status = partial(pairing.run_pairing_status, native)
_pair_modes = partial(pairing.run_pair_modes, native)
cancel_pairing = partial(pairing.run_cancel_pairing, native)
_pair_state = partial(pairing.run_pair_state, native)
resume_pairing = partial(pairing.run_resume_pairing, native)
_begin_pair = partial(pairing.run_begin_pair, native)
begin_login = partial(pairing.run_begin_login, native)
_watch_pair = partial(pairing.run_watch_pair, native)
_poll_pair = partial(pairing.run_poll_pair, native)
_pair_path = native.local.pair_path
_launch_pair = native.host.launch
_worker_alive = native.local.worker_alive
_preview_application = partial(preview.run_preview_application, native)
verify_default = partial(profiles._verify_default, native)
choose_recording = partial(recording.run_choose_recording, native)
_redeem_code = partial(redemption.run_redeem_code, native)
rejected_invitation = partial(rejection.run_rejected_invitation, native)
confirm_shared = partial(verification.run_confirm_shared, native)
connection_details = partial(verification.run_connection_details, native)
_after_join = partial(verification.run_after_join, native)
_check_saved_identity = partial(verification.run_check_saved_identity, native)


class Workspace(workspace.Workspace):
    """Preserve the standalone constructor while supplying the chosen adapter."""

    def __init__(
        self,
        client: Any,
        identity: dict[str, Any],
        pinned: str | None,
        *,
        ports: Onboarding = native,
    ) -> None:
        super().__init__(client, identity, pinned, ports=ports)
