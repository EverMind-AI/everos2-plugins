# EverOS 2.0 for Pi

## Check

Use `pi list` to inspect the configured package source and scope. Check
the enabled extensions in the current session, the loaded revision and
any resource filters. Compare with the official `pi/` package when
versions match. Keep identities, settings and pinned revisions. Respect
deliberate exclusions. Check Node.js 20+.

## Install or update

For a missing [Pi package](https://docs.pi.dev/latest/packages), use
the public repository root. It declares the EverOS extension and skills.

```sh
pi install https://github.com/EverMind-AI/everos2-plugins
```

Skip current copies. For an older one, use the same scope and exact
source from `pi list` with [Pi's targeted update](https://docs.pi.dev/latest/cli).

```sh
pi update https://github.com/EverMind-AI/everos2-plugins
```

For a standalone local package, refresh the existing directory from
the official `pi/` package. Avoid loading a second extension.

## Load and verify

Use `/reload` in Pi if the current session is stale. Check the active
revision and registered tools. Find `everos_join` and call
`everos_status` with `{}`. A `not_configured` response is enough to
confirm that the tool runs. Continue with
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md).
Verify identity, automatic recall and capture separately. Check
`before_agent_start` and `agent_end` results. Mark absent evidence
unverified. Confirm saves with service results without test writes.

## Recover

Check the Pi extension loader for errors, a disabled resource, or
filters excluding the extension or its tools. The repository root
declares `pi/index.js`. A standalone package declares `index.js`.
Avoid loading both. Leave mandatory trust and permission decisions to
the user and recheck. Continue with available tools when only
automatic memory is limited.
