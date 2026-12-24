---
name: everos-off
description: "Stop automatic memory upload and recall for this session (explicit MCP tools remain available within session scope). Already uploaded memory remains. Only use when the user explicitly selects this control."
---

This is the human-invoked `/everos-off` control. The EverOS PreInvocation hook executes it for the current conversation and displays the result before any model call.

If this text reaches the model without a control result, report that the EverOS hook is unavailable. Do not claim the setting changed and do not call a memory tool to substitute for this control.
