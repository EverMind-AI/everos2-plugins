# EverOS 2.0 for Claude Code

## Check

Use the current Claude Code profile. Inspect the marketplace source,
installation scope, enabled state and version. Check the active chat's
tool list separately. Compare installed files with the official
`claude-code/` package if versions match but revisions differ.

```sh
claude plugin marketplace list --json
claude plugin list --json
```

Keep existing settings, identities and other plugins. Stop on conflicting
sources. Respect intentional disablement, managed policies and pins.
Check that the host can run Node.js 20+.

## Install or update

For a fresh installation, add the official marketplace only if missing.

```sh
claude plugin marketplace add EverMind-AI/everos2-plugins
claude plugin install everos@everos2 --scope user
```

Skip current installs. For an older copy from that marketplace, refresh
and update in the **existing** scope. Replace `user` with the actual
scope when necessary.

```sh
claude plugin marketplace update everos2
claude plugin update everos@everos2 --scope user
```

## Load and verify

Use [Claude Code's plugin controls](https://code.claude.com/docs/en/plugins/install)
to reload changes. If required, ask the user to run `/reload-plugins`
in this conversation. Verify the loaded revision, check that
`everos_join` is listed and call `everos_status` with `{}`.
`not_configured` is a working tool. Continue with
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Check identity, automatic recall and capture independently. Look for
actual prompt and stop event results. Without execution evidence say
unverified. Confirm writes from service results, never by adding test data.

## Recover

- If an unchanged development version masked an update, compare the
  enabled copy with the refreshed source. Only for a confirmed stale,
  unmodified copy with the replacement ready, use
  `claude plugin uninstall everos@everos2 --scope user --keep-data`
  followed by the install command in that same scope. Reload once.
- Check `/plugin` for load errors and `/mcp` for the EverOS server.
  Check `/hooks` for missing or disabled handlers. Leave mandatory trust
  and permission decisions to the user, then recheck. If only automatic
  memory is limited, continue with the available tools.
- Preserve progress on host errors. Restart only if the active client
  cannot load the updated plugin in this conversation.
