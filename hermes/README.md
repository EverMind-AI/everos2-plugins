# EverOS 2.0 Plugin for Hermes Agent

Zero-dependency Python `MemoryProvider` plugin that connects [Hermes Agent](https://github.com/NousResearch/hermes-agent) to an **EverOS 2.0** team & personal memory engine via `~/.config/everos2/client.json`.

## Features

- **Connect in chat.** Ask Hermes to connect to EverOS, or give it one invitation.
  The assistant checks the saved connection automatically. If needed, open
  the private link and review the invitation and memory options yourself.
  See the [agent guide](../CONNECT.md). If approval is required, wait for
  the original request. A personal code from Agent tools can restore a lost
  connection without signing in as a new person.
- **Automatic recall (`prefetch`)**: Searches EverOS 2.0 before every non-trivial turn and injects `<everos_memory>` (with fence neutralization and invite-code leak protection).
- **Automatic capture (`sync_turn`) & sealing (`on_pre_compress`, `on_session_end`, `shutdown`)**: Opens the session with git remote + workspace path anchors, uploads completed turns including OpenAI-format tool calls/results (redacting any `evr-inv-...` codes), and seals the session on compaction/exit.
- **Search settings**. Both prefetch and `everos_memory_search` use `tier` (light, medium, heavy, default medium) and `track` (chat, work, default work) from [plugin preferences](../README.md). Manual calls can override either setting without changing project scope.
- **Explicit tools**: full consolidated `everos_*` native toolset (`everos_join`, `everos_status`, `everos_project_init`, `everos_connector`, `everos_memory_search`, `everos_memory_audit`, `everos_memory_correct`, `everos_memory_purge`, `everos_memory_rule`, `everos_read`, `everos_project_context`, `everos_board`, `everos_current`, `everos_decide`, `everos_push`, `everos_wiki_create`, `everos_task`, `everos_task_handoff`, `everos_task_deliver`).
- **Registered skills**: `everos-manage`, `project-memory`, `handoff`, and `import-history`.

## Install

Ask **“Connect me to EverOS2.0”** or share one invitation privately. An
enabled provider can check `everos_status` before installing anything.
If Hermes already has another memory provider, ask before replacing it.
For a disabled EverOS provider, review the setting instead of reinstalling.
Use one of these commands only after choosing the source and allowing
the installation.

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

Start a new Hermes session if the tools have not loaded yet. Reuse the
original invitation or continue with a working connection. If the service
changes, review both destinations on your own screen. A new connection
starts in Hermes only. After verifying it, you can make it the shared default.

If an older service opens a page only reachable on the remote assistant's
computer, open **Join** on that service in your own browser and use the
invitation there. After any required approval, get a personal connection
code from **Agent tools** on the same account. Enter only that code when
`python3 client.py --stdin` prompts you. Reusing the invitation would
open the same unreachable page. To preserve another connection, use
`/everos:profile add here` with the personal code after checking both targets.

## Session controls

Use these native slash commands in the Hermes input menu. They are user commands,
not model-callable memory tools. Each command requires the host's current session ID.

| Command | Behavior |
| --- | --- |
| `/everos:off` | Stops this session's recall, capture, sealing, consolidation and memory tools. Already uploaded messages remain. An already-started request is drained and an existing uploaded session is sealed before acknowledgement; its recall result is discarded. |
| `/everos:on` | Resumes from the next user message. Messages from the off period are skipped. |
| `/everos:personal` | Locks an unbound or already-personal session to personal memory, without enabling upload or backfilling. Refuses a session already bound to a project. Project/team tools are disabled. |
| `/everos:profile list` | Review saved identities without showing keys. Use `here NAME` only for Hermes, `default NAME` for the default, `add here` followed by a personal connection code or invitation from the requested service for separate access (`add here connect` uses the configured sign-in website), `remove NAME` to review removal or `cancel` to cancel the request. Only the user may choose. |
| `/everos:status` | Shows whether connection credentials are configured, upload state and the locally confirmed destination without a network request. |
| `/everos:sync [project name or id]` | Enables upload and syncs eligible history for the current connection. This can include messages from when memory was off. Use `--personal` for personal memory. Existing session bindings cannot move. |

Controls persist across provider instances and restarts in `hermes-session-state/`
beside the EverOS client config. Missing or unreadable state is handled conservatively:
a missing session ID is rejected; damaged state blocks activity until an explicit
`off` or `on` resets it. No other session's setting changes.

After switching identities, sync stops at the switch. If the time of a message is unknown it cannot be included across that boundary.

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
