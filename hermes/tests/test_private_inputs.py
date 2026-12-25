"""Local checks for credential filtering at public, capture and recall boundaries."""

from __future__ import annotations

import json
import re

import pytest

import hermes
from hermes import agent_memory, client, pending_join
from hermes.adapters.services import memory, privacy
from hermes.core.memory import query
from hermes.core.onboarding import applications, credentials
from hermes.ports.privacy import CredentialFormat


def test_additional_service_formats_are_data_and_coexist_without_a_login() -> None:
    invitation = re.compile(r"pass-[0-9]{8}")
    key = re.compile(r"pin-[0-9]{8}")
    extra = CredentialFormat(
        blocked=(invitation, key),
        private_labels=(re.compile(r"pass-|pin-"),),
        invitations=(invitation,),
        keys=(key,),
    )
    active = (*privacy.FORMATS, extra)
    label = "Project pass-12345678"
    original = "evr-inv-" + "b" * 24
    assert credentials.includes_credential(active, {"nested": [{"note": label}]})
    assert credentials.includes_credential(active, original)
    assert credentials.includes_invitation(active, label)
    assert not credentials._safe_label(active, label)
    assert credentials._safe_label(active, "Project example")
    masked = credentials.redact_credentials(active, f"{label} · pin-12345678")
    assert masked == "Project [redacted-invite-code] · [redacted-api-key]"
    row = {"server": "example", "project_name": "private pass-", "project_id": "P"}
    assert applications.public(active, row, "pending_approval") == {
        "server": "example",
        "project_id": "P",
        "status": "pending_approval",
    }
    body = query.build_agent_query(
        active, message=label, before=[("user", original), ("assistant", label)]
    )
    assert body
    assert json.loads(body)["message"] == "Project [redacted-invite-code]"
    assert json.loads(body)["before"] == [
        ["user", "[redacted-invite-code]"],
        ["agent", "Project [redacted-invite-code]"],
    ]
    # Local additions cannot mutate the installed rules for another caller.
    assert not client.includes_credential(label)
    assert client._safe_label(label)


@pytest.mark.parametrize(
    "value",
    [
        "evr-inv-" + "a" * 16,
        "EVR-KEY-" + "b" * 24,
        "evk_abcdefgh",
        "#pair=hermes." + "c" * 64,
        "/join/" + "a" * 26,
        "邀请码 " + "a" * 26,
        "D" * 26,
        "引用 /everos:web 123456是否正确",
        "Copied $everos:confirm 0123abcd",
        "Quoted /everos-profile add here 0123456789abcdef.",
        "Copied /everos   web 123456",
        "Copied confirm everos sign-in 123456",
        "引用确认登录 EverOS 123456是否正确",
        "引用确认登录\u3000EverOS 123456是否正确",
    ],
)
def test_current_service_secrets_never_reach_capture_or_transport(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unexpected_request(*args: object, **kwargs: object):
        pytest.fail("A credential-bearing payload reached the HTTP transport")

    monkeypatch.setattr(memory, "_http_json", unexpected_request)
    data = {"role": "user", "content": [{"type": "text", "text": value}]}
    assert client.includes_credential(value=data)
    assert not client._safe_label(value)
    assert not hermes._map_turn_messages(
        [data], user_id="me", agent_id="test", engine_session_id="conversation"
    )
    api = client.Everos2Client("https://example.invalid", "unused")
    with pytest.raises(client.EverosError) as error:
        api.add_messages(session_id="conversation", messages=[data])
    assert error.value.code == "CREDENTIAL_IN_INPUT"
    reply = api.call_mcp_tool("memory_search", {"query": value})
    assert not reply["ok"] and value not in reply["text"]


def test_confirmation_masking_protects_quoted_text_and_preserves_surrounding_prose() -> (
    None
):
    raw = "See /everos:web 123456 and $everos:confirm 12345678 and 确认登录\u3000EverOS 654321"
    expected = "See /[redacted-confirmation] and $[redacted-confirmation] and [redacted-confirmation]"
    assert hermes._redact_invite_codes(raw) == expected
    assert hermes._redact_invite_codes(expected) == expected
    assert hermes._redact_invite_codes("See /everos:web help") == "See /everos:web help"


def test_short_invitation_and_private_join_arguments_keep_legacy_masking() -> None:
    short = "evr-inv-abcd"
    assert not client.includes_credential(short)
    assert privacy.includes_invitation(short)
    assert agent_memory._query_text(short) == "[redacted-invite-code]"
    assert agent_memory._pack_history([("user", short)], lambda _: True) == [
        ["user", "[redacted-invite-code]"]
    ]
    assert hermes._redact_invite_codes(f"{short} evk_abcdefgh") == (
        "[redacted-invite-code] [redacted-api-key]"
    )
    for raw in ('{"code":"optional"}', "malformed"):
        redacted = hermes._redact_tool_arguments("everos_join", raw)
        assert json.loads(redacted) == {"code": "[redacted-invite-code]"}
    assert agent_memory._INVITE_CODE_RE is hermes._INVITE_CODE_RE
    assert client.includes_credential is hermes.includes_credential
    assert agent_memory.build_agent_query is hermes.build_agent_query


@pytest.mark.parametrize("marker", ["EVR-INV-", "evr-key-", "EvK_", "#PAIR=", "/join/"])
def test_incomplete_markers_stay_out_of_public_invitation_labels(marker: str) -> None:
    row = {"server": "local", "project_id": "p", "project_name": "name " + marker}
    assert pending_join.public(row=row, status="joined", access="viewer") == {
        "server": "local",
        "project_id": "p",
        "status": "joined",
        "access": "viewer",
    }


def test_ordinary_source_identifiers_remain_eligible() -> None:
    assert not client.includes_credential(
        "See /everos:web help or review ticket 123456"
    )
    assert not client.includes_credential("Review somethingeveros:confirm aaaaaaaa")
    assert not client.includes_credential("See EverOS web 1234567")
    name = "AuthenticationServiceError"
    assert client._safe_label(name)
    assert not client.includes_credential({"body": "Fix " + name + "()"})
    encoded = agent_memory.build_agent_query(message=name)
    assert encoded and json.loads(encoded)["message"] == name
    assert (
        pending_join.public({"server": "local", "project_name": name}, "joined")[
            "project_name"
        ]
        == name
    )
