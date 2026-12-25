# EverOS 2.0 for QwenWork Desktop (macOS)

## 1. Check

Use Node.js 22 or later (or Node.js 20 with `sqlite3` CLI or `python3` available
on `PATH` for local session database inspection). Use the root of the trusted
[plugin repository](https://github.com/EverMind-AI/everos2-plugins) or a bundle
containing `scripts/install.mjs` and `qwenwork/`.
Run these commands for the current QwenWork user.

```sh
node scripts/install.mjs check --hosts qwenwork
```

Check the active EverOS connector separately. Preserve user settings,
disabled hooks and version pins. A successful check verifies the local
runtime and hook registration. QwenWork controls which tools are enabled.

## 2. Install or update

Run just the applicable command, then repeat the check above.

```sh
# Missing
node scripts/install.mjs install --hosts qwenwork
# Older managed installation
node scripts/install.mjs update --hosts qwenwork
```

If the EverOS tools are missing, use QwenWork’s custom connector import
to load the file reported in `hosts.qwenwork.connector` (normally
`~/.qwenworkcn/everos-runtime/mcp.json`). Use the existing connector when
it points to the current runtime. If the user must perform the import,
show them the file path and ask them to select it. Never request a key
or the file contents in chat.

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `{}` in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
the registered command hooks. Avoid test writes.

## 4. Recover only if needed

After a change, preserve progress and restart QwenWork only if needed.
Check the active connector before asking for another import.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If hooks run but tools are missing, check the custom connector before
reinstalling. If tools work but hooks do not run, review QwenWork’s hook
settings and headless fast mode. Respect intentional restrictions and
continue with available tools. Recheck after any user-approved change.
