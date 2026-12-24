# EverOS 2.0 Plugin for Hermes Agent

Zero-dependency Python `MemoryProvider` plugin that connects [Hermes Agent](https://github.com/NousResearch/hermes-agent) to an **EverOS 2.0** team & personal memory engine via `~/.config/everos2/client.json`.

## Features

- **Connect in chat.** Ask Hermes to connect to EverOS or give it an
  invitation privately. Hermes checks existing access first. Use the
  [agent guide](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md)
  to continue with the original request, including after a pending approval.
  Once a request is pending, Hermes stops waiting. It checks the original
  request when a session starts or resumes, you ask for progress, or you
  try to use that project. You can keep working without signing in again
  or resubmitting. A pending request grants no project access.
- **Automatic recall** uses `prefetch` to bring relevant EverOS memory into
  eligible turns. Controls and the verified conversation scope apply.
- **Automatic capture** uses `sync_turn` for eligible completed turns and
  their tool calls. The original project and identity stay fixed. Changing
  profiles does not move earlier conversations. Memory outside projects
  follows the active credential's setting. Joining never imports history.
- **Search settings**. Both prefetch and `everos_memory_search` use `tier` (light, medium, heavy, default medium) and `track` (chat, work, default work) from [plugin preferences](https://github.com/EverMind-AI/everos2-plugins/blob/main/README.md). Manual calls can override either setting without changing project scope.
- **Explicit tools** include `everos_join`, `everos_status`, `everos_recording_settings`, `everos_session_project`, `everos_project_init`, `everos_connector`, `everos_memory_search`, `everos_memory_audit`, `everos_memory_correct`, `everos_memory_purge`, `everos_memory_rule`, `everos_read`, `everos_project_context`, `everos_board`, `everos_current`, `everos_decide`, `everos_push`, `everos_wiki_create`, `everos_task`, `everos_task_handoff` and `everos_task_deliver`.
- **Registered skills**: `everos-manage`, `project-memory`, `handoff`, and `import-history`.

## Install

See [Install or update Hermes](INSTALL.md) for provider selection,
upgrades and loading checks. Verify identity, capture and recall
separately. Preserve settings and the original request on a reload.
`everos_status` reports `observed_in_session` only after a confirmed automatic
write or memory returned to Hermes, separately for each operation. A fresh
provider starts with `not_verified`. A paused conversation reports `paused`.

## Working across projects

Ask Hermes to read another project by name. It checks access and keeps
the current conversation in its original project. For a fresh, unsaved
conversation with no project, ask to record future turns in a specific
project. Hermes checks write access and recording settings first. This
leaves the directory and past messages untouched. To move work from an
already assigned conversation, start a new one in the other project.
Review historical conversations separately before importing any.

## Session controls

Use these optional commands in the Hermes input menu. Only the user can run
them. Each command requires the current Hermes session ID.

| Command | Behavior |
| --- | --- |
| `/everos:off` | Stops this session's automatic recall, capture, sealing, and consolidation (explicit tools remain available within session scope). Already uploaded messages remain. An already-started request is drained and an existing uploaded session is sealed before acknowledgement; its recall result is discarded. |
| `/everos:on` | Resumes from the next user message. Messages from the off period are skipped. |
| `/everos:personal` | Locks an unbound or already-personal session to personal memory, without enabling upload or backfilling. Refuses a session already bound to a project. Project/team tools are disabled. |
| `/everos:profile list` | Review saved identities without showing keys. Use `here NAME` only for Hermes, `default NAME` for the default, `add here` followed by a personal connection code or invitation from the requested service for separate access (`add here connect` uses the configured sign-in website), `remove NAME` to review removal or `cancel` to cancel the request. Only the user may choose. |
| `/everos:status` | Checks identity, original applications and recording settings. A paused session can report its pause locally. |
| `/everos:sync <project name or id>` | Shows three choices. Assign an eligible conversation from now on, review history for import, or cancel. Showing these choices sends no messages and changes no settings. |
| `/everos:sync` or `/everos:sync --personal` | Explicitly enables upload and syncs eligible local history for the current identity. This can include messages from when memory was off. Use `--personal` for personal memory. Existing session bindings cannot move. |

Controls persist across provider instances and restarts in `hermes-session-state/`
beside the EverOS client config. Missing or unreadable state is handled conservatively:
a missing session ID is rejected; damaged state blocks activity until an explicit
`off` or `on` resets it. No other session's setting changes.

Switching service or identity pauses the old conversation. Switch back to
resume it, or start a new conversation. Messages from the gap stay local.
Rotating a key for the same verified identity and target preserves the
conversation. A message with unknown time cannot cross a switch.

Sync reads Hermes' own `SessionDB` history. It excludes control-command turns,
compaction summaries, injected recall, and credential-bearing messages. Native
message IDs and timestamps, plus a durable upload ledger, make repeated syncs
idempotent. Its first sync also reads the engine's original session messages to
preserve pre-upgrade upload IDs and timestamps; identical repeated messages are
matched one occurrence at a time. A failed or interrupted sync reports failure
and may have uploaded part of the history; retrying preserves confirmed writes.

This integration uses Hermes' `register_command` session context and
`SessionDB.get_messages_as_conversation(..., include_row_ids=True)` APIs. Automatic
resume requires native message timestamps; if a host omits them after `on`, it
skips automatic capture until explicit sync rather than guessing a history boundary.
While a turn is running, privacy-changing commands wait in the host's normal
command queue until that turn and any compression finish. They then apply to
the current session; an `off` reply confirms the pause is active. Only `status`
can dispatch during a turn. State and request locks use POSIX file locking
(macOS/Linux).

Compression continuations inherit upload, personal/project destination and resume
boundaries, including when Hermes restores the child in a new process. They keep
their own engine session and upload ledger. Ordinary session switches and explicit
branch/reset/delegate forks keep independent settings.
