---
description: "Choose between assigning this conversation to a project and importing selected history"
argument-hint: "[--personal | project name or id]"
disable-model-invocation: true
---
With a project name or ID, offer to assign this conversation from now on,
import a separately reviewed history selection, or cancel. The command
alone changes nothing. Only use `everos_session_project` for an explicit
assignment to a verified project ID. Keep recording settings and existing
destinations. For an import use the import-history skill separately.

The legacy user-only forms without a project and with `--personal` can
enable upload and sync eligible history. Never invoke them for the user.
If the hook did not run, say that the command did not execute and use the
[Claude Code installation guide](https://github.com/EverMind-AI/everos2-plugins/blob/main/claude-code/INSTALL.md)
to check plugin loading.
