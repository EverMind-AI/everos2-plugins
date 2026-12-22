# EverOS 2.0 for WorkBuddy AI Desktop (macOS)

## Check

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

## Install or update

Run just the applicable command, then repeat the check above.

```sh
# Missing
node scripts/install.mjs install --hosts workbuddy
# Older managed installation
node scripts/install.mjs update --hosts workbuddy
```

The installer registers the EverOS tools in `mcp.json` and command hooks
in `settings.json` under the WorkBuddy configuration directory (normally
`~/.workbuddy-ai/`). Restart WorkBuddy after a change.

## Load and verify

Verify that `everos_join` is available and call `everos_status` with `{}`.
If it returns `not_configured`, the tools are ready for first use. Continue
the original request in [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Check automatic recall and capture separately after a normal project turn.
Report unobserved events as unverified. Do not create a test memory.

## Recover

If an existing EverOS connector is unmanaged, keep it. Check which connector
is active before suggesting a change. If tools work but automatic memory
does not, check the EverOS command hooks, the active Node.js path and any
required WorkBuddy approval. Explain any action the user must take, then
verify again. Preserve their identity and resume the original task.
