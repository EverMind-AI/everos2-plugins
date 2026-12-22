---
name: sync
description: "Choose project assignment or a separate history import for this conversation. Only the user sends this command."
---
The user can name a project or quote a project name with spaces. Offer to
assign only this conversation from now on, import a separately reviewed
history selection, or cancel. The command alone changes nothing.

For an explicit assignment use `everos_session_project` with the verified
project ID. Keep existing recording settings and any saved destination.
When a different project needs a new conversation, carry no old content.
For a history request use the import-history skill. Never combine them.

The legacy user-only forms without a project and with `--personal` can
enable upload and sync eligible history. Never invoke them for the user.
If the hook did not run, report that the command was not executed.
Use the [Codex installation guide](https://github.com/EverMind-AI/everos2-plugins/blob/main/codex/INSTALL.md)
to check plugin loading and hook review.
