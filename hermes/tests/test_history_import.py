"""History import discovery uses a skill, without expanding Hermes model tools."""

from pathlib import Path

from test_hermes_provider import TEST_KEY, _load_plugin_pkg


def test_history_skill_is_registered(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    mod = _load_plugin_pkg()
    skills = {}

    class Context:
        def register_memory_provider(self, provider):
            self.provider = provider

        def register_skill(self, name, path, **metadata):
            skills[name] = (path, metadata)

    ctx = Context()
    mod.register(ctx)
    assert set(skills) == {
        "everos-manage",
        "project-memory",
        "handoff",
        "import-history",
    }
    for skill_name in ("everos-manage", "project-memory", "handoff", "import-history"):
        skill_path, meta = skills[skill_name]
        assert isinstance(skill_path, Path) and skill_path.is_file(), skill_name
        assert meta.get("description"), skill_name
        content = skill_path.read_text(encoding="utf-8")
        assert f"name: {skill_name}" in content
    assert "everos_memory_purge" in skills["everos-manage"][0].read_text(
        encoding="utf-8"
    )
    assert "everos_task_handoff" in skills["handoff"][0].read_text(encoding="utf-8")
    assert "everos_read" in skills["project-memory"][0].read_text(encoding="utf-8")
    path, metadata = skills["import-history"]
    assert isinstance(path, Path) and path.is_file()
    assert "--host hermes" in path.read_text()
    assert (path.parent / "scripts/history.mjs").is_file()
    assert "resume" in metadata["description"]
    assert not any("import" in t["name"] for t in ctx.provider.get_tool_schemas())


def test_missing_node(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_URL", "http://127.0.0.1:1")
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    # An actual empty executable search path; no engine or model is called.
    monkeypatch.setenv("PATH", str(tmp_path))
    mod = _load_plugin_pkg()
    text = mod.EverosMemoryProvider().system_prompt_block()
    assert "require Node.js" in text
    assert "Do not claim an import has started" in text
    assert "read the import-history skill" not in text
