"""Bind native service and storage ports once per independently loaded installation."""

from __future__ import annotations

import os

from .adapters.services import (
    browser,
    endpoints,
    identity,
    invitations,
    mcp,
    memory,
    onboarding,
    privacy,
    protocol,
    recording,
    registry,
    workspace,
)
from .infra import (
    approval_store,
    config,
    consolidation,
    git,
    import_reminders,
    local_links,
    loopback,
    pairing,
    profile_store,
    receipts,
    session_controls,
)
from .ports.onboarding import LocalStore, ServiceAdapter


def bootstrap(target: str, subject: object) -> bool:
    service = registry.service_for(
        target, endpoints.configured_endpoints(os.environ)[0]
    )
    return service.bootstrap(subject)


local = LocalStore(
    profiles=config.ProfileStore(),
    applications=approval_store.ApprovalStore(),
    exclusive=profile_store.exclusive,
    fingerprint=profile_store.fingerprint,
    digest=receipts._hash,
    device_receipt=receipts._device_receipt,
    pinned=config._pinned,
    read_pair=pairing.load_request,
    save_pair=pairing.save_request,
    remove_pair=pairing.remove_pair,
    pair_path=pairing.pair_path,
    worker_alive=pairing.worker_alive,
    import_reminders=import_reminders.import_reminders,
    links=local_links.links,
    folder=local_links.folder,
    discover=local_links.discover,
    project_anchors=git.project_anchors,
    sessions=session_controls.SessionControls,
    resolve_anchors=git.resolve_recording_anchors,
    consolidation=consolidation.FileConsolidationStore,
    serve_review=loopback.serve_review,
    device_name=git.device_name,
    user_name=git.git_user_name,
    user_email=git.git_user_email,
)

service = ServiceAdapter(
    request_endpoints=browser.request_endpoints,
    login_endpoints=browser.login_endpoints,
    review_revision=browser.review_revision,
    configured_endpoints=endpoints.configured_endpoints,
    connection_entry=endpoints.connection_entry,
    connection_input=protocol.connection_input,
    resolve_access=onboarding.resolve_access,
    explicit_sign_in=protocol.is_explicit_sign_in,
    request_context=protocol.request_context,
    membership_only=protocol.is_team_invitation,
    connection_hint=browser.connection_hint,
    target_label=identity.target_label,
    status_fields=identity.status_fields,
    connection_request=protocol.is_connection_request,
    project_invitation=protocol.is_project_invitation,
    invitation_page=endpoints.invitation_page,
    preview=onboarding.preview,
    existing_membership=onboarding.existing_membership,
    credential_status=onboarding.credential_status,
    verify_exchange=onboarding.verify_exchange,
    exchange=onboarding.submit,
    login_service=onboarding.login_service,
    resume_service=onboarding.resume_service,
    check_progress=onboarding.check_progress,
    claim=onboarding.claim,
    accepts_claim=onboarding.accepts_claim,
    verify_grant=onboarding.verify_grant,
    public=privacy.public,
    includes_credential=privacy.includes_credential,
    safe_label=privacy._safe_label,
    client=memory.MemoryOperations,
    read_scope=recording.read_scope,
    change_scope=recording.change_scope,
    bootstrap=bootstrap,
    classify_failure=identity.classify_failure,
    workspace_failure=identity.workspace_failure,
    missing_session=mcp.is_missing_calling_session,
    workspace=workspace.ProjectOperations,
    login_help=protocol.SIGN_IN_HELP,
    invite_example=protocol.INVITE_EXAMPLE,
    review_invitation=onboarding.review_invitation,
    review_link=browser.review_link,
    review_problem=invitations.review_problem,
    supports_remote_review=invitations.supports_remote_review,
    includes_invitation=privacy.includes_invitation,
    redact=privacy.redact_credentials,
    key_pattern=privacy._API_KEY_RE,
    invitation_pattern=privacy._INVITE_CODE_RE,
    query_text=privacy._query_text,
    agent_query=privacy.build_agent_query,
)
