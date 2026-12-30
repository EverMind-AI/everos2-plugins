# EverOS 2.0 for Codex

## 1. Check this profile

Use Node.js 20+. Check **EverOS 2.0 Memory** in Plugins or inspect the
local catalogue from the same Codex home. Verify the official source,
enabled state and installed version against
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
Respect pins and disabled plugins. Preserve `everos@everos`, existing
identities, settings and other assistants. Stop on a source conflict.

```sh
codex --disable remote_plugin plugin marketplace list --json
codex --disable remote_plugin plugin list --json
```

## 2. Install or update only as needed

Run only the applicable commands. If unavailable, use the app’s plugin
manager with the same official repository where supported.

```sh
# Missing marketplace
codex --disable remote_plugin plugin marketplace add https://github.com/EverMind-AI/everos2-plugins
# Existing official Git marketplace needing refresh
codex --disable remote_plugin plugin marketplace upgrade everos2
# Missing or older plugin
codex --disable remote_plugin plugin add everos@everos2 --json
```

Recheck `installedPath`. Older `2.0.0-dev.0` builds shared a version.
Compare the installed manifest and `mcp.js` with the official `codex/` package.
Preserve modified files. If an update fails, keep the existing data and
report the blocker. Never remove the marketplace or clear the profile.

## 3. Check this conversation

Look for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) here. Compare
`automation.loaded_version` with the intended release and `automation.disk_version`.
A legacy response without this evidence cannot establish the loaded revision.
If current, resume the original request in CONNECT.md. `not_configured`
means the tool works. Continue even if automatic memory still needs review.

For project onboarding, check for `everos_project_init` and
`everos_project_history` even before sign-in. They run in the original
conversation after authorization. Keep the same thread for folder review,
screening and upload. Account approval still belongs to the person in EverOS.
When a tool returns `awaiting_user_reply`, show the effect and one exact reply
in the person's language. End the turn. Repeat the unchanged call after
their reply. Each question expires after five minutes. The UserPromptSubmit
hook verifies the new turn. A tool argument cannot answer it.

### Accept a handoff in a new chat

After a notice, send `新对话接手`, `新会话接手` or `新对话接受`. For several
pending tasks, specify one with `新对话接手 task:<id>`. The desktop assistant
can create and show a new chat when the native tools and a matching local
project are available. The CLI uses a local App Server and `codex queue
--resume` (tested on 0.177.4). Run the displayed `codex resume <id>` command
in another terminal to view the chat if needed. The new chat needs access
to the same EverOS account and project. Temporary CLI options may not
carry over. Only the destination can accept this transfer.

## 4. If this chat needs attention

- If tools are missing or stale, check the enabled installation and Node.js
  path. Use the current client’s plugin refresh control when available,
  discover the tools again and repeat step 3 in this thread. If Codex needs
  [a new session](https://developers.openai.com/codex/plugins/), start
  one in the same project and recheck step 3. Never run a separate client
  or write an invitation file or script. Resume from status first.
- Only for a real [pending hook review](https://developers.openai.com/codex/hooks/#plugin-bundled-hooks),
  point the user to **Settings → Hooks → EverOS 2.0 Memory** on desktop or
  **/hooks → EverOS 2.0 Memory** in the interactive CLI. Give only the
  applicable path. If the interface is unknown, label both. A CLI binary
  on disk cannot identify the current interface. Never approve for the user
  or edit trust hashes. After review, resume the original chat and recheck.
