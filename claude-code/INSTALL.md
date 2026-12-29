# EverOS 2.0 for Claude Code

Run these checks silently. Follow the [reply guidance](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#overview)
even if you cannot finish in this chat.

## 1. Check this profile

Use Node.js 20+. In this Claude Code profile inspect the official source,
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

Look for `everos_join` and call `everos_status` with `{}` here. Compare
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
- **Interactive terminal.** If supported, use [`/reload-plugins`](https://code.claude.com/docs/en/plugins/cli-reference#reloads-that-change-mcp-tools)
  once in this session, then repeat step 3. If only the user can invoke the
  command, ask for that command alone. Never force a reload.
  If the host defers changes, use a new session.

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
