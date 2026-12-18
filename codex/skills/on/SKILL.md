---
name: on
description: "Resume a previously paused session only. Never use for sign-in, setup, or connecting to EverOS."
---
For any connection request, use the everos-manage skill and call everos_status instead. Do not ask the user to send this command.

The EverOS plugin answers this skill in its UserPromptSubmit hook when the user sends it, before any model sees it. If you are reading this, either that hook did not run (Node 20 or later must be on PATH, and the plugin's hooks must be trusted), or you opened this skill yourself: only the user can run it. Say that nothing changed. If hook review is needed, show only the relevant option, or both if unknown. On Codex desktop open Settings → Hooks → EverOS 2.0 Memory. Only in the CLI enter `/hooks`.
