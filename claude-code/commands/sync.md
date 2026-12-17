---
description: "Sync this session's history for the current connection to personal memory or a project"
argument-hint: "[--personal | project name or id]"
disable-model-invocation: true
---
The EverOS plugin answers this command in its UserPromptSubmit hook, before any model sees it, so reaching you means that hook did not run (Node 20 or later must be on PATH). Tell the user so in one sentence, and that nothing was changed.
