# EverOS 2.0 for DeepSeek Harness

## Check

Identify the running DSH profile first. The examples use `tui`. For
the web profile replace `tui` with `web` throughout. Inspect the active
profile's dependencies and Cordis bundle. Check the repository URL,
installed revision, enabled state and active tools. Compare the installed
files with the official `dsh/` package if versions match. Preserve
identities, settings, disabled integrations and pins. Check Node.js 20+.

## Install or update

Skip a current copy. For a missing package, add the public repository
to this profile.

```sh
dsh plugin --profile tui add https://github.com/EverMind-AI/everos2-plugins
```

For an older official Git install, check that this version of
[DSH's plugin command](https://dsh.hicyou.com/en/docs/user-guide/plugins)
forwards [pnpm updates](https://pnpm.io/cli/update). Update only the
installed package in the same profile and verify its resolved revision.

```sh
dsh plugin --profile tui update everos2-plugins
```

For a standalone directory, refresh the existing official `dsh/`
package in place without adding a second copy.

## Load and verify

Reload the selected profile if its active revision is stale. Confirm
the native tool registry includes `everos_join` and call
`everos_status` with `{}`. A `not_configured` result confirms the tool
is running. Return to [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Verify identity, automatic recall and capture independently. Check
`agent/pre-step`, `session/event` and `session/flush` results. Mark
absent evidence unverified. Confirm saves using service results without
test writes.

## Recover

Check the selected profile's startup diagnostics. The public repository
declares `dsh/cordis.root.patch.yml` in its package manifest. The
standalone directory uses `cordis.patch.yml`. Resolve the package root
and avoid duplicate bundles. Leave mandatory permission or trust
reviews to the user and recheck. Continue if only automatic memory
is limited.
