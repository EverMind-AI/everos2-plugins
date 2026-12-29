"""The summary must never imply capture based on credentials alone."""

import runpy
from pathlib import Path

summary = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "connection_summary.py")
)
describe = summary["connection_summary"]
ME = {
    "subject": {"id": "internal-user", "name": "Mira"},
    "projects": [
        {"id": "p-one", "name": "Atlas", "access": "member"},
        {"id": "p-two", "name": "Harbor", "access": "admin"},
        {"id": "p-three", "name": "View only", "access": "viewer"},
        {
            "id": "p-four",
            "name": "Archived",
            "access": "admin",
            "archived_at": "yesterday",
        },
    ],
}
ONLY_ATLAS = {"outside_projects": False, "project_modes": {"p-two": "off"}}


def test_only_permitted_writable_projects_can_be_named_as_memory_targets() -> None:
    text = describe(ME, ONLY_ATLAS, bool_secret)
    assert "connected as “Mira”" in text and "1 project" in text
    assert "outside projects is off" in text
    assert all(
        x not in text
        for x in (
            "internal-user",
            "p-one",
            "Atlas",
            "Harbor",
            "View only",
            "Archived",
            "space",
        )
    )
    paused = describe(ME, ONLY_ATLAS, bool_secret, session_project="p-two")
    assert (
        "Automatic memory is off for “Harbor”" in paused and "1 project" not in paused
    )
    personal = describe(ME, ONLY_ATLAS, bool_secret, personal=True, zh=True)
    assert (
        "当前对话归个人" in personal
        and "当前文件夹未关联" not in personal
        and "非项目文件夹（个人记忆）已关闭" in personal
    )
    assert "你仍可直接询问项目进展" in personal
    allowed = {"outside_projects": True, "project_modes": {}}
    status = describe(ME, allowed, bool_secret, session_project="p-two")
    assert "in “Harbor”" in status and "outside projects is on" in status
    assert "yet to be verified" in status
    active = describe(ME, allowed, bool_secret, session_project="p-two", observed=True)
    assert "both run in this chat" in active
    assert "yet to be verified" not in active


def test_reuse_cannot_confirm_an_invitation_or_unavailable_settings() -> None:
    text = describe(ME, None, bool_secret, reused=True, joined_project="unverified")
    assert "already connected" in text and "not been verified" in text
    assert "paused until" in text and "You have access" not in text
    scope = {
        "outside_projects": False,
        "project_modes": {"p-one": "off", "p-two": "off"},
    }
    viewer = describe(ME, scope, bool_secret, joined_project="p-three")
    assert (
        "access to “View only”" in viewer
        and "No team project currently has collaborative writing enabled" in viewer
    )


def bool_secret(name: str) -> bool:
    return "private-key" in name


def test_untrusted_names_and_internal_ids_are_not_displayed() -> None:
    for name in ["internal-user", "a\nb", "a\u202eb", "bad private-key"]:
        assert not summary["display_name"](
            {"id": "internal-user", "name": name}, bool_secret
        )
    anonymized = {
        "subject": {"id": "internal-user"},
        "projects": [{"id": "p-one", "name": "p-one", "access": "member"}],
    }
    text = describe(anonymized, ONLY_ATLAS, bool_secret, zh=True)
    assert "共 1 个" in text
    assert all(x not in text for x in ("internal-user", "p-one", "空间", "云端"))
    assert not summary["use_chinese"]("en", {"LANG": "zh_CN.UTF-8"})
    assert summary["use_chinese"]("auto", {"LANG": "zh_CN.UTF-8"})
