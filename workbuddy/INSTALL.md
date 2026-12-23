# EverOS 2.0 for WorkBuddy AI Desktop (macOS)

## 1. Check

Use Node.js 20 or later. Work in the trusted EverOS plugin bundle directory
containing `scripts/install.mjs` and `workbuddy/`. In an EverOS source checkout
this is `clients/plugins/`. Run the commands for the user in the same
environment as WorkBuddy, including any `WORKBUDDY_CONFIG_DIR` override.

```sh
node scripts/install.mjs check --hosts workbuddy
```

Keep a working, current installation. Respect disabled hooks, pinned versions
and manually configured connectors. Check the reported error before changing
anything. Never print the contents of a configuration file.

## 2. Install or update

Run just the applicable command, then repeat the check above.

```sh
# Missing
node scripts/install.mjs install --hosts workbuddy
# Older managed installation
node scripts/install.mjs update --hosts workbuddy
```

The installer registers the EverOS tools in `mcp.json` and command hooks
in `settings.json` under the WorkBuddy configuration directory (normally
`~/.workbuddy-ai/`).

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `{}` in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
the registered command hooks. Avoid test writes.

## 4. Recover only if needed

After a change, preserve progress and restart WorkBuddy only if needed.
Skip the restart for an unchanged, working installation.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

If an existing EverOS connector is unmanaged, keep it. Check which connector
is active before suggesting a change. If tools work but automatic memory
does not, check the EverOS command hooks, the active Node.js path and any
required WorkBuddy approval. Explain any action the user must take, then
verify again. Preserve their identity and resume the original task.
