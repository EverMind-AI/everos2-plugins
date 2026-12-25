"""Hermes' old entry points must keep working after extracting service adapters."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from hermes import (
    client,
    pending_join,
    profile_store,
    profiles,
    service,
)
from hermes.adapters.hosts.hermes.profiles import manage_profiles
from hermes.adapters.hosts.hermes.workflows import redeem_invite
from hermes.adapters.services.identity import credential_status
from hermes.adapters.services.memory import Everos2Client
from hermes.core.connection.identity import valid_subject_id
from hermes.core.onboarding.applications import (
    approved_target,
    may_recheck,
)
from hermes.core.onboarding.invitation import preview_step
from hermes.core.project.access import project_access
from hermes.infra import applications, config
from hermes.infra import profile_store as storage
from hermes.ports.client import ClientConfig


def test_legacy_exports_share_the_real_implementations() -> None:
    # Provider extensions patch the class, so a wrapper or subclass would break them.
    assert client.Everos2Client is Everos2Client
    assert client.ClientConfig is ClientConfig
    assert client.redeem_invite is redeem_invite
    assert client.load_client_config is config.load_client_config
    assert client.credential_status is credential_status
    assert client.store is profile_store
    assert client.store.load is storage.load
    assert client.store.locked is storage.locked
    assert client.applications is pending_join
    assert pending_join.baseline is applications.baseline
    assert service.project_access is project_access
    assert profiles.manage_profiles is manage_profiles


def test_legacy_worker_and_runpy_in_a_standalone_directory(tmp_path: Path) -> None:
    root = shutil.copytree(
        Path(__file__).resolve().parents[1],
        tmp_path / "external-install",
        ignore=shutil.ignore_patterns("tests", "skills", "__pycache__", "*.pyc"),
    )

    def invoke(*args: str, stdin: str = "") -> str:
        result = subprocess.run(
            [sys.executable, "-I", "-B", *args],
            cwd=root,
            env={"HOME": str(tmp_path), "PATH": os.defpath},
            input=stdin,
            text=True,
            capture_output=True,
            timeout=15,
            check=True,
        )
        return result.stdout

    # No repository import path, home configuration, or surrounding package.
    assert "--independent" in invoke("client.py", "--help")
    assert not invoke("client.py", "--resume-pair")
    reply = invoke("join_review.py", stdin='{"choose":true,"baseline":"invalid"}')
    assert json.loads(reply)["ok"] is False
    invoke(
        "-c",
        "import runpy, sys\n"
        "before = sys.path.copy()\n"
        "module = runpy.run_path('client.py')\n"
        "assert not module['load_client_config']().connected\n"
        "assert module['store'].load\n"
        "assert sys.path == before\n",
    )
    assert not (tmp_path / ".config/everos2/client.json").exists()


def test_by_path_loaders_never_mix_installed_copies(tmp_path: Path) -> None:
    for name in ("first", "upgraded"):
        shutil.copytree(
            Path(__file__).resolve().parents[1],
            tmp_path / name,
            ignore=shutil.ignore_patterns("tests", "skills", "__pycache__", "*.pyc"),
        )
    subprocess.run(
        [
            sys.executable,
            "-ISB",
            "-c",
            """
import importlib.util, runpy, sys
from pathlib import Path

before = sys.path.copy()
for directory in ("first", "upgraded"):
    root = Path(directory).resolve()
    main = runpy.run_path(str(root / "client.py"))
    assert Path(main["load_client_config"].__code__.co_filename).is_relative_to(root)
    # Some plugin loaders execute the file without registering their module.
    spec = importlib.util.spec_from_file_location("standalone_service", root / "service.py")
    service = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(service)
    assert service.project_access is main["service"].project_access
    assert Path(service.project_access.__code__.co_filename).is_relative_to(root)
assert sys.path == before
""",
        ],
        cwd=tmp_path,
        env={"HOME": str(tmp_path), "PATH": ""},
        check=True,
        timeout=15,
    )


@pytest.mark.parametrize("subject", (None, 7, True, {}, [], "", " \t\n"))
def test_invalid_subject_never_proves_membership(subject: object) -> None:
    def unexpected_request(*args: object, **kwargs: object):
        pytest.fail("Malformed grants must be rejected before sending credentials")

    assert not valid_subject_id(subject)
    grant = {"subject_id": subject, "project_id": "p"}
    assert not approved_target({"project_id": "p"}, grant, sent_auth=False)
    assert not service.verify_connection(
        unexpected_request,
        "https://example.invalid",
        grant,
        "unused",
        device=False,
        cloud=False,
        timeout=1,
    )


def test_preview_and_pending_status_are_separate_from_membership() -> None:
    options = {
        "has_credential": True,
        "has_project": True,
        "has_role": False,
        "requires_sign_in": False,
        "requires_name": False,
        "valid_name": True,
    }
    assert preview_step("joined", **options) == "deny"
    assert preview_step("pending_approval", **options) == "pending"
    assert not may_recheck("timer", "p")
    assert not may_recheck("project_use", None)
    assert may_recheck("project_use", "p")
    assert may_recheck("status", None)
    options["has_role"] = True
    assert preview_step("joined", **options) == "joined"
    assert preview_step("revoked", **options) == "rejected"
