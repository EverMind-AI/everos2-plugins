"""Bind local filters to every supported service before any service is selected."""

from __future__ import annotations

import re
from functools import partial

from ...core.memory import query
from ...core.onboarding import applications, credentials
from ...ports.privacy import CredentialFormat, CredentialFormats

_LINK = r"/connect#v1\.[\w.-]+|connection_request_id=[a-f0-9]{32}"
_CREDENTIAL = re.compile(
    _LINK + "|"
    r"(?:/join/|(?:\binvite\b|\u9080\u8bf7\u7801)[\"'\s:=]*)[a-z2-7]{26}(?![a-z0-9])"
    r"|\b(?:join|code)\b[\"'\s:=]*(?-i:[a-z2-7]{26})(?![a-z0-9_])"
    r"|#pair=[a-z0-9-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}",
    re.I,
)
_BARE_TEAM_CODE = re.compile(
    r"(?:^|[^A-Za-z0-9_])(?:[A-Z2-7]{26}|(?=[a-z2-7]*[2-7])[a-z2-7]{26})(?![A-Za-z0-9_])"
)
# Quoted controls are ordinary prose to the command parser but still carry
# private proofs. Match the JS word boundary even next to Chinese text.
_PRIVATE_CONTROL = re.compile(
    r"(?:\beveros(?:[:-]| +)(?:web +[0-9]{6}|confirm +[a-f0-9]{8}|profile +add +here +[a-f0-9]{16,128})"
    r"|(?:\bconfirm everos sign-in|\u786e\u8ba4\u767b\u5f55(?u:\s*)EverOS) +[0-9]{6})\b",
    re.I | re.ASCII,
)
_INVITE_CODE_RE = re.compile(_LINK + r"|evr-inv-[a-z2-7]+", re.I)
_API_KEY_RE = re.compile(r"evk_[A-Za-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}", re.I)

_EVEROS = CredentialFormat(
    blocked=(_CREDENTIAL, _BARE_TEAM_CODE, _PRIVATE_CONTROL),
    private_labels=(
        re.compile(_LINK, re.I),
        re.compile(r"evr-(inv|key)-|evk_|#pair=|/join/", re.I),
        _PRIVATE_CONTROL,
    ),
    invitations=(_INVITE_CODE_RE,),
    keys=(_API_KEY_RE,),
    confirmations=(_PRIVATE_CONTROL,),
)

# A message for another installation can arrive while the current one is active.
# Register additional services here, so protection does not depend on a login.
FORMATS: CredentialFormats = (_EVEROS,)

includes_credential = partial(credentials.includes_credential, FORMATS)
includes_invitation = partial(credentials.includes_invitation, FORMATS)
redact_credentials = partial(credentials.redact_credentials, FORMATS)
_safe_label = partial(credentials._safe_label, FORMATS)
public = partial(applications.public, FORMATS)
_query_text = partial(query._query_text, FORMATS)
_pack_history = partial(query._pack_history, FORMATS)
build_agent_query = partial(query.build_agent_query, FORMATS)
