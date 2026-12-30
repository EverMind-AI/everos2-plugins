# EverOS 2.0 for Pi

## 1. Check

Use `pi list` to inspect the configured package source and scope. Check
the enabled extensions in the current session, the loaded revision and
any resource filters. Compare with the official `pi/` package when
versions match. Keep identities, settings and pinned revisions. Respect
deliberate exclusions. Check Node.js 20+.

## 2. Install or update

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

## 3. Verify this chat

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`before_agent_start` and `agent_end`. Avoid test writes.

### Take a handoff in a separate chat

In a trusted, saved Pi terminal session, reply `新对话接手`, `新会话接手`
or `新对话接受` to a pending handoff. You can also run
`/everos handoff-new`. If several tasks are pending, specify the ID,
for example `/everos handoff-new task:T123`. To continue in the current
chat instead, reply `就在这里接手`.

Pi [switches to a new session](https://docs.earendil.com/pi/latest/extensions#ctxnewsessionoptions)
in the same terminal and project. The first message contains only a fixed
request and the verified project and task IDs. The new chat checks the
recipient, pending status and holder before claiming. The previous chat
does not claim the task. Cancelling the switch leaves that chat open.
If automatic switching is unavailable, use `/new` in the project and
paste the verified prompt. If delivery is uncertain, check the new chat
before resending.

## 4. Recover only if needed

If this instance is stale, use [Pi’s reload control](https://docs.earendil.com/pi/latest/extensions)
after the current turn settles. Keep the same session. Ask for `/reload`
only if the host needs the user to run it.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Check the Pi extension loader for errors, a disabled resource, or
filters excluding the extension or its tools. The repository root
declares `pi/index.js`. A standalone package declares `index.js`.
Avoid loading both. Leave mandatory trust and permission decisions to
the user and recheck. Continue with available tools when only
automatic memory is limited.
