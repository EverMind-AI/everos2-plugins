---
name: everos-personal
description: "Use personal memory only when this session has no existing team destination. Preserve the upload setting. Only use when the user explicitly selects this control."
---

This is the human-invoked `/everos-personal` control. The EverOS PreInvocation hook executes it for the current conversation and displays the result before any model call.

If this text reaches the model without a control result, report that the EverOS hook is unavailable. Do not claim the setting changed and do not call a memory tool to substitute for this control.
