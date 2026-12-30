"""Exercise the web link through the assistant, without a user profile or network."""

import base64
import hashlib
import os
from dataclasses import replace
from urllib.parse import parse_qs, urlsplit

import pytest

from hermes.adapters.hosts.hermes.assembly import native
from hermes.adapters.services import browser, privacy, endpoints, protocol, registry
from hermes.application.join import run_redeem_invite

BASE = "https://everos.evermind.ai/connect#v1."
REQUEST = "ab" * 16


@pytest.mark.parametrize("stage", ["prod", "dev", "test"])
@pytest.mark.parametrize("code", [REQUEST, "A" * 26, "evr-inv-" + "b" * 26])
def test_link_follows_web_target_and_rechecks_receipt(
    monkeypatch, tmp_path, stage, code
):
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in tuple(os.environ):
        if name.startswith("EVEROS_"):
            monkeypatch.delenv(name)
    server, web = endpoints.configured_endpoints({})
    prefix = stage
    if stage != "prod":
        server = f"https://{stage}.example.invalid"
        web = f"https://{stage}-web.example.invalid/everos2"
        pair = (server + "\n" + web).encode()
        monkeypatch.setitem(endpoints.PINS, stage, hashlib.sha256(pair).hexdigest())
        prefix += "." + base64.urlsafe_b64encode(pair).decode().rstrip("=")
    link = BASE + prefix + (".connect." if code == REQUEST else ".invite.") + code
    started = []
    host = replace(
        native.host,
        launch=lambda _file, state, _independent, _env: started.append(state),
        login_prompt=lambda url, _: url,
    )
    ports = replace(native, host=host)
    result = run_redeem_invite(ports, raw_code=link)
    assert result["ok"] and result["pending"]
    dest = urlsplit(result["message"])
    assert dest.netloc == urlsplit(web).netloc
    assert dest.path == "/join/" + ("assistant" if code == REQUEST else code)
    assert not dest.query and browser.review_link(result["message"], host.name)
    assert started[0]["context"] == protocol.request_context(code)
    assert privacy.includes_credential(link)
    assert code not in privacy.redact_credentials(link)
    if code == REQUEST:
        assert parse_qs(dest.fragment)["connection_request_id"] == [code]
    if stage != "prod":
        registry.validated.clear()
        assert browser.login_service(server, "https://fake.invalid", {}) is None
        assert browser.login_service(server, web, {}).browser_login


@pytest.mark.parametrize(
    "suffix",
    [
        "dev.connect." + REQUEST,
        "test.a.invite." + "A" * 26,
        "prod.evil.connect." + REQUEST,
        "prod.invite." + REQUEST,
        "prod.connect." + REQUEST + "?a",
    ],
)
def test_unknown_link_cannot_fall_back_to_bare_code(suffix):
    with pytest.raises(ValueError):
        browser.request_endpoints({}, BASE + suffix, None)


def test_connection_grant_requires_the_same_request_for_project_and_personal():
    state = {"connection_request": True, "context": protocol.request_context(REQUEST)}
    grant = {
        "status": "joined",
        "kind": "device",
        "subject_id": "member",
        "space_id": "space",
        "key_reused": True,
    }

    def accepts():
        return browser.accepts_claim(
            registry.GATEWAY, state, grant, existing_key=True, pinned=False
        )

    assert not accepts()
    grant["connection_request_id"] = "cd" * 16
    assert not accepts()
    grant["connection_request_id"] = REQUEST
    assert accepts()
    grant["project_id"] = "team"
    assert accepts()


def test_expired_console_proof_is_not_a_failed_membership(monkeypatch):
    monkeypatch.setattr(
        browser, "_pair_post",
        lambda *args, **kwargs: (409, {"error": {"code": "authorization_expired"}}),
    )
    row = {"context": "test", "verifier": "test", "connection_request": True}
    result = browser.claim("https://example.invalid", row, None, "test")
    assert result.status == "confirmation_expired"
    row["request_id"] = "submitted"
    assert browser.claim("https://example.invalid", row, None, "test").status == "needs_confirmation"
