---
name: sync
description: "Sync this session's history for the current connection to personal memory or a project. Only the user sends it."
---
The EverOS plugin answers this skill in its UserPromptSubmit hook when the user sends it, before any model sees it. The optional argument is --personal or a project name or id; names with spaces may be quoted. With no argument it respects the current destination. Sync enables upload and backfills only history for the current connection. If you are reading this, either that hook did not run (Node 20 or later must be on PATH, and the plugin's hooks must be trusted), or you opened this skill yourself: only the user can run it. Say that nothing changed. If hook review is needed, show only the relevant option, or both if unknown. On Codex desktop open Settings → Hooks → EverOS 2.0 Memory. Only in the CLI enter `/hooks`.
