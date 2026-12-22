"""Build the native plugin's default onboarding dependencies in this installation."""

from __future__ import annotations

from ....assembly import local, service
from ....ports.client import AGENT_NAME
from ....ports.onboarding import HostAdapter, Onboarding
from . import connection_summary as summary
from . import join_prompts as prompts
from . import workers
from .recording_prompt import recording_prompt

native = Onboarding(
    local=local,
    service=service,
    host=HostAdapter(
        name=AGENT_NAME,
        language=summary.use_chinese,
        display_name=summary.display_name,
        connection_summary=summary.connection_summary,
        recording_prompt=recording_prompt,
        notice=prompts.notice,
        onboarding=prompts.onboarding,
        login_prompt=prompts.login_prompt,
        review=workers.review,
        launch=workers.launch_pair,
        identified=lambda sid: bool(
            sid
            and sid not in ("hermes-session", "unknown", "default")
            and len(sid) <= 512
        ),
        resolve_anchors=local.resolve_anchors,
        device_name=local.device_name,
        user_name=local.user_name,
        user_email=local.user_email,
        hints={
            "pending": prompts._PENDING_APPROVAL,
            "choose": prompts._BOOTSTRAP_CHOICE,
            "rejected": prompts._REJECTED_KEY,
            "owner": prompts.OWNER_HINT,
            "add_here": prompts.ADD_HERE,
            "selection": prompts.SELECTION,
            "key_limit": prompts.KEY_LIMIT,
        },
        confirmed_profile=prompts.confirmed_profile,
        other_identity=prompts.other_identity,
    ),
)
