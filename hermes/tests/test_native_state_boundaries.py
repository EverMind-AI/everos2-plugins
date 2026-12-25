"""Pin local configuration, receipts and native session boundaries on real files."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from hermes import client
from hermes.adapters.hosts.hermes.profiles import manage_profiles
from hermes.infra import applications, config
from hermes.infra import profile_store as store
from hermes.infra.session_controls import SessionControls
from hermes.ports.memory import ControlBlockedError

FIRST = {"url": "https://first.invalid", "key": "original", "subject": "owner"}
SECOND = {"url": "https://second.invalid", "key": "other", "subject": "other"}


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in (
        "EVEROS_KEY",
        "EVEROS_URL",
        "EVEROS_PROFILE",
        "EVEROS_AUTH__CLIENT_CONFIG",
    ):
        monkeypatch.delenv(name, raising=False)
    path = tmp_path / ".config" / "everos2" / "client.json"
    path.parent.mkdir(parents=True)
    return path


def saved(path: Path) -> dict[Path, bytes]:
    return {p: p.read_bytes() for p in path.parent.rglob("*") if p.is_file()}


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("command", ["list", "cancel", "inspect"])
def test_read_and_cancel_never_adopt_an_existing_target(
    home: Path, legacy: bool, command: str
) -> None:
    home.write_text(json.dumps(FIRST))
    if legacy:
        old = store.legacy(home, "hermes")
        old.parent.mkdir(parents=True)
        old.write_text(json.dumps(SECOND))
    original = saved(home)
    if command == "inspect":
        answer = client.redeem_invite(action="inspect", raw_code="", review=True)
        assert not answer["ok"]
    else:
        assert manage_profiles(command)
    assert saved(home) == original
    inspected = config.inspect_client_config()
    assert inspected.key == (SECOND if legacy else FIRST)["key"]
    assert saved(home) == original
    # Starting the client is still allowed to adopt its existing installation.
    current = config.load_client_config()
    assert current.connected and current.key == inspected.key
    assert store.has_receipt(home, "hermes")
    if legacy:
        assert store.load(home)["assistants"]["hermes"] == current.profile
        assert old.read_text() == json.dumps(SECOND)


@pytest.mark.parametrize("url", ["https://other.invalid", "ftp://bad.invalid"])
def test_rejected_override_does_not_commit_a_migration(
    home: Path, url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    old = store.legacy(home, "hermes")
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps(FIRST))
    original = saved(home)
    monkeypatch.setenv("EVEROS_URL", url)
    cfg = config.load_client_config()
    assert cfg.profile_error and not cfg.connected
    assert saved(home) == original


def test_cancel_keeps_other_applications_and_welcome_receipts(home: Path) -> None:
    cfg = config.load_client_config()
    event = {"server": FIRST["url"], "subject_id": "owner", "project_id": "a"}
    applications.keep(cfg, {**event, "context": "0" * 64}, remove=True, completed=event)
    row = {**event, "context": "1" * 64, "project_id": "b", "proof": "saved-proof"}
    applications.keep(cfg, row)
    assert len(applications.read(cfg)) == 1
    original = saved(home)
    assert manage_profiles("cancel")
    assert saved(home) == original
    assert applications.awaiting_introduction(cfg, event)


@pytest.mark.parametrize("change", ["selected", "receipt", "binding"])
def test_approval_rechecks_target_and_previous_choice(home: Path, change: str) -> None:
    home.write_text(json.dumps(FIRST))
    config.load_client_config()
    home.write_text(json.dumps(SECOND))
    pending = config.load_client_config()
    assert not pending.key and pending.needs_approval
    if change == "selected":
        home.write_text(json.dumps({**SECOND, "key": "renewed"}))
    elif change == "receipt":
        store.approve(home, "hermes", "0" * 64)
    else:
        store.use(home, "default", assistant="hermes")
    original = saved(home)
    with pytest.raises(ValueError, match="changed"):
        config.approve_shared(pending, pending.needs_approval)
    assert saved(home) == original


def test_explicit_confirmation_selects_only_this_assistant(home: Path) -> None:
    home.write_text(json.dumps(FIRST))
    config.load_client_config()
    store.approve(home, "codex", store.fingerprint("default", FIRST))
    home.write_text(json.dumps(SECOND))
    pending = config.load_client_config()
    assert pending.needs_approval
    config.approve_shared(pending, pending.needs_approval)
    assert config.load_client_config().key == SECOND["key"]
    assert not store.read(home, assistant="codex")
    assert json.loads(home.read_text()) == SECOND


def test_unrelated_default_change_preserves_pinned_progress(home: Path) -> None:
    pool = {
        "current": "a",
        "profiles": {"a": FIRST, "b": SECOND},
        "assistants": {"hermes": "b"},
    }
    home.write_text(json.dumps(pool))
    cfg = config.load_client_config()
    row = {"server": SECOND["url"], "context": "a" * 64, "request_id": "original"}
    applications.keep(cfg, row)
    assert store.use(home, "b")
    current = config.load_client_config()
    assert cfg.profile_snapshot == current.profile_snapshot
    assert applications.find(current, row["server"], row["context"])
    assert store.use(home, "a", assistant="hermes")
    assert not applications.find(
        config.load_client_config(), row["server"], row["context"]
    )


@pytest.mark.parametrize(
    "engine",
    ["other", "other-r2", "host-r0", "host-r1", "host-r02", "host-r" + "1" * 10000],
)
def test_stored_engine_id_cannot_reassign_a_session(home: Path, engine: str) -> None:
    controls = SessionControls(config.load_client_config(), "host")
    with controls.locked() as state:
        state["engine_id"] = engine
        controls.save(state)
    with pytest.raises(ControlBlockedError):
        controls.read()


@pytest.mark.parametrize("host", ["host", "host-r3", "a" * 64, "foo:bar"])
def test_legacy_engine_ids_and_retries_remain_valid(home: Path, host: str) -> None:
    controls = SessionControls(config.load_client_config(), host)
    first = controls.read()["engine_id"]
    with controls.locked() as state:
        state["engine_id"] = client.next_engine_session_id(first, 12)
        controls.save(state)
    assert controls.read()["engine_id"] == state["engine_id"]


def test_session_state_remains_scoped_when_an_old_directory_exists(home: Path) -> None:
    cfg = config.load_client_config()
    controls = SessionControls(cfg, "paused")
    with controls.locked() as state:
        state["upload"] = False
        controls.save(state)
    legacy = home.parent / "assistants" / "hermes" / "hermes-session-state"
    legacy.mkdir(parents=True)
    restarted = SessionControls(cfg, "paused")
    assert not restarted.permits()
    assert restarted.path == controls.path


def test_loss_of_saved_identity_does_not_resume_a_bound_conversation(
    home: Path,
) -> None:
    home.write_text(json.dumps(FIRST))
    cfg = config.load_client_config()
    controls = SessionControls(cfg, "host")
    with controls.locked() as state:
        state["initial_project"] = "original"
        controls.save(state)
    unknown = SessionControls(replace(cfg, subject=None), "host")
    assert not unknown.permits()
    assert unknown.read()["target_paused"]


def test_old_approval_and_browser_receipts_require_exact_original_binding(
    home: Path,
) -> None:
    # The previous release serialized the default name even on a pinned host.
    import hashlib

    pool = {
        "current": "a",
        "profiles": {"a": FIRST, "b": SECOND},
        "assistants": {"hermes": "b"},
    }
    home.write_text(json.dumps(pool))
    cfg = config.load_client_config()
    old = hashlib.sha256(
        json.dumps(["a", "b", SECOND, SECOND], sort_keys=True).encode()
    ).hexdigest()
    legacy = replace(cfg, profile_snapshot=old)
    row = {"server": SECOND["url"], "context": "a" * 64, "request_id": "original"}
    applications.keep(legacy, row)
    assert store.use(home, "b")
    actual = config.inspect_client_config()
    assert applications.matches_baseline(actual, applications.baseline(legacy))
    assert applications.find(actual, row["server"], row["context"])
    home.write_text(
        json.dumps(
            {**pool, "profiles": {"a": FIRST, "b": {**SECOND, "subject": "new"}}}
        )
    )
    changed = config.inspect_client_config()
    assert not applications.matches_baseline(changed, applications.baseline(legacy))
    assert not applications.find(changed, row["server"], row["context"])


def test_explicit_profile_preview_is_one_use_and_bound_to_its_original_target(
    home: Path,
) -> None:
    from hermes.adapters.hosts.hermes.profile_review import (
        ProfileReview,
    )

    home.write_text(json.dumps(FIRST))
    review = ProfileReview(applications.baseline(config.inspect_client_config()))
    initial = saved(home)
    with pytest.raises(ValueError):
        review.choose({"challenge": "different", "accept": False})
    cancel = {"challenge": review.challenge, "accept": False}
    assert review.choose(cancel) == {"status": "cancelled"}
    with pytest.raises(ValueError):
        review.choose(cancel)
    assert saved(home) == initial


def test_profile_and_identity_labels_never_repeat_a_saved_credential(
    home: Path,
) -> None:
    key = "opaque-legacy-value"
    hidden = {"url": FIRST["url"], "key": key, "subject": f"user-{key}"}
    home.write_text(
        json.dumps({"profiles": {key: hidden, "first": hidden}, "current": "first"})
    )
    listing = manage_profiles("list")
    assert "first" in listing and key not in listing


@pytest.mark.parametrize("changed", ["host", "revoked", "deadline"])
def test_review_change_before_commit_rejects_only_the_stale_action(
    home: Path, changed: str
) -> None:
    from hermes.core.connection.bindings import profile_choice

    pool = {
        "current": "a",
        "profiles": {"a": FIRST, "b": SECOND},
        "assistants": {"codex": "a"},
    }
    home.write_text(json.dumps(pool))
    cfg = config.inspect_client_config()
    planned = config.profile_pool(home)
    action = profile_choice(
        "here",
        "b",
        host="hermes",
        bindings=planned["assistants"],
        default="a",
        legacy=False,
        verified=True,
    )
    assert action.action == "COMMIT"
    if changed == "host":
        assert store.use(home, "b", assistant="hermes")
    elif changed == "revoked":
        store.approve(home, "hermes", "0" * 64)
    current = saved(home)
    assert not config.commit_profile_choice(
        cfg, planned, action, active=lambda: changed != "deadline"
    )
    assert saved(home) == current


@pytest.mark.parametrize(
    ("command", "verified", "decision"),
    [
        ("cancel", False, "REUSE"),
        ("remove", False, "ASK_USER"),
        ("here", False, "BLOCK"),
        ("default", False, "BLOCK"),
        ("here", True, "COMMIT"),
        ("default", True, "COMMIT"),
        ("forget", True, "BLOCK"),
    ],
)
def test_profile_decisions_are_pure_and_host_independent(
    command: str, verified: bool, decision: str
) -> None:
    from hermes.core.connection.bindings import profile_choice

    for host in ("hermes", "extra-host"):
        bindings = {host: "first", "peer": "other"}
        planned = profile_choice(
            command,
            "other",
            host=host,
            bindings=bindings,
            default="first",
            legacy=False,
            verified=verified,
        )
        assert planned.action == decision
        assert planned.target == "other"
        assert bindings == {host: "first", "peer": "other"}


def test_remove_last_default_does_not_confirm_the_next_one(home: Path) -> None:
    home.write_text(json.dumps(FIRST))
    assert "Removed locally" in manage_profiles("forget default confirm")
    assert not config.inspect_client_config().connected
    store.write(home, **SECOND)
    cfg = config.load_client_config()
    assert cfg.needs_approval and not cfg.connected


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("context", "invalid"),
        ("server", "javascript://invalid"),
        ("revision", ""),
        ("baseline", {}),
        ("independent", "false"),
        ("project", "false"),
        ("rejected", 1),
        ("paired", {}),
        ("received", []),
        ("received", {}),
        ("last_status", 5),
        ("web", None),
        ("web", ""),
        ("web", 7),
        ("web", "https://bad host.invalid"),
        ("web", "ftp://bad.invalid"),
        ("web", "https://visitor@bad.invalid"),
    ],
)
def test_invalid_receipts_are_rejected_before_being_used_or_replaced(
    home: Path, field: str, value: object
) -> None:
    cfg = config.inspect_client_config()
    row = {"server": FIRST["url"], "context": "0" * 64, "proof": "original"}
    applications.keep(cfg, row)
    file = applications.file_for(cfg)
    [held] = applications.read(cfg)
    applications.save(file, [{**held, field: value}])
    corrupt = file.read_bytes()
    with pytest.raises(ValueError):
        applications.read(cfg)
    with pytest.raises(ValueError):
        applications.keep(cfg, row)
    assert file.read_bytes() == corrupt


def test_a_stale_approval_update_cannot_overwrite_newer_progress(home: Path) -> None:
    cfg = config.inspect_client_config()
    row = {"server": FIRST["url"], "context": "0" * 64, "request_id": "original"}
    applications.keep(cfg, row)
    [prior] = applications.read(cfg)
    applications.keep(cfg, {**prior, "last_status": "unverified"})
    [updated] = applications.read(cfg)
    assert updated["revision"] != prior["revision"]
    applications.keep(cfg, prior, remove=True)
    assert applications.read(cfg) == [updated]


def test_parallel_application_updates_preserve_the_other_request(home: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    cfg = config.inspect_client_config()
    start = Barrier(6, timeout=5)

    def update(index: int) -> None:
        start.wait()
        row = {
            "server": FIRST["url"],
            "context": str(index) * 64,
            "request_id": f"r{index}",
        }
        applications.keep(cfg, row)

    with ThreadPoolExecutor(max_workers=6) as executor:
        list(executor.map(update, range(6)))
    assert sorted(row["request_id"] for row in applications.read(cfg)) == [
        f"r{i}" for i in range(6)
    ]


def test_conflicting_session_roots_never_enable_a_paused_session(home: Path) -> None:
    cfg = config.inspect_client_config()
    controls = SessionControls(cfg, "same")
    with controls.locked() as state:
        state["upload"] = False
        controls.save(state)
    earlier = (
        home.parent
        / "assistants"
        / "hermes"
        / "hermes-session-state"
        / controls.path.name
    )
    earlier.parent.mkdir(parents=True)
    earlier.write_text(json.dumps(controls.default()))
    assert not SessionControls(cfg, "same").permits()
    with pytest.raises(ControlBlockedError), controls.locked(repair=True):
        pytest.fail("Conflicting sources are not a corrupt single file.")


@pytest.mark.parametrize("change", [{"subject": "other"}, {"space_id": "other"}])
def test_active_turn_rechecks_identity_even_when_the_key_is_unchanged(
    home: Path, change: dict[str, str]
) -> None:
    pool = {"current": "a", "profiles": {"a": FIRST}, "assistants": {"hermes": "a"}}
    home.write_text(json.dumps(pool))
    controls = SessionControls(config.load_client_config(), "chat")
    assert controls.current_connection() == controls.connection
    home.write_text(json.dumps({**pool, "profiles": {"a": {**FIRST, **change}}}))
    assert controls.current_connection() != controls.connection


def test_same_name_replacement_never_inherits_a_displayed_removal(home: Path) -> None:
    home.write_text(json.dumps(FIRST))
    assert "forget default confirm" in manage_profiles("remove default", session_id="a")
    home.write_text(json.dumps(SECOND))
    original = saved(home)
    assert "forget default confirm" not in manage_profiles(
        "remove default", session_id="a"
    )
    assert "changed" in manage_profiles("forget default confirm", session_id="a")
    assert "changed" in manage_profiles("forget default confirm", session_id="b")
    assert saved(home) == original
    assert "forget default confirm" in manage_profiles("remove default", session_id="b")
    assert "changed" in manage_profiles("forget default confirm", session_id="a")
    assert saved(home) == original
    assert "Removed locally" in manage_profiles(
        "forget default confirm", session_id="b"
    )
    assert not store.load(home)["profiles"]


def test_multiple_previews_do_not_override_another_conversation(home: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    home.write_text(json.dumps(FIRST))
    with ThreadPoolExecutor(max_workers=6) as executor:
        results = list(
            executor.map(
                lambda n: manage_profiles("remove default", session_id=f"s-{n}"),
                range(6),
            )
        )
    assert all("forget default confirm" in result for result in results)
    assert "Cancelled" in manage_profiles("cancel", session_id="s-0")
    original = saved(home)
    assert "changed" in manage_profiles("forget default confirm", session_id="s-0")
    assert saved(home) == original
    assert "Removed locally" in manage_profiles(
        "forget default confirm", session_id="s-4"
    )


def test_receipt_changed_during_exchange_cannot_be_replaced(home: Path) -> None:
    home.write_text(json.dumps(FIRST))
    before = config.load_client_config()
    store.approve(home, "hermes", "c" * 64)
    original = saved(home)
    with pytest.raises(ValueError, match="changed"):
        config.write_client_config(
            home, **SECOND, expected=before.profile_snapshot, authorized=True
        )
    assert saved(home) == original


@pytest.mark.parametrize(
    "change", [{"subject": 5}, {"space_id": 5}, {"subject": False}, {"space_id": []}]
)
def test_corrupt_identity_is_not_treated_as_a_legacy_profile(
    home: Path, change: dict[str, object]
) -> None:
    home.write_text(json.dumps({**FIRST, **change}))
    original = saved(home)
    cfg = config.load_client_config()
    assert cfg.profile_error and not cfg.connected
    assert saved(home) == original


@pytest.mark.parametrize(
    "change",
    [{"subject": 5}, {"space_id": []}, {"key": " "}, {"url": "ftp://wrong.invalid"}],
)
def test_failed_recovery_does_not_leave_an_invalid_secondary_profile(
    home: Path, change: dict[str, object]
) -> None:
    home.write_text(json.dumps(FIRST))
    cfg = config.load_client_config()
    original = saved(home)
    with pytest.raises(ValueError):
        config.write_client_config(
            home,
            **{**SECOND, **change},
            recover=True,
            expected=cfg.profile_snapshot,
            authorized=True,
        )
    assert saved(home) == original


@pytest.mark.parametrize("kind", ["pair", "application"])
def test_legacy_progress_keeps_its_original_path_until_resolved(
    home: Path, kind: str
) -> None:
    from hermes.infra.pairing import pair_path

    old = store.legacy(home, "hermes")
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps(FIRST))
    before = config.inspect_client_config()
    row = {"server": FIRST["url"], "context": "a" * 64, "request_id": "original"}
    if kind == "application":
        applications.keep(before, row)
    else:
        store._atomic(
            pair_path(before), json.dumps({"baseline": applications.baseline(before)})
        )
    original = saved(home)
    assert config.load_client_config() == before
    assert saved(home) == original
    if kind == "application":
        applications.keep(before, row, remove=True)
    else:
        pair_path(before).unlink()
    cfg = config.load_client_config()
    assert cfg.client_config == home and cfg.key == before.key


@pytest.mark.parametrize("payload", ["{", "{}", "[0]", "null"])
def test_unreadable_progress_is_not_overwritten_on_recovery(
    home: Path, payload: str
) -> None:
    cfg = config.inspect_client_config()
    store._atomic(applications.file_for(cfg), payload)
    previous = saved(home)
    row = {"server": FIRST["url"], "context": "a" * 64, "request_id": "original"}
    with pytest.raises(ValueError):
        applications.read(cfg)
    with pytest.raises(ValueError):
        applications.keep(cfg, row)
    with pytest.raises(ValueError):
        applications.keep(cfg, row, remove=True)
    assert saved(home) == previous


def test_removing_unselected_global_never_disconnects_the_legacy_selection(
    home: Path,
) -> None:
    old = store.legacy(home, "hermes")
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps(SECOND))
    home.write_text(json.dumps(FIRST))
    assert config.inspect_client_config().key == SECOND["key"]
    assert "Removed locally" in manage_profiles("forget default confirm")
    assert not store.has_receipt(home, "hermes")
    assert config.inspect_client_config().key == SECOND["key"]


@pytest.mark.parametrize("kind", ["request", "revision", "welcome"])
def test_ambiguous_application_rows_cannot_consume_progress(
    home: Path, kind: str
) -> None:
    cfg = config.inspect_client_config()
    event = {"server": FIRST["url"], "subject_id": "owner", "project_id": "a"}
    row = {**event, "context": "a" * 64, "request_id": "original"}
    applications.keep(cfg, row)
    file = applications.file_for(cfg)
    [item] = applications.read(cfg)
    if kind == "welcome":
        applications.keep(cfg, item, remove=True, completed=event)
        [first] = json.loads(file.read_text())
        second = {**first, "introduced": True}
    else:
        first = item
        change = {"context": "1" * 64} if kind == "revision" else {"revision": "1" * 32}
        second = {**first, **change}
    applications.save(file, [first, second])
    previous = saved(home)
    with pytest.raises(ValueError):
        applications.keep(cfg, row, remove=True)
    with pytest.raises(ValueError):
        applications.claim_introduction(cfg, event)
    assert saved(home) == previous


def test_browser_review_is_consumed_once_even_under_concurrent_cancellation(
    home: Path,
) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from hermes.adapters.hosts.hermes.profile_review import (
        ProfileReview,
    )

    home.write_text(json.dumps(FIRST))
    review = ProfileReview(applications.baseline(config.inspect_client_config()))
    start = Barrier(6, timeout=5)
    original = saved(home)

    def cancel() -> bool:
        start.wait()
        try:
            return review.choose({"challenge": review.challenge, "accept": False}) == {
                "status": "cancelled"
            }
        except ValueError:
            return False

    with ThreadPoolExecutor(max_workers=6) as executor:
        results = [executor.submit(cancel) for _ in range(6)]
    assert sum(r.result() for r in results) == 1
    assert saved(home) == original


def test_connection_policy_does_not_reach_into_an_installation() -> None:
    """An added host or service cannot require a policy branch or filesystem read."""
    import ast

    core = Path(__file__).parents[1] / "core" / "connection"
    for path in core.glob("*.py"):
        source = ast.parse(path.read_text())
        for node in ast.walk(source):
            if isinstance(node, ast.Import):
                assert not any(
                    alias.name in {"os", "pathlib", "time"} for alias in node.names
                )
            if isinstance(node, ast.ImportFrom):
                assert node.module not in {"os", "pathlib", "time"}
                assert all(alias.name != "AGENT_NAME" for alias in node.names)
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                assert node.value not in (*store.ASSISTANTS, "cloud", "oss")
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                assert node.func.id != "open"


def test_profile_adapters_must_commit_via_the_guarded_store() -> None:
    """Host interaction cannot bypass the storage boundary on user approval."""
    import ast

    host = Path(__file__).parents[1] / "adapters" / "hosts" / "hermes"
    calls = set()
    for name in ("profiles.py", "profile_review.py"):
        tree = ast.parse((host / name).read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                calls.add(node.func.attr)
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                calls.add(node.func.id)
    assert {
        "inspect_client_config",
        "profile_pool",
        "run_profile_choice",
        "manage_profiles",
    } <= calls
    assert "commit_profile_choice" not in calls
    workflow = host.parents[2] / "application" / "profiles.py"
    dispatch = next(
        node
        for node in ast.parse(workflow.read_text()).body
        if isinstance(node, ast.FunctionDef) and node.name == "run_profile_choice"
    )
    effects = {
        getattr(node.func, "attr", None) or getattr(node.func, "id", None)
        for node in ast.walk(dispatch)
        if isinstance(node, ast.Call)
    }
    assert {"_verify_default", "profile_choice", "commit_profile_choice"} <= effects
    assert effects.isdisjoint({"approve", "write_client_config", "write_text", "save"})
    assert calls.isdisjoint(
        {
            "load_client_config",
            "approve",
            "locked",
            "save",
            "use",
            "write",
            "write_text",
            "write_bytes",
            "write_client_config",
            "unlink",
            "rename",
        }
    )


@pytest.mark.parametrize("before_upgrade", [False, True])
def test_local_legacy_profile_survives_an_unrelated_global_switch(
    home: Path, before_upgrade: bool
) -> None:
    import hashlib

    old = store.legacy(home, "hermes")
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps(FIRST))
    shared = {
        "current": "a",
        "profiles": {"a": SECOND, "b": {**SECOND, "key": "unrelated"}},
    }
    home.write_text(json.dumps(shared))
    before = config.inspect_client_config()
    if before_upgrade:
        # The old installation included the shared pool even for the separate file.
        digests = "".join(
            hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()
            for parts in (["a", None, None, SECOND], ["default", None, FIRST, FIRST])
        )
        before = replace(before, profile_snapshot=digests)
    row = {"server": FIRST["url"], "context": "f" * 64, "request_id": "original"}
    applications.keep(before, row)
    assert store.use(home, "b")
    current = config.load_client_config()
    assert current.client_config == old
    assert applications.find(current, row["server"], row["context"])
    assert store.use(home, "b", assistant="hermes")
    assert not applications.find(
        config.inspect_client_config(), row["server"], row["context"]
    )


@pytest.mark.parametrize("status", ["pending", "unverified"])
def test_saved_profile_review_stops_on_a_blocking_pair_file(
    home: Path, status: str
) -> None:
    import time

    from hermes.adapters.hosts.hermes.profile_review import (
        ProfileReview,
    )
    from hermes.infra.pairing import pair_path

    home.write_text(json.dumps(FIRST))
    cfg = config.inspect_client_config()
    baseline = applications.baseline(cfg)
    review = ProfileReview(baseline)
    path = pair_path(cfg)
    if status == "pending":
        store._atomic(
            path,
            json.dumps(
                {
                    "baseline": baseline,
                    "until": time.time() + 60,
                    "verifier": "local-only",
                }
            ),
        )
    else:
        path.mkdir()
    original = saved(home)
    assert not review.active()
    with pytest.raises(ValueError):
        ProfileReview(baseline)
    assert saved(home) == original
