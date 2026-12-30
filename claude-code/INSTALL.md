# EverOS 2.0 for Claude Code

**Tool calls only during setup.** Do not narrate reading this guide, checking
tools, installing, waiting or verifying. Skip preambles and progress updates,
including between commands. Give one short reply when the person must act,
you are blocked or the result is verified. Follow the [reply guidance](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#overview)
even if you cannot finish in this chat.

## 1. Check this profile

Use Node.js 20+. Start with the two inventory commands below. Do not dump
settings, environment variables or unrelated folders to discover a plugin.
In this Claude Code profile inspect the official source,
scope, enabled state and installed version. Compare with the release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
Keep existing identities, settings and other assistants. Respect pins,
managed policies and disabled plugins. Stop on source or scope conflicts.

```sh
claude plugin marketplace list --json
claude plugin list --json
```

## 2. Install or update only as needed

For a missing marketplace or plugin, run only the missing step.

```sh
claude plugin marketplace add EverMind-AI/everos2-plugins
claude plugin install everos@everos2 --scope user
```

For an outdated official plugin, keep its existing scope throughout.
Substitute that scope for `user`.

```sh
claude plugin marketplace update everos2
claude plugin update everos@everos2 --scope user
```

Recheck the installed files. Older `2.0.0-dev.0` builds shared a version.
Compare the enabled copy’s manifest and `mcp.js` with the refreshed official
`claude-code/` package. Only if the installed files are still stale,
unmodified and a verified replacement is ready, use
[`--keep-data`](https://code.claude.com/docs/en/plugins/cli-reference#plugin-uninstall)
with `claude plugin uninstall everos@everos2 --scope user --keep-data`
and immediately reinstall in that scope. If preservation is uncertain,
stop. Never reinstall to fix a stale chat or missing approvals.

## 3. Check this conversation

Look for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) here. Compare
`automation.loaded_version` with the intended release and `automation.disk_version`.
A legacy response without this evidence cannot establish the loaded revision.
If current, resume the original request in CONNECT.md. `not_configured`
means the tool works. Continue even if automatic memory still needs review.

## 4. If tools are missing or stale

Check the enabled installation and Node.js path. Use a supported host action
when available. Leave permission reviews to the user.

- **Desktop, Agent SDK or `-p`.** [Reload cannot add a plugin MCP server](https://code.claude.com/docs/en/plugins/cli-reference#sessions-without-an-interactive-terminal).
  Skip that command for missing MCP tools. Refresh the tool list here if
  supported. On Desktop, check again in this chat on the next turn if the
  host may expose newly installed tools then. Ask for “Continue” only when
  that turn needs user input. Never ask for the invitation on this retry.
  If a new chat is required, keep the project and resume from status first.
  Ask for the original connection message only if lost and definitely unsubmitted.
- **Interactive terminal, first install.** If the live tools already work,
  continue immediately. If the install succeeded but the tools are missing
  or stale, silently run `sleep 5` once in the foreground yourself. In Bash
  set `run_in_background` to `false` and wait for the command to finish.
  Never use a background wait or a scheduled reminder. Then repeat step 3
  in this chat, including a fresh
  tool lookup. If ready, continue the connection now. If still missing or
  stale, use recovery below. Do not poll, wait for a user message or ask
  the person to watch for activation. A failed install needs diagnosis.
- **Interactive terminal, recovery.** When only the person can run
  [`/reload-plugins`](https://code.claude.com/docs/en/plugins/cli-reference#reloads-that-change-mcp-tools),
  ask them to run it once, then send “Continue” here. In Chinese, reply only:
  「插件已安装。请在这里单独输入 `/reload-plugins`，执行后回复『继续』，我来完成连接。」
  If a supported refresh is available to you, use it directly instead.
  The command alone does not start a model turn. On the next message,
  repeat step 3 and resume the original request without another wait.
  Never repeat the reload request in response to a task notification.
  Never force a reload or loop on retries. Change sessions only if required.

Recheck step 3. Never launch a separate MCP client, write an invitation
file or script, or repeat an application. Resume from status first.

## Accept a handoff in a new conversation

If another topic is in progress, choose where to continue. Send
`新对话接手`, `新会话接手` or `新对话接受` on its own. With several pending
tasks, include the ID shown in the notice, for example `新对话接手 task:t1`.
Use `就在这里接手` to stay in the current conversation.

On a local Mac using the default Claude profile, EverOS asks Terminal to
start [an interactive Claude Code session](https://code.claude.com/docs/en/cli-reference)
in the same directory. The first message contains a fixed request and
the verified project and task IDs. The original turn stops without taking
the task. Check the new terminal for any trust or approval prompts.

If automatic launch is unavailable, use the displayed `claude` command
in a new terminal in the same directory. In the
[Desktop Code tab](https://code.claude.com/docs/en/desktop#work-in-parallel-with-sessions),
choose **New session**, select the same local folder and send the text
inside the command’s quotes. The `--desktop` flag cannot pass a first message.
Use the same account and an enabled EverOS installation. Check
[`UserPromptSubmit` and `PreToolUse`](https://code.claude.com/docs/en/hooks)
in `/hooks` if verification fails. The new session must confirm the project,
recipient, pending status and absence of a holder before taking the task.
