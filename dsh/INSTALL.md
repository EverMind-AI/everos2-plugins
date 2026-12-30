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

Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
An install result alone cannot establish the loaded revision.
If current, resume the original request. `not_configured` confirms that
the tool responds. Check automatic memory separately using results from
`agent/pre-step`, `session/event` and `session/flush`. Avoid test writes.

### Accept a handoff in a new conversation

EverOS checks for incoming handoffs when DSH processes the first prompt.
An unrelated topic or a greeting alone never starts another conversation.
After a handoff notice, send `新对话接手`, `新会话接手`, `新对话接受` or
`/everos-handoff-new`. For several tasks, specify the one you want, for
example `/everos-handoff-new task:T1`.

On profiles with the [DSH Session Controller](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/api/session-controller)
and [Workspace Registry](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/workspace/workspace),
EverOS creates a conversation in the current workspace, verifies its
listing and queues a fixed request containing only the project and task
IDs. Open the new conversation in the workspace sidebar to see the result.
The original chat keeps focus and never claims the task for this request.
The new conversation checks the recipient, project, pending status and
absence of a holder again before claiming with its own session ID.

If the profile lacks these services or submission is uncertain, check the
workspace for a new conversation first. If the request is missing, paste
the command's copyable first message into a blank conversation in the same
project. If verification failed, check your account and pending tasks first.

## 4. Recover only if needed

Refresh only the stale profile with a supported control. Keep other profiles running.
Recheck step 3. Never improvise a bridge or save an invitation to disk.

Check the selected profile's startup diagnostics. The public repository
declares `dsh/cordis.root.patch.yml` in its package manifest. The
standalone directory uses `cordis.patch.yml`. Resolve the package root
and avoid duplicate bundles. Leave mandatory permission or trust
reviews to the user and recheck. Continue if only automatic memory
is limited.
