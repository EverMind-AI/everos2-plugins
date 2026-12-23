# EverOS 2.0 for Antigravity

## 1. Check

Inspect `agy plugin list --json` for the current profile. Check the
source, loaded revision, enabled state and counts of hooks and MCP
servers. Compare files against the official `antigravity/` directory if
the displayed version has not changed. Preserve identities, settings,
pins and disabled plugins. Check that the host can launch Node.js 22+
(or Node.js 20 with `sqlite3` CLI or `python3` available on `PATH`).

## 2. Install or update

Skip a current installation. Install the official subdirectory when
missing.

```sh
agy plugin install https://github.com/EverMind-AI/everos2-plugins/tree/main/antigravity
```

Use the installed version's [plugin controls](https://antigravity.google/docs/plugins/)
to refresh an older copy from that source. Check `agy plugin --help`
for available actions. For builds requiring a local source, validate the
official `antigravity/` package with `agy plugin validate --strict`
from inside it when supported and install that directory using
`agy plugin install <absolute-directory>`. Preserve the current copy
if replacement would discard local changes.

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `{}` in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`PreInvocation` and `Stop`. Avoid test writes.

## 4. Recover only if needed

Use a refresh supported by this profile only if the live plugin is stale.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Check the installation root for `plugin.json`, `mcp_config.json`,
`hooks.json` and the `hooks/node.sh` launcher. If the CLI reports a
permission requirement, have the user review the EverOS entry in the
plugin manager and recheck. Do not bypass mandatory trust or re-enable
a disabled integration. Keep working with available tools when only
automatic memory is limited.
