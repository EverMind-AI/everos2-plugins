## Connect or join

Follow [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md)
for the current assistant. Questions and quotes require no action. Keep links
private. Use the supported tools here. Never script a workaround or approve
on the person’s behalf.

When supported, add `view="onboarding"` and the chat `language` to every status and join call here, including preflight and recovery. Omit for diagnostics or the saved connection picker. Give only the applicable message, required comparison and current action. Do not narrate checks or skipped steps. If a link fails, check once. A broken or expired link alone says nothing about a click. Ask the returned question and wait. On the next status check, pass `confirmation="clicked"` or `confirmation="not_clicked"` only for an explicit answer and only if supported.

For a requested connection, install the official plugin quietly if needed.
Prefer the host's in-session refresh and verify the live tools before switching
sessions. Check `everos_status`, then pass the exact link
once to `everos_join` with `action="join"`. A new console link always needs its own call, even
when an older confirmation is pending. Never reuse an earlier reply's link.
For the same request or an uncertain submission, resume with `everos_status(purpose="continue")` or
`everos_status(purpose="continue", project_id=<verified ID>)` when known.

Use the chat language for status. Prefer the visible in-app browser. Only if
unavailable, choose `browser="system"` on the original join when supported.
Open at most once. Never retry a join to change browsers. If opening fails,
check once with `everos_status(purpose="status")` without waiting. If still
pending, immediately offer the plugin’s clickable local action or a private host
control. Keep the original pairing URL private. Follow CONNECT.md step 4.

Use the latest result. Leave browser confirmation to the person and track
admin approval yourself. For pending personal confirmation, invite a reply
like “I’ve confirmed” or “连接好了” to check the result once in this chat.
The reply cannot grant access. A connection or invitation never starts a
history search. Use the personal import instructions in `import-history`
only on a direct request. On verified project access, use `welcome` once. Distinguish this chat's destination from folder
links for new chats. Use the supplied memory message in the user’s language. Skip
diagnostics and unrelated project options for a personal space.
