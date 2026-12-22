# EverOS 2.0 for Cursor

## Check

Identify Cursor IDE or the interactive CLI from the running host. Check
the enabled plugin and active project settings for an existing EverOS
provider. Inspect source, version and the files loaded in this chat.
Compare with the official `cursor/` package if the version is unchanged.
Keep identities, user settings and other plugins. Respect pins, disabled
integrations and project policies. Check Node.js 20+.

## Install or update

**IDE.** Skip a current copy. For a missing plugin, use `/add-plugin`
with `https://github.com/EverMind-AI/everos2-plugins`. Select EverOS
from that repository. Refresh an older copy through the installed
plugin's update control where available. If the import still points at
an older revision, report the stale copy and preserve user settings.

**Interactive CLI.** Check whether the current client runs native
plugin hooks. A previously tested CLI build (`2026.12.10-bbb5732`)
loaded via `--plugin-dir` without running capture hooks. If necessary
and the user authorizes a project installation, merge the official
`cursor/` package into the project's `.cursor/` directory. Refresh only
the EverOS files when updating. Preserve unrelated configuration.

- Merge `hooks/hooks.json` into `.cursor/hooks.json`. Keep the complete
  package, including `hooks/`, `mcp.js`, `mcp.json`, `join.html`,
  `commands/` and `skills/`.
- Set the EverOS MCP server's first argument to the absolute
  `.cursor/hooks/node.sh` path. Start interactive `agent` with
  `CURSOR_PLUGIN_ROOT` set to that absolute `.cursor` directory.

## Load and verify

Reload the affected window or CLI session only if needed. Verify the
active source and tool list. Check for `everos_join` and call
`everos_status` with `{}`. A `not_configured` reply confirms tool
availability. Resume [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Check identity separately from automatic recall and capture. Verify
prompt and stop events independently from MCP. Mark missing evidence
unverified. Confirm saves from service results without test writes.

## Recover

If tools are missing, inspect the EverOS MCP launch path and the Node.js
runtime seen by Cursor. For missing events inspect the active hook file,
permission settings and duplicate registration across plugin and project
scopes. Keep required trust reviews with the user and recheck after
changes. Continue with available tools if only automatic memory is
limited. Preserve progress if the client cannot load the plugin.
