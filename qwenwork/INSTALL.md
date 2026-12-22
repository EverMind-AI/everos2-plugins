# EverOS 2.0 for QwenWork Desktop (macOS)

## Check

Use Node.js 20 or later. Work in the trusted EverOS plugin bundle directory
containing `scripts/install.mjs` and `qwenwork/`. In an EverOS source checkout
this is `clients/plugins/`. Run these commands for the current QwenWork user.

```sh
node scripts/install.mjs check --hosts qwenwork
```

Check the active EverOS connector separately. Preserve user settings,
disabled hooks and version pins. A successful check verifies the local
runtime and hook registration. QwenWork controls which tools are enabled.

## Install or update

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
or the file contents in chat. Restart QwenWork after a change.

## Load and verify

Verify that `everos_join` is available and call `everos_status` with `{}`.
A `not_configured` result means the tools are ready for first use. Resume
the original request in [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Verify automatic recall and capture separately after a normal project turn.
Report unobserved events as unverified. Do not create a test memory.

## Recover

If hooks run but tools are missing, check the custom connector before
reinstalling. If tools work but hooks do not run, review QwenWork’s hook
settings and headless fast mode. Respect intentional restrictions and
continue with available tools. Recheck after any user-approved change.
