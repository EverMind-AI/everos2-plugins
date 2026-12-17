# EverOS 2.0 Plugin for Hermes Agent

Zero-dependency Python `MemoryProvider` plugin that connects [Hermes Agent](https://github.com/NousResearch/hermes-agent) to an **EverOS 2.0** team & personal memory engine via `~/.config/everos2/client.json`.

## Features

- **In-chat onboarding (`everos_join`)**: Paste an invite code (`evr-inv-...`) or full invitation inside Hermes; the agent calls `everos_join` to redeem credentials and write `~/.config/everos2/client.json` (`0600`) without returning the secret key to the model.
- **Automatic recall (`prefetch`)**: Searches EverOS 2.0 before every non-trivial turn and injects `<everos_memory>` (with fence neutralization and invite-code leak protection).
- **Automatic capture (`sync_turn`) & sealing (`on_pre_compress`, `on_session_end`, `shutdown`)**: Opens the session with git remote + workspace path anchors, uploads completed turns including OpenAI-format tool calls/results (redacting any `evr-inv-...` codes), and seals the session on compaction/exit.
- **Search settings**. Both prefetch and `everos_memory_search` use `tier` (light, medium, heavy, default medium) and `track` (chat, work, default work) from [plugin preferences](../README.md). Manual calls can override either setting without changing project scope.
- **Explicit tools**: full consolidated `everos_*` native toolset (`everos_join`, `everos_status`, `everos_project_init`, `everos_connector`, `everos_memory_search`, `everos_memory_audit`, `everos_memory_correct`, `everos_memory_purge`, `everos_memory_rule`, `everos_read`, `everos_project_context`, `everos_board`, `everos_current`, `everos_decide`, `everos_push`, `everos_wiki_create`, `everos_task`, `everos_task_handoff`, `everos_task_deliver`).
- **Registered skills**: `everos-manage`, `project-memory`, `handoff`, and `import-history`.

## Install

```bash
# From the public GitHub plugins repository:
hermes plugins install EverMind-AI/everos2-plugins/hermes --enable
# Or from a local checkout of EverMind-AI/everos2-plugins:
hermes plugins install "file:///path/to/everos2-plugins#hermes" --enable
```

Or copy this directory into `$HERMES_HOME/plugins/everos/`, then enable it in `$HERMES_HOME/config.yaml`:

```yaml
memory:
  provider: everos
```

Start a new Hermes session and paste your EverOS invite code (`evr-inv-...`) so Hermes calls `everos_join`.

## Session controls

Use these native slash commands in the Hermes input menu. They are user commands,
not model-callable memory tools. Each command requires the host's current session ID.

| Command | Behavior |
| --- | --- |
| `/everos:off` | Stops this session's recall, capture, sealing, consolidation and memory tools. Already uploaded messages remain. An already-started request is drained and an existing uploaded session is sealed before acknowledgement; its recall result is discarded. |
| `/everos:on` | Resumes from the next user message. Messages from the off period are skipped. |
| `/everos:personal` | Locks an unbound or already-personal session to personal memory, without enabling upload or backfilling. Refuses a session already bound to a project. Project/team tools are disabled. |
| `/everos:status` | Shows whether connection credentials are configured, upload state and the locally confirmed destination without a network request. |
| `/everos:sync [project name or id]` | Explicitly enables upload and syncs the full local Hermes conversation, including messages from the off period and history retained across compaction. Use `--personal` for personal space. Existing session bindings cannot move. |

Controls persist across provider instances and restarts in `hermes-session-state/`
beside the EverOS client config. Missing or unreadable state is handled conservatively:
a missing session ID is rejected; damaged state blocks activity until an explicit
`off` or `on` resets it. No other session's setting changes.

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
