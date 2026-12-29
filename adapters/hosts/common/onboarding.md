## Connect or join

Follow [CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md)
for the current assistant. Questions and quotes require no action. Keep links
private. Use the supported tools here. Never script a workaround or approve
on the person’s behalf.

For a requested connection, install the official plugin quietly if needed.
Prefer the host's in-session refresh and verify the live tools before switching
sessions. Check `everos_status`, then pass the exact link
once to `everos_join` with `action="join"`. For an existing or uncertain
request, resume with `everos_status(purpose="continue")` or
`everos_status(purpose="continue", project_id=<verified ID>)` when known.

Use the chat language for status. Prefer the visible in-app browser. Only if
unavailable, choose `browser="system"` on the original join when supported.
Open at most once. Never retry a join to change browsers.

Use the latest result. Leave browser confirmation to the person and track
admin approval yourself. On verified access, use the supplied `personal`
or `welcome` guidance once. Distinguish this chat's destination from folder
links for new chats. Show what works in the user’s language.
