# EverOS 2.0 for OpenCode

## 1. Check

Inspect the active [OpenCode plugin configuration](https://opencode.ai/docs/plugins/)
for the EverOS entry, any disabled filters, and duplicate project or
global registrations. Verify the checked-out source, revision, runtime
and the tools loaded by the running server. Compare the active files
with the official `opencode/` package when versions match. Keep user
settings, identities, pins and deliberate disablement. Check Node.js 20+.

## 2. Install or update

If missing, clone the official public plugin repository to an unused
directory.

```sh
git clone --depth 1 https://github.com/EverMind-AI/everos2-plugins ~/.everos2/plugins-repo
```

Append the local package to the active `opencode.json` plugin list once,
preserving other entries. The public repository exports the OpenCode
plugin from its root. For a standalone OpenCode package use its own
absolute directory as the file URL.

```json
{
  "plugin": ["file://{env:HOME}/.everos2/plugins-repo"]
}
```

Skip a current copy. For an outdated checkout, verify the official Git
remote, intended branch and clean working tree first. Run the following
only in the matching location. If other hosts share the checkout, use
an independent copy for OpenCode unless a shared update was requested.

```sh
git -C ~/.everos2/plugins-repo pull --ff-only
```

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `{}` in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`chat.message`, `experimental.chat.system.transform` and `session.idle`. Avoid test writes.

## 4. Recover only if needed

[Watched configuration changes](https://opencode.ai/docs/plugins/) reload
automatically. Check first. Restart only a stale server and protect other work.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Resolve the file URL inside the running host. Check package exports,
plugin load errors and permission settings. Avoid adding a second MCP
server for the same native tools. Leave mandatory trust decisions to the
user and recheck. Continue if only automatic memory is limited.
