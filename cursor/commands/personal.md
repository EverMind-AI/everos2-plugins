---
description: "Only for an explicit user command to lock this session to personal EverOS memory. For personal recall, use memory_search with track='chat' and omit project_id. A lookup never changes session mode."
disable-model-invocation: true
---
The EverOS plugin answers this command in its UserPromptSubmit hook, before any model sees it, so reaching you means that hook did not run (Node 20 or later must be on PATH). Tell the user so in one sentence, and that nothing was changed.
