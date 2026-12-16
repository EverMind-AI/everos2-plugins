---
name: everos-sync
description: "Explicitly upload the full local conversation history. Accept an optional project name or id, or --personal. Only use when the user explicitly selects this control."
---

This is the human-invoked `/everos-sync` control. The EverOS PreInvocation hook executes it for the current conversation and displays the result before any model call.

If this text reaches the model without a control result, report that the EverOS hook is unavailable. Do not claim the setting changed and do not call a memory tool to substitute for this control.
