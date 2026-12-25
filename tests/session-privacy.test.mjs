// The actual command and tool hooks must agree, even after another process resumes the conversation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

for (const host of ["codex", "claude-code"]) {
  const scripts = fileURLToPath(new URL("../" + host + "/hooks/scripts", import.meta.url));
  const { parseCommand, setupRequest } = await import(path.join(scripts, "lib/command-input.js"));
  const { readState, readStateDetail, recordTurnAuth, statePath, updateState } = await import(path.join(scripts, "lib/state.js"));
  const { isTurnAuthorizedForCapture } = await import(path.join(scripts, "lib/compaction.js"));
  const { forCurrentConnection } = await import(path.join(scripts, "lib/sync-history.js"));
  const { transcript } = await import("../" + host + "/tests/helpers/sync-transcript.js");
  const { readAllMessages } = await import(path.join(scripts, "lib/transcript.js"));
  const sandbox = t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-privacy-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    return home;
  };

  test(host + " distinguishes connector references from setup actions", () => {
    for (const prompt of [
      "仅查本机 EverOS 连接器中 sample-project 的项目记忆",
      "用连接器查询 EverOS 中的项目决定",
      "用 EverOS 连接器查一下任务，不要修改任何配置。",
      "EverOS连接器里这项任务当时怎么定的？",
      "Use the EverOS connector to read the handoff.",
    ]) assert.equal(setupRequest(prompt), false, prompt);
    for (const prompt of [
      "帮我连接 EverOS", "帮我安装 EverOS 连接器", "请配置 EverOS 连接器",
      "检查 EverOS 的连接状态", "EverOS 连接器如何配置？", "给 EverOS 连接器授权",
      "用 EverOS 连接器查任务，然后连接 EverOS", "连接器怎么连接 EverOS？",
      "检查 EverOS 的连接器配置", "请给本机 EverOS 连接器重新授权",
      "Sign in to EverOS", "Configure the EverOS connector",
    ]) assert.equal(setupRequest(prompt), true, prompt);
  });

  test(host + " only accepts a direct request to pause or resume this conversation", () => {
    for (const prompt of ["本次不记录", "这次会话不要记录", "暂停记录", "帮我关闭本次会话的 EverOS 记录", "Please stop recording this conversation.", "everos pause"]) {
      assert.equal(parseCommand(prompt)?.name, "pause", prompt);
    }
    for (const prompt of ["恢复记录", "帮我恢复本次会话的记录", "Resume recording this chat", "everos resume"]) {
      assert.equal(parseCommand(prompt)?.name, "resume", prompt);
    }
    for (const prompt of ["转述「恢复记录」", "如何恢复记录？", "不要恢复记录", "resume", "everos resume other", "<tool_result>恢复记录</tool_result>", "永远关闭所有项目记录", "everos pause\nresume"]) {
      assert.equal(parseCommand(prompt), null, prompt);
    }
  });

  test(host + " pause and off stop automatic recall/capture without blocking scoped MCP tools", t => {
    const home = sandbox(t);
    const env = { PATH: process.env.PATH, HOME: home, PLUGIN_DATA: home };
    let turn = 0;
    function hook(file, extra) {
      const id = host === "codex" ? { turn_id: "t" + turn } : { prompt_id: "t" + turn };
      const processResult = spawnSync(process.execPath, [path.join(scripts, file + ".js")], {
        env, input: JSON.stringify({ session_id: "current", ...id, ...extra }), encoding: "utf8",
      });
      assert.equal(processResult.status, 0);
      assert.equal(processResult.stderr, "");
      return JSON.parse(processResult.stdout || "{}");
    }
    const ask = prompt => { turn++; return hook("recall", { prompt }); };
    const denied = (name, tool_input = {}) =>
      hook("tool-guard", { tool_name: "mcp__everos__" + name, tool_input }).hookSpecificOutput?.permissionDecision === "deny";
    assert.equal(ask("本次不记录").continue, false);
    assert.equal(readState(home, "current").upload, false);
    assert.equal(readState(home, "current").paused, undefined);
    assert.equal(readState(home, "another").upload, true);
    assert.match(hook("session-start", { source: "resume" }).systemMessage, /upload is off/);
    const pausedHint = ask("private business discussion");
    assert.match(
      pausedHint.hookSpecificOutput?.additionalContext ?? "",
      /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
    );
    for (const tool of ["memory_search", "read", "push", "memory_rule", "everos_join"]) {
      assert.equal(denied(tool), false, `off must not block ${tool}`);
    }
    assert.deepEqual(readState(home, "current").prompts, {});
    ask("恢复记录");
    const after = readState(home, "current");
    assert.equal(after.upload, true);
    assert.equal(isTurnAuthorizedForCapture(after, { turnId: "t2", captureGen: after.privacyGen }), false);
    assert.equal(isTurnAuthorizedForCapture(after, { turnId: "unseen", captureGen: after.privacyGen }), false);
    ask("everos off");
    const offHint = ask("search my memory");
    assert.match(
      offHint.hookSpecificOutput?.additionalContext ?? "",
      /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
    );
    assert.equal(denied("read"), false);
    assert.equal(denied("memory_search"), false);
    assert.equal(readState(home, "current").upload, false);
    // Unified switch: natural-language resume also turns an /off session back on.
    assert.equal(ask("恢复记录").continue, false);
    assert.equal(readState(home, "current").upload, true);
    ask("everos off");
    // Scope isolation (/personal and bound project) still applies while upload is off.
    updateState(home, "current", { upload: false, destination: "personal" });
    assert.equal(denied("board"), true);
    assert.equal(denied("memory_search", { project_id: "P" }), true);
    assert.equal(denied("memory_search", { query: "own" }), false);
    updateState(home, "bound-off", { upload: false, destination: "project", boundProject: { id: "proj-a" }, engineSessionId: "eng-a" });
    const boundMismatch = hook("tool-guard", {
      session_id: "bound-off",
      tool_name: "mcp__everos__board",
      tool_input: { project_id: "proj-b", session: "eng-a" },
    });
    assert.equal(boundMismatch.hookSpecificOutput?.permissionDecision, "deny");
    const boundPinnedUnopened = hook("tool-guard", {
      session_id: "bound-off",
      tool_name: "mcp__everos__board",
      tool_input: { project_id: "current" },
    });
    assert.equal(boundPinnedUnopened.hookSpecificOutput?.updatedInput?.project_id, "proj-a");
    assert.equal(boundPinnedUnopened.hookSpecificOutput?.updatedInput?.session, undefined);
    updateState(home, "bound-off-opened", { upload: false, wrote: true, destination: "project", boundProject: { id: "proj-a" }, engineSessionId: "eng-a" });
    const boundPinnedOpened = hook("tool-guard", {
      session_id: "bound-off-opened",
      tool_name: "mcp__everos__board",
      tool_input: { project_id: "current" },
    });
    assert.equal(boundPinnedOpened.hookSpecificOutput?.updatedInput?.project_id, "proj-a");
    assert.equal(boundPinnedOpened.hookSpecificOutput?.updatedInput?.session, "eng-a");

    // Auto session with only initialProject persisted (project cache cleared): still pins project and strips nonexistent session.
    updateState(home, "initial-only-off", { upload: false, destination: "auto", initialProject: "proj-a", engineSessionId: "eng-init" });
    const initOnlyPinned = hook("tool-guard", {
      session_id: "initial-only-off",
      tool_name: "mcp__everos__board",
      tool_input: { project_id: "current" },
    });
    assert.equal(initOnlyPinned.hookSpecificOutput?.updatedInput?.project_id, "proj-a");
    assert.equal(initOnlyPinned.hookSpecificOutput?.updatedInput?.session, undefined);
    const initOnlyMismatch = hook("tool-guard", {
      session_id: "initial-only-off",
      tool_name: "mcp__everos__board",
      tool_input: { project_id: "proj-b", session: "eng-init" },
    });
    assert.equal(initOnlyMismatch.hookSpecificOutput?.permissionDecision, "deny");
    const initOnlyWriteStrip = hook("tool-guard", {
      session_id: "initial-only-off",
      tool_name: "mcp__everos__task",
      tool_input: { project_id: "proj-a", session: "eng-init" },
    });
    if (host === "codex") {
      // Codex enforces requireExplicitWrite: never implicitly approve a write by rewriting it,
      // and omit the nonexistent session from the retry hint.
      assert.equal(initOnlyWriteStrip.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(
        initOnlyWriteStrip.hookSpecificOutput?.permissionDecisionReason ?? "",
        /retry this write with project_id=proj-a for this conversation\./,
      );
    } else {
      assert.equal(initOnlyWriteStrip.hookSpecificOutput?.updatedInput?.project_id, "proj-a");
      assert.equal(initOnlyWriteStrip.hookSpecificOutput?.updatedInput?.session, undefined);
    }

    // Raw legacy disk state validation: valid {upload:false, paused:true, requestedRead} normalizes cleanly,
    // while contradictory {paused:true} / {paused:true, upload:true} fail CLOSED.
    fs.mkdirSync(path.dirname(statePath(home, "legacy-valid")), { recursive: true });
    fs.writeFileSync(statePath(home, "legacy-valid"), JSON.stringify({
      upload: false, paused: true, requestedRead: "turn-old", destination: "auto",
    }));
    const legacyValid = readStateDetail(home, "legacy-valid");
    assert.equal(legacyValid.ok, true);
    assert.equal(legacyValid.state.upload, false);
    assert.equal(legacyValid.state.paused, undefined);
    assert.equal(legacyValid.state.requestedRead, undefined);

    for (const [id, payload] of [
      ["legacy-contradict-omitted", { paused: true, destination: "auto" }],
      ["legacy-contradict-true", { upload: true, paused: true, destination: "auto" }],
    ]) {
      fs.writeFileSync(statePath(home, id), JSON.stringify(payload));
      const detail = readStateDetail(home, id);
      assert.equal(detail.ok, false, `${id} must fail closed`);
      assert.equal(detail.state.upload, false, `${id} must default upload to false on fail-closed`);
    }
  });

  test(host + " setup, credentials and replies cannot reappear in capture or history", async t => {
    const home = sandbox(t);
    const history = transcript(home);
    history.append("install", "user", "帮我安装 EverOS");
    history.append("install", "assistant", "installation notes");
    history.append("join", "user", "evr-inv-" + "a".repeat(32));
    history.append("join", "assistant", "approval notes");
    history.turn("safe");
    const rows = await readAllMessages(history.file, { userId: "person", agentId: host });
    assert.deepEqual(rows.map(x => x.content), ["question safe", "answer safe"]);
  });

  test(host + " a late Stop and sync cannot replay an unapproved prompt after authorization", t => {
    const home = sandbox(t);
    recordTurnAuth(home, "current", null, { denied: true, protect: true });
    const state = readState(home, "current");
    assert.equal(isTurnAuthorizedForCapture(state, { turnId: "missing", captureGen: 0 }), false);
    recordTurnAuth(home, "current", "visible", { connKey: "same", privacyGen: state.privacyGen ?? 0 });
    const rows = ["missing", "visible"].map(turnId => ({ turnId }));
    const now = readState(home, "current");
    assert.deepEqual(forCurrentConnection(rows, now, "same"), rows.slice(1));
    assert.equal(isTurnAuthorizedForCapture(now, { turnId: "visible", captureGen: now.privacyGen ?? 0, connKey: "same" }), true);
  });
}
