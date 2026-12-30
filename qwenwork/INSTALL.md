# EverOS 2.0 for QwenWork Desktop (macOS)

## 1. Check

Use Node.js 22 or later (or Node.js 20 with `sqlite3` CLI or `python3` available
on `PATH` for local session database inspection). Use the root of the trusted
[plugin repository](https://github.com/EverMind-AI/everos2-plugins) or a bundle
containing `scripts/install.mjs` and `qwenwork/`.
Run these commands for the current QwenWork user.

```sh
node scripts/install.mjs check --hosts qwenwork
```

Check the active EverOS connector separately. Preserve user settings,
disabled hooks and version pins. A successful check verifies the local
runtime and hook registration. QwenWork controls which tools are enabled.

## 2. Install or update

Run just the applicable command, then repeat the check above.

```sh
# Missing
node scripts/install.mjs install --hosts qwenwork
# Older managed installation
node scripts/install.mjs update --hosts qwenwork
```

If the EverOS tools are missing, use QwenWork’s custom connector import
to load the file reported in `hosts.qwenwork.connector` (normally
`~/.qwenworkcn/everos-runtime/mcp.json`). Use the existing connector when
it points to the current runtime. If the user must perform the import,
show them the file path and ask them to select it. Never request a key
or the file contents in chat.

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
the registered command hooks. Avoid test writes.

### Accept a handoff in a new desktop task

When a pending handoff appears during other work, send `新对话接手`,
`新会话接手` or `新对话接受` on its own. For several tasks, specify the ID,
for example `新会话接手 task:t1`. The original task checks the assignment
and returns a single line to copy. It leaves the task unclaimed.

Use [New task](https://docs.qwenwork.ai/zh/desktop/settings) (default
**⌘N** on macOS). Confirm the same account, [project and working
folder](https://docs.qwenwork.ai/zh/desktop/projects-and-tasks), then
send the copied line as the first message. The new task checks the
project, recipient, pending status and absence of a holder again before
claiming with its own session. Verify the result on the EverOS board.

The published [hook contract](https://docs.qwenwork.ai/zh/desktop/hooks)
does not document opening a visible local task with a prompt or guarantee
display of submit-hook output. If no line appears, open a new task in
that project, select the handoff skill and ask it to verify the task ID,
recipient, pending status and holder before accepting. Keep the original
task open until you confirm the result.

## 4. Recover only if needed

After a change, preserve progress and restart QwenWork only if needed.
Check the active connector before asking for another import.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If hooks run but tools are missing, check the custom connector before
reinstalling. If tools work but hooks do not run, review QwenWork’s hook
settings and headless fast mode. Respect intentional restrictions and
continue with available tools. Recheck after any user-approved change.
