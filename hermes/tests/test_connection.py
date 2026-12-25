"""Local connection invariants. No account, server, or network access."""

import json
import runpy
import secrets
from pathlib import Path

CLIENT = runpy.run_path(str(Path(__file__).resolve().parents[1] / "client.py"))


def test_empty_home_starts_in_one_global_file(tmp_path: Path) -> None:
    env = {"HOME": str(tmp_path)}
    cfg = CLIENT["load_client_config"](env)
    assert cfg.client_config == tmp_path / ".config/everos2/client.json"
    assert not cfg.connected
    assert not cfg.client_config.exists()


def test_shared_connection_choices_keep_agent_instructions_private(
    tmp_path: Path,
) -> None:
    client = tmp_path / ".config/everos2/client.json"
    client.parent.mkdir(parents=True)
    key = secrets.token_hex(32)
    client.write_text(
        json.dumps(
            {"url": "http://localhost:8123", "key": key, "subject": "private-id"}
        )
    )
    assert CLIENT["load_client_config"]({"HOME": str(tmp_path)}).connected
    entry = json.loads(client.read_text())
    client.write_text(json.dumps({**entry, "subject": "changed"}))
    for lang in ("en", "zh"):
        cfg = CLIENT["load_client_config"](
            {"HOME": str(tmp_path), "EVEROS_PLUGIN_LANG": lang}
        )
        prompt = CLIENT["onboarding"](cfg)
        assert "http://localhost:8123" in prompt and "default" in prompt
        assert "recommended" not in prompt.lower() and "推荐" not in prompt
        assert "profile list" in prompt
        assert ("全局默认" if lang == "zh" else "shared default") in prompt
        assert ("取消" if lang == "zh" else "cancel") in prompt
        assert ("都会断开" if lang == "zh" else "disconnects all") in prompt
        assert ("只断开" if lang == "zh" else "just this assistant") in prompt
        assert ("共用记忆设置" if lang == "zh" else "shares memory settings") in prompt
        assert "空间" not in prompt and "space" not in prompt.lower()
        assert key not in prompt and "private-id" not in prompt
        assert "--independent" not in prompt
        assert prompt.splitlines()[-1] == f"/everos:confirm {cfg.needs_approval[:8]}"
        help_text = CLIENT["join_instructions"](cfg)
        assert "Never confirm for the user" in help_text
        assert "client.py --independent" in help_text


def test_independent_join_keeps_the_unconfirmed_shared_profile(tmp_path: Path) -> None:
    env = {"HOME": str(tmp_path)}
    client = tmp_path / ".config/everos2/client.json"
    client.parent.mkdir(parents=True)
    url = "http://localhost:8123"
    client.write_text(
        json.dumps({"url": url, "key": secrets.token_hex(32), "subject": "default"})
    )
    original = json.loads(client.read_bytes())
    load = CLIENT["load_client_config"]
    assert load(env).client_config == client
    assert not load(env).needs_approval and load(env).connected
    fresh = load(env, independent=True)
    assert not fresh.connected
    CLIENT["write_client_config"](
        fresh.client_config,
        url=url,
        key=secrets.token_hex(32),
        subject="default",
        env=env,
        independent=True,
        profile=fresh.profile,
        authorized=True,
        expected=fresh.profile_snapshot,
    )
    assert load(env).client_config == fresh.client_config
    assert load({**env, "EVEROS_PROFILE": "default"}).client_config == client
    assert load(env).connected and not load(env).needs_approval
    assert json.loads(client.read_bytes())["profiles"]["default"] == original


def test_recovery_does_not_promote_an_independent_binding(tmp_path: Path) -> None:
    env = {"HOME": str(tmp_path)}
    connection = CLIENT["load_client_config"](env, independent=True)
    profile = connection.profile
    write = CLIENT["write_client_config"]
    owner = {
        "url": "http://localhost:8123",
        "key": secrets.token_hex(32),
        "subject": "original",
        "space_id": "first",
        "profile": profile,
        "env": env,
        "authorized": True,
    }
    write(connection.client_config, **owner, independent=True)
    for entry in (owner, {**owner, "key": secrets.token_hex(32), "recover": True}):
        write(connection.client_config, **entry)
        saved = json.loads(connection.client_config.read_bytes())
        assert saved["assistants"]["hermes"] == profile
        assert CLIENT["load_client_config"](env).key == entry["key"]
        assert not any(saved.get(k) for k in ("current", "default", "key"))


def test_custom_cloud_never_suggests_a_production_login(tmp_path: Path) -> None:
    env = {"HOME": str(tmp_path), "EVEROS_CLOUD_URL": "http://127.0.0.1:8123"}
    assert CLIENT["_cloud_settings"](env) == (env["EVEROS_CLOUD_URL"], None)
    env["EVEROS_CLOUD_WEB_URL"] = "http://127.0.0.1:8124/console"
    assert CLIENT["_cloud_settings"](env)[1] == env["EVEROS_CLOUD_WEB_URL"]


def test_setup_messages_do_not_reach_memory_or_remote_tools() -> None:
    team = "JBSWY3DPEHPK3PXPJBSWY3DPEA"
    assert CLIENT["includes_credential"]({"content": "Join " + team})
    assert CLIENT["includes_credential"]({"content": "Join " + team.lower()})
    assert CLIENT["includes_credential"](
        {"content": "Open https://everos.evermind.ai/join/" + "a" * 26}
    )
    assert CLIENT["_cloud_invite"](team.lower(), {}) == team
    assert CLIENT["_cloud_invite"](team[1:], {}) is None
    assert CLIENT["_cloud_invite"](team + "A", {}) is None
    for prefix in ("evr-inv-", "evr-key-", "evk_"):
        assert CLIENT["includes_credential"](
            {"content": "connect " + prefix + "a" * 48}
        )
    assert not CLIENT["includes_credential"]({"content": "ordinary message"})
    for identifier in (
        "observeCompactionsInRecall",
        "PydanticBaseSettingsSource",
        "canChangeProjectMemberRole",
        "AuthenticationServiceError",
        "abcdefghijklmnopqrstuvwxyz",
        "foo_" + team + "_bar",
    ):
        assert not CLIENT["includes_credential"](
            {"content": "Inspect " + identifier}
        ), identifier


def test_source_identifiers_and_private_join_calls() -> None:
    for name in (
        "observeCompactionsInRecall",
        "canChangeProjectMemberRole",
        "consolidateCheckIntervalMs",
        "AuthenticationServiceError",
        "abcdefghijklmnopqrstuvwxyz",
    ):
        assert not CLIENT["includes_credential"]({"body": f"Fix {name}()"})
        if not name.islower():
            for prefix in ("code ", "sample code: ", "decode ", "join "):
                assert not CLIENT["includes_credential"](prefix + name + "()")
    for code in (
        "A" * 26,
        "jbswy3dpehpk3pxpjbswy3dpea",
        "/join/" + "a" * 26,
        "邀请码 " + "a" * 26,
        "Code: " + "a" * 26,
        "/join/" + "Ab" * 13,
    ):
        assert CLIENT["includes_credential"]({"content": code})
    for name in ("everos_join", "mcp__everos__everos_join", "mcp_everos_everos_join"):
        assert CLIENT["is_join_tool"](name)


def test_legacy_rewrite_never_falls_back_to_another_identity(tmp_path: Path) -> None:
    load = CLIENT["load_client_config"]
    env = {"HOME": str(tmp_path)}
    path = load(env).client_config
    path.parent.mkdir(parents=True)
    first = {"url": "https://example.org", "key": secrets.token_hex(24)}
    pinned = {"url": "https://example.org", "key": secrets.token_hex(24)}
    legacy = {"current": "first", "profiles": {"first": first, "other": pinned}}
    path.write_text(json.dumps(legacy))
    assert load(env).key == first["key"]
    path.write_text(json.dumps({**legacy, "assistants": {"hermes": "other"}}))
    assert load(env).key == pinned["key"]
    path.write_text(json.dumps(legacy))
    assert load(env).key == pinned["key"]
    old = path.parent / "assistants" / "hermes" / "client.json"
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps(first))
    pinned["key"] = secrets.token_hex(24)
    path.write_text(json.dumps(legacy))
    cfg = load(env)
    assert cfg.needs_approval and cfg.key is None
    assert CLIENT["store"].use(path, "other", assistant="hermes")
    assert load(env).key == pinned["key"]
