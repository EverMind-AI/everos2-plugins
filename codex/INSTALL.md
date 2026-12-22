# EverOS 2.0 for Codex

## Check

Use the current Codex profile. Check **EverOS 2.0 Memory** in Plugins, or
use the local catalogue in a terminal with the same Codex home.

```sh
codex --disable remote_plugin plugin marketplace list --json
codex --disable remote_plugin plugin list --json
```

Check the source, installed revision, enabled state and the tools loaded
in this conversation. Compare the active files with the official
`codex/` package if both versions say `2.0.0-dev.0`. Keep the separate
`everos@everos` plugin, existing identities and user settings intact.
Leave disabled plugins disabled. If `everos2` points elsewhere, resolve
the source with the user before changing it. Check Node.js 20+.

## Install or update

Skip an up-to-date installation. Add the official marketplace only when
missing. To refresh an existing Git marketplace, use the second command
instead of the first. Then install the current copy.

```sh
# Missing marketplace
codex --disable remote_plugin plugin marketplace add https://github.com/EverMind-AI/everos2-plugins
# Existing official marketplace needing an update
codex --disable remote_plugin plugin marketplace upgrade everos2
# Missing or outdated plugin
codex --disable remote_plugin plugin add everos@everos2 --json
```

If this CLI is unavailable, use the same official repository and plugin
in the app's plugin manager where supported. Keep any pinned version.

## Load and verify

Check the active tool list for `everos_join` and call `everos_status`
with `{}`. Even `not_configured` proves the status tool responded.
Return to [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md)
as soon as the tools work. Identity verification, automatic capture and
automatic recall need separate evidence. Check the active plugin's hook
report and actual event results. Mark unobserved runs unverified. Only
claim a save after service confirmation. Do not write test memories.

## Recover

- If tools are missing after installation, verify the enabled plugin's
  `installedPath` and the Node.js runtime used by Codex. Reload the
  plugin if supported. In the verified installed directory, the read-only
  check below can distinguish an MCP launch failure from a stale session.
  It cannot establish which tools the current chat loaded.
- If Codex requires [hook review](https://developers.openai.com/codex/hooks/#plugin-bundled-hooks),
  give the user only the applicable instructions. **Desktop** uses
  **Settings → Hooks → EverOS 2.0 Memory**. **Interactive CLI** uses
  **/hooks → EverOS 2.0 Memory**. If the interface is unknown, label both
  options. Finding the CLI on disk does not identify the current interface.
  Never accept a required personal review, edit trust hashes, or override
  disabled hooks. Skip the prompt when trusted. If the host requires a
  reload, start a fresh conversation in the same project and recheck.
- Keep going with available tools when only automatic memory is limited.
  Preserve progress if the host blocks tool loading. Do not reinstall in
  a loop.

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"everos_status","arguments":{}}}' | node ./mcp.js
```
