# EverOS 2.0 for Hermes Agent

## Check

Use the running profile's `HERMES_HOME`. Inspect `hermes plugins list`,
the installed `everos` source and version, and the currently loaded
[memory provider](https://hermesagent.com/docs/user-guide/features/memory-providers).
Compare the active files with the official `hermes/` package if versions
match. Keep user profiles, identities and settings intact. Respect
disabled providers and pins. Hermes can select one external memory
provider at a time. Get the user's choice before replacing another.

## Install or update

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

## Load and verify

Reload the provider if needed. If this runtime requires a restart,
preserve progress and restart only the affected Hermes session.
Verify the active provider and revision. Check for `everos_join`, then
call `everos_status` with `{}`. Even `not_configured` confirms a tool
response. Continue with [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Check identity, automatic recall (`prefetch`) and capture (`sync_turn`)
independently. Mark missing execution evidence unverified. Require
service confirmation for saves without writing test memories.

## Recover

If the plugin is installed but inactive, check the selected profile,
provider selection, plugin load errors and tool filters. Leave any
required trust review to the user. After repair, recheck the running
provider. Continue with the available tools when only automatic memory
is limited.
