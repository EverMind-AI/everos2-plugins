"""Deployment policies belong to services even when the public API is re-exported."""

from __future__ import annotations

import ast
import json
import re
from dataclasses import fields
from pathlib import Path

import pytest

from hermes import client
from hermes.adapters.services import endpoints
from hermes.assembly import local, service
from hermes.infra import pairing
from hermes.ports.client import ClientConfig
from hermes.ports.onboarding import ServiceAdapter

ROOT = Path(__file__).resolve().parents[1]
DEPLOYMENT = re.compile(
    r"(?i:cloud|(?<![a-z])oss(?![a-z])|self[-_ ]?hosted|gateway|team_invitation|"
    r"everos\.desktop\.key|evk_|evr-)|(?<![A-Z])OSS(?![a-z])|(?<![a-z])oss[A-Z]"
)


def _names_and_literals(tree: ast.Module):
    """Include aliases, annotations, getattr and dictionary lookups. Ignore prose."""
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(
            node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        ) and ast.get_docstring(node):
            docstrings.add(node.body[0].value)
        if node in docstrings:
            continue
        # Hermes' own session_context module is unrelated to a service address.
        if (
            isinstance(node, ast.ImportFrom)
            and node.module == "gateway.session_context"
        ):
            continue
        for attr in ("id", "attr", "arg", "name", "asname", "module", "value"):
            value = getattr(node, attr, None)
            if isinstance(value, str):
                yield node.lineno, value


def test_provider_contract_and_native_interaction_are_deployment_neutral() -> None:
    failures = []
    for sample in (
        "cloudInvite",
        "OSSClient",
        "useOSS",
        "_cloud_settings",
        "self_hosted",
    ):
        assert DEPLOYMENT.search(sample)
    for folder in ("ports", "core", "application", "adapters/hosts"):
        for file in (ROOT / folder).rglob("*.py"):
            for line, value in _names_and_literals(ast.parse(file.read_text())):
                if DEPLOYMENT.search(value) or (
                    folder == "adapters/hosts"
                    and value in {"space_id", "space_name", "login_endpoints"}
                ):
                    failures.append((file.relative_to(ROOT), line, value[:72]))
    assert not failures, failures
    assert not [
        field.name for field in fields(ServiceAdapter) if DEPLOYMENT.search(field.name)
    ]


def test_public_actions_with_the_legacy_login_and_binding() -> None:
    api = "https://api.example.test"
    env = {
        "EVEROS_CLOUD_URL": api,
        "EVEROS_CLOUD_WEB_URL": "https://web.example.test/everos2",
    }
    assert client._cloud_invite is endpoints._cloud_invite
    assert client._cloud_settings is endpoints._cloud_settings
    assert "cloud" not in service.login_help.lower()
    selected = "https://other.example.test"
    assert service.explicit_sign_in("sign-in") and service.explicit_sign_in("cloud")
    for code in ("sign-in", "cloud"):
        assert service.request_endpoints(env, code, selected, None)[0] == api
        assert service.request_endpoints(env, code, selected, selected)[0] == selected
        target = service.resolve_access(
            code,
            (api, "https://web.example.test"),
            current=selected,
            explicit=None,
            pinned=None,
            normalize_url=lambda value: value,
        )
        assert target.code == "sign-in"
        assert service.request_context(target.code) == local.digest("cloud")
    assert service.request_endpoints(env, "connect", selected, None)[0] == selected


def test_old_receipt_round_trip_and_target_change(tmp_path: Path) -> None:
    path = tmp_path / "private.pair"
    saved = {
        "gateway": "https://api.example.test",
        "web": "https://web.example.test",
        "verifier": "test",
        "context": "example",
    }
    path.write_text(json.dumps(saved))
    path.chmod(0o600)
    active = local.read_pair(path)
    assert active["server"] == saved["gateway"]
    assert "gateway" not in active
    local.save_pair(path, active)
    assert pairing.read_pair(path) == saved
    with pytest.raises(ValueError):
        local.save_pair(path, {**active, "gateway": "https://other.example.test"})
    assert pairing.read_pair(path) == saved
    cfg = ClientConfig(saved["gateway"], "k", "s", "first", path, space_id="one")
    assert (
        cfg.binding
        != ClientConfig(
            saved["gateway"], "k", "s", "first", path, space_id="two"
        ).binding
    )
