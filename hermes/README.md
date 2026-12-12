# EverOS 2.0 Plugin for Hermes Agent

Zero-dependency Python `MemoryProvider` plugin that connects [Hermes Agent](https://github.com/NousResearch/hermes-agent) to an **EverOS 2.0** team & personal memory engine via `~/.config/everos2/client.json`.

## Features

- **In-chat onboarding (`everos_join`)**: Paste an invite code (`evr-inv-...`) or full invitation inside Hermes; the agent calls `everos_join` to redeem credentials and write `~/.config/everos2/client.json` (`0600`) without returning the secret key to the model.
- **Automatic recall (`prefetch`)**: Searches EverOS 2.0 before every non-trivial turn and injects `<everos_memory>` (with fence neutralization and invite-code leak protection).
- **Automatic capture (`sync_turn`) & sealing (`on_pre_compress`, `on_session_end`, `shutdown`)**: Opens the session with git remote + workspace path anchors, uploads completed turns including OpenAI-format tool calls/results (redacting any `evr-inv-...` codes), and seals the session on compaction/exit.
- **Explicit tools**: `everos_join`, `everos_status`, `everos_memory_search`, `everos_project_context`, `everos_read`.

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
