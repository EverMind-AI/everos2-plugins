import assert from "node:assert/strict";
import test from "node:test";
import {
  connectionSummary, displayName, pauseMessage, useChinese,
} from "../codex/hooks/scripts/lib/connection-summary.js";

const me = {
  subject: { id: "internal-user", name: "Mira" },
  projects: [
    { id: "p-one", name: "Atlas", access: "member" },
    { id: "p-two", name: "Harbor", access: "admin" },
    { id: "p-three", name: "View only", access: "viewer" },
    { id: "p-four", name: "Archived", access: "admin", archived_at: "yesterday" },
  ],
};
const onlyAtlas = { outside_projects: false, project_modes: { "p-two": "off" } };

test("a paused conversation describes the original block even after write access returns", () => {
  const en = pauseMessage("former_project", false);
  assert.match(en, /started without project write access.*not be saved as personal memory.*start a new conversation/);
  assert.doesNotMatch(en, /no longer write/);
  assert.match(pauseMessage("former_project", true), /开始时.*不会存入个人记忆.*新开对话/);
  assert.match(pauseMessage("read_only", true), /只读模式.*参考本项目历史.*仅留本机、不保存/);
  assert.match(pauseMessage("project_off", true), /自动记忆已关闭.*不参考历史也不保存/);
  assert.match(pauseMessage("outside", true), /非项目文件夹（个人记忆）.*设置 → 自动记忆/);
});

test("status describes per-project modes and personal memory outside projects", () => {
  const text = connectionSummary(me, onlyAtlas);
  assert.match(text, /connected as “Mira”.*1 project.*outside projects is off/);
  assert.doesNotMatch(text, /internal-user|Atlas|Harbor|View only|Archived|p-one|space|cloud/i);
  const current = connectionSummary(me, onlyAtlas, { sessionProject: "p-two" });
  assert.match(current, /Automatic memory is off for “Harbor”/);
  assert.doesNotMatch(current, /Collaborative memory is on for 1 project/);
  const readonly = connectionSummary(me, { outside_projects: false, project_modes: { "p-two": "readonly" } }, { sessionProject: "p-two" });
  assert.match(readonly, /“Harbor” is in read-only mode/);
  const personal = connectionSummary(me, onlyAtlas, { sessionProject: null, zh: true });
  assert.match(personal, /当前文件夹未关联团队项目.*非项目文件夹（个人记忆）已关闭/);
  const all = { outside_projects: true, project_modes: {} };
  assert.match(connectionSummary(me, all, { sessionProject: "p-two" }), /in “Harbor”.*outside projects is on/);
});

test("a previously verified connection does not imply project membership, active hooks or capture", () => {
  const text = connectionSummary(me, null, { reused: true, joinedProject: "unverified", hookGuide: "Review EverOS in Settings." });
  assert.match(text, /already connected.*not been verified.*paused until.*Review EverOS in Settings/);
  assert.doesNotMatch(text, /You have access|Collaborative memory is on|outside projects is on|unverified/);
  const viewer = connectionSummary(me, { outside_projects: false, project_modes: { "p-one": "off", "p-two": "off" } }, { joinedProject: "p-three" });
  assert.match(viewer, /access to “View only”.*No team project currently has collaborative writing enabled/);
});

test("status never substitutes identifiers or credential-bearing labels for display names", () => {
  for (const name of ["internal-user", "a\nb", "a\u202eb", "evk_test_example", "bad private-key"]) {
    assert.equal(displayName({ id: "internal-user", name }, "private-key"), "");
  }
  const anonymized = { subject: { id: "internal-user" }, projects: [{ id: "p-one", name: "p-one", access: "member" }] };
  const text = connectionSummary(anonymized, onlyAtlas, { zh: true });
  assert.match(text, /共 1 个/);
  assert.doesNotMatch(text, /internal-user|p-one|空间|云端/);
  assert.equal(useChinese({ lang: "en" }, { LANG: "zh_CN.UTF-8" }), false);
  assert.equal(useChinese({ lang: "auto" }, { LANG: "zh_CN.UTF-8" }), true);
  assert.equal(useChinese({ lang: "auto" }, {}), false);
});

test("pending approval never promises future capture", () => {
  assert.match(pauseMessage("pending_approval", false), /not been reassigned/);
  assert.match(pauseMessage("pending_approval", true), /归属没有改变/);
});
