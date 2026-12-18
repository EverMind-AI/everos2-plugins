---
name: on
description: "Resume a previously paused session only. Never use for sign-in, setup, or connecting to EverOS."
---
For any connection request, use the everos-manage skill and call everos_status instead. Do not ask the user to send this command.

The EverOS plugin answers this skill in its UserPromptSubmit hook when the user sends it, before any model sees it. If you are reading this, either that hook did not run (Node 20 or later must be on PATH, and the plugin's hooks must be trusted in /hooks), or you opened this skill yourself: only the user can run it. Tell the user so in one sentence, and that nothing was changed.
