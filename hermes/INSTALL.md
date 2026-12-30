# EverOS 2.0 for Hermes Agent

## 1. Check

Use the running profile's `HERMES_HOME`. Inspect `hermes plugins list`,
the installed `everos` source and version, and the currently loaded
[memory provider](https://hermesagent.com/docs/user-guide/features/memory-providers).
Compare the active files with the official `hermes/` package if versions
match. Keep user profiles, identities and settings intact. Respect
disabled providers and pins. Hermes can select one external memory
provider at a time. Get the user's choice before replacing another.

## 2. Install or update

Skip a current installation. Install the official Python provider
when missing.

```sh
hermes plugins install EverMind-AI/everos2-plugins/hermes --enable
```

For an older installation with that verified source, use the named
update where supported.

```sh
hermes plugins update everos
```

For a trusted local checkout, use
`hermes plugins install "file:///absolute/path/to/everos2-plugins#hermes" --enable`.
For a manual installation, refresh the existing provider directory
from the official `hermes/` package, preserving local changes.

Check the active profile's `config.yaml`. Set `memory.provider` to
`everos` only if available for this request. Merge this setting without
replacing other options.

```yaml
memory:
  provider: everos
```

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`prefetch` and `sync_turn`. Avoid test writes.

### Accept a handoff in a fresh Hermes chat

In a connected project chat, send `新会话接手`, `新对话接手` or
`新对话接受`. With multiple pending transfers, specify one, for example
`新会话接手 task:t1`. The provider checks your project and the pending
assignment. It leaves the task unclaimed and supplies a short prompt
containing only verified IDs and fixed instructions.

1. Copy that prompt before switching. Stay in the same account and project.
2. Run [`/new`](https://hermesagent.com/docs/reference/slash-commands)
   alone. Text after the command sets the title. Confirm the switch.
3. Paste the prompt as the first message. Check that the new chat reports a
   successful claim before editing. To cancel, skip sending the prompt.

[Hermes plugin message injection](https://hermesagent.com/docs/user-guide/features/plugins)
cannot open and select a fresh visible local conversation. The user performs
the switch. A resumed conversation, an unavailable provider, or missing
assignment details can prevent verification. Check the project and task on
the board. If you prefer the original chat, explicitly say `就在这里接手`.
Never force a claim or reuse a previous holder's session.

## 4. Recover only if needed

Check the active provider. If needed, use supported refresh controls
or restart only the affected Hermes session. Preserve existing progress.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If the plugin is installed but inactive, check the selected profile,
provider selection, plugin load errors and tool filters. Leave any
required trust review to the user. After repair, recheck the running
provider. Continue with the available tools when only automatic memory
is limited.
