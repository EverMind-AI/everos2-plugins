---
name: personal
description: "Only for an explicit user command to lock this session to personal EverOS memory. For personal recall, use memory_search with track='chat' and omit project_id. A lookup never changes session mode."
---
The EverOS plugin answers this skill in its UserPromptSubmit hook when the user sends it, before any model sees it. If you are reading this, either that hook did not run (Node 20 or later must be on PATH, and the plugin's hooks must be trusted), or you opened this skill yourself: only the user can run it. Say that nothing changed. If hook review is needed, show only the relevant option, or both if unknown. On Codex desktop open Settings → Hooks → EverOS 2.0 Memory. Only in the CLI enter `/hooks`.
