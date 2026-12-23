# EverOS 2.0 for DeepSeek Harness

## 1. Check

Identify the running DSH profile first. The examples use `tui`. For
the web profile replace `tui` with `web` throughout. Inspect the active
profile's dependencies and Cordis bundle. Check the repository URL,
installed revision, enabled state and active tools. Compare the installed
files with the official `dsh/` package if versions match. Preserve
identities, settings, disabled integrations and pins. Check Node.js 20+.

## 2. Install or update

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

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `{}` in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`agent/pre-step`, `session/event` and `session/flush`. Avoid test writes.

## 4. Recover only if needed

Refresh only the stale profile with a supported control. Keep other profiles running.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Check the selected profile's startup diagnostics. The public repository
declares `dsh/cordis.root.patch.yml` in its package manifest. The
standalone directory uses `cordis.patch.yml`. Resolve the package root
and avoid duplicate bundles. Leave mandatory permission or trust
reviews to the user and recheck. Continue if only automatic memory
is limited.
