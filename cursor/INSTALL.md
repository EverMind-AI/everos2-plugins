# EverOS 2.0 for Cursor

## 1. Check

Identify Cursor IDE or the interactive CLI from the running host. Check
the enabled plugin and active project settings for an existing EverOS
provider. Inspect source, version and the files loaded in this chat.
Compare with the official `cursor/` package if the version is unchanged.
Keep identities, user settings and other plugins. Respect pins, disabled
integrations and project policies. Check Node.js 20+.

## 2. Install or update

**IDE.** Skip a current copy. For a missing plugin, use `/add-plugin`
with `https://github.com/EverMind-AI/everos2-plugins`. Select EverOS
from that repository. Refresh an older copy through the installed
plugin's update control where available. If the import still points at
an older revision, report the stale copy and preserve user settings.

**Interactive CLI.** Check whether the current client runs native
plugin hooks. A previously tested CLI build (`2026.12.10-bbb5732`)
loaded via `--plugin-dir` without running capture hooks. If necessary
and the user authorizes a project installation, merge the official
`cursor/` package into the project's `.cursor/` directory. Refresh only
the EverOS files when updating. Preserve unrelated configuration.

- Merge `hooks/hooks.json` into `.cursor/hooks.json`. Keep the complete
  package, including `hooks/`, `mcp.js`, `mcp.json`, `join.html`,
  `commands/` and `skills/`.
- Set the EverOS MCP server's first argument to the absolute
  `.cursor/hooks/node.sh` path. Start interactive `agent` with
  `CURSOR_PLUGIN_ROOT` set to that absolute `.cursor` directory.

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
prompt and stop events. Avoid test writes.

### Accept a handoff in a separate chat

After a notification, send `新对话接手`, `新会话接手` or `新对话接受` on
its own. For multiple tasks, include the ID, for example
`新对话接手 task:t1`. The [submission hook](https://cursor.com/docs/hooks)
stops that request in the original conversation and displays a first
message for the new chat. The original conversation leaves the task pending.

1. In the same project window, choose **New Chat**. Use the displayed
   [local prompt link](https://cursor.com/docs/integrations/deeplinks)
   to prefill the message. Confirm the project and empty chat before
   sending. The link cannot select the workspace or guarantee a fresh chat.
2. If the link opens an existing chat or is plain text, paste the displayed
   message into the new chat. On the interactive CLI, start `agent` in a
   separate terminal in the same project with the setup from step 2 above.
   Paste the message as the first prompt.
3. Wait for the new chat to verify the assigned recipient, pending status,
   project and absence of a holder. Check the claim result in that chat.
   If startup hooks are still running, wait for initialization and retry.

## 4. Recover only if needed

Refresh the affected provider in this conversation when supported.
Recheck the tools. Reload only the affected IDE window or CLI session
if it still runs the old copy.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If tools are missing, inspect the EverOS MCP launch path and the Node.js
runtime seen by Cursor. For missing events inspect the active hook file,
permission settings and duplicate registration across plugin and project
scopes. Keep required trust reviews with the user and recheck after
changes. Continue with available tools if only automatic memory is
limited. Preserve progress if the client cannot load the plugin.
