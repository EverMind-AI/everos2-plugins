# EverOS 2.0 for WorkBuddy AI Desktop (macOS)

## 1. Check

Use Node.js 20 or later. Use the root of the trusted
[plugin repository](https://github.com/EverMind-AI/everos2-plugins) or a bundle
containing `scripts/install.mjs` and `workbuddy/`.
Run the commands for the user in the same
environment as WorkBuddy, including any `WORKBUDDY_CONFIG_DIR` override.

```sh
node scripts/install.mjs check --hosts workbuddy
```

Keep a working, current installation. Respect disabled hooks, pinned versions
and manually configured connectors. Check the reported error before changing
anything. Never print the contents of a configuration file.

## 2. Install or update

Run just the applicable command, then repeat the check above.

```sh
# Missing
node scripts/install.mjs install --hosts workbuddy
# Older managed installation
node scripts/install.mjs update --hosts workbuddy
```

The installer registers the EverOS tools in `mcp.json` and command hooks
in `settings.json` under the WorkBuddy configuration directory (normally
`~/.workbuddy-ai/`).

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
the registered command hooks. Avoid test writes.

### Accept a handoff in a separate local task

After a pending handoff appears, send `新对话接手`, `新会话接手` or
`新对话接受` in the current task. For multiple handoffs, specify the task
as in `新对话接手 task:t1`. The hook stops this turn and gives you a
copyable first message containing the verified project and task IDs.

In [新建任务](https://www.workbuddy.cn/docs/workbuddy/Create-Task), open
**选择分组**, choose the same local project folder and send only that
message as the first turn. Keep the same EverOS account. An unselected
folder can put the task in a different directory. A [conversation
branch](https://www.workbuddy.cn/docs/workbuddy/Conversation) carries
earlier context. WorkBuddy's [signed sharing
protocol](https://open.workbuddy.cn/docs/third-party-app) can overwrite a
draft and cannot guarantee a fresh task in that folder.

The new task checks the project, recipient, pending status and holder
before claiming with its own session. If the check fails, verify the
folder, account and current assignment on the board. The original task
does not claim the handoff.

## 4. Recover only if needed

After a change, preserve progress and restart WorkBuddy only if needed.
Skip the restart for an unchanged, working installation.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If an existing EverOS connector is unmanaged, keep it. Check which connector
is active before suggesting a change. If tools work but automatic memory
does not, check the EverOS command hooks, the active Node.js path and any
required WorkBuddy approval. Explain any action the user must take, then
verify again. Preserve their identity and resume the original task.
