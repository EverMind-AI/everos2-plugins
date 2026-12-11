---
name: status
description: "Show this session's upload switch, destination, and whether it is manually locked or auto-resolved. Only the user sends it."
---
The EverOS plugin answers this skill in its UserPromptSubmit hook when the user sends it, before any model sees it. If you are reading this, either that hook did not run (Node 20 or later must be on PATH, and the plugin's hooks must be trusted in /hooks), or you opened this skill yourself: only the user can run it. Tell the user so in one sentence, and that nothing was changed.
