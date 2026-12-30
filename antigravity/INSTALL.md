# EverOS 2.0 for Antigravity

## 1. Check

Inspect `agy plugin list --json` for the current profile. Check the
source, loaded revision, enabled state and counts of hooks and MCP
servers. Compare files against the official `antigravity/` directory if
the displayed version has not changed. Preserve identities, settings,
pins and disabled plugins. Check that the host can launch Node.js 22+
(or Node.js 20 with `sqlite3` CLI or `python3` available on `PATH`).

## 2. Install or update

Skip a current installation. Install the official subdirectory when
missing.

```sh
agy plugin install https://github.com/EverMind-AI/everos2-plugins/tree/main/antigravity
```

Use the installed version's [plugin controls](https://antigravity.google/docs/plugins/)
to refresh an older copy from that source. Check `agy plugin --help`
for available actions. For builds requiring a local source, validate the
official `antigravity/` package with `agy plugin validate --strict`
from inside it when supported and install that directory using
`agy plugin install <absolute-directory>`. Preserve the current copy
if replacement would discard local changes.

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`PreInvocation` and `Stop`. Avoid test writes.

## 4. Recover only if needed

Use a refresh supported by this profile only if the live plugin is stale.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Check the installation root for `plugin.json`, `mcp_config.json`,
`hooks.json` and the `hooks/node.sh` launcher. If the CLI reports a
permission requirement, have the user review the EverOS entry in the
plugin manager and recheck. Do not bypass mandatory trust or re-enable
a disabled integration. Keep working with available tools when only
automatic memory is limited.

## Accept a handoff in a new conversation

After the handoff notice, say `新对话接手`, `新会话接手` or `新对话接受`.
For several pending tasks, specify one with `新对话接手 task:<id>`.
When already discussing another topic, a plain `接手` prompts a choice.
Use `就在这里接手` to stay in the current conversation.

On macOS, when the [hook metadata](https://antigravity.google/docs/hooks/)
identifies Agy CLI in a single workspace and both `~/.local/bin/agy` and
`/usr/bin/expect` are executable, EverOS asks Terminal to start
[`agy --no-server`](https://antigravity.google/docs/cli/reference/) in that
directory. Use the same signed-in profile. The private launcher deletes
itself before running Agy. Requests for the same task in the source chat
are suppressed for 90 seconds after launch.

Agy CLI 1.6.4 can select the first turn's tools before its
[MCP servers](https://antigravity.google/docs/mcp/?tab=cli) finish loading
when launched with `-i`. The launcher uses Expect to wait up to 15 seconds
for the interactive editor and refreshed EverOS schemas for `board`, `read`
and `task`. It sends a fixed prompt containing the verified project and task
IDs to the new terminal only. It presses Enter once the editor echoes the
prompt markers. Typing during startup cancels automatic submission.
Review any tool permission requests yourself.

Check the new terminal for the result. If the prompt remains in the editor,
review and submit it. If tools are missing, check `/mcp`. Once EverOS is
ready, send the displayed first prompt if it was never submitted, or reply
`就在这里接手` if the chat already received it. Check the board for the
actual holder before retrying a launch.

If automatic launch is unavailable, start `agy --no-server` in a new terminal
in that directory and send the supplied first prompt after EverOS connects.
In the IDE, start a new conversation from the
[Agent side panel](https://antigravity.google/docs/ide/agent-side-panel/)
header in the same project and send the supplied first prompt.
Only the new conversation can accept this request. It checks the project,
recipient, pending status and absence of a holder before using its own session.
