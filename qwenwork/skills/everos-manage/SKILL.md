---
name: everos-manage
name_en: Manage EverOS
description: "Connect to EverOS 2.0, sign in, join a project, or verify an existing connection. Use for \"帮我连上 EverOS2.0\". Manage memory, sessions, rules, and workspace setup. Use when assigning future turns of an unbound conversation to a project, auditing, correcting, or purging memories, listing, setting, or revoking memory rules, setting up a connection, project, or connector, or checking EverOS session controls."
description_en: "Connect to EverOS 2.0, sign in, join a project, or verify an existing connection. Use for \"帮我连上 EverOS2.0\". Manage memory, sessions, rules, and workspace setup. Use when assigning future turns of an unbound conversation to a project, auditing, correcting, or purging memories, listing, setting, or revoking memory rules, setting up a connection, project, or connector, or checking EverOS session controls."
argument-hint: Check my connection and explain the recording scope.
argument-hint-en: Check my connection and explain the recording scope.
user-invocable: true
---

# Manage EverOS memory, sessions, and setup

Use this skill for EverOS administration and memory maintenance. Keep destructive actions explicit and never invent tool outputs or bypass a denied tool.

For personal conversations, preferences or facts the user told you, use
`memory_search(query=..., track="chat")` without `project_id`. A personal lookup
leaves the session mode and connection unchanged. If the default work track
misses, check chat once unless the user specified a track.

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

## Connect to EverOS

With no target, offer sign-in or an existing invitation or service address.
Use the user's selection. Keep a working configuration and paused sessions.
Never ask for a permanent key or request personal codes in chat. Follow the
installed plugin's private controls. Check the assistant and target again
before reporting success. Only report verified permissions.

## 1. Keep session assignment separate from history

In an ordinary chat, an explicit project question needs read access alone.
Use `everos_connector(action="list")` without other arguments to identify
the named project. Check its permissions and read by ID. Ask the person to
disambiguate names only when needed. A paused recording or missing checkout
alone cannot tell you whether a project is readable. Respect personal-only
mode and pauses after an identity or destination switch.

Use `everos_session_project` with a verified project ID only if the person
explicitly assigns this unsaved conversation to that project. It affects
future turns and preserves recording settings. An invitation, a cross-project
question and an explicit one-off note do not assign a conversation. Never
move a saved conversation or delete it to change projects. If the tool is
unavailable or the destination is fixed, start a new conversation in the
linked directory on the user's request.

For an optional project history import, follow the installed
[import-history guide](../import-history/SKILL.md). Project membership
alone does not authorize a search or upload.

When the user asks to change recording outside projects, use
`everos_recording_settings` or the service's own control and read back
the result. A shared credential affects all assistants using it.

## 2. Memory governance (audit, correct, purge, rules)

- **Inventory first**: call `memory_audit` before proposing any edit or deletion (never use `memory_audit` for ordinary Q&A). Use `contains` for an exhaustive literal scan, `query` for semantic + fulltext topic discovery, or omit both for newest-first listing. Check `writable` on each hit.
- **Correct memories**: after user confirmation, call `memory_correct(items=[...], said="<user's request words>")` (1..50 items per call). Use `find` + `replace_with` for surgical substring replacement, `content` for direct edit, or `text` for a natural-language rewrite.
- **Purge sources**: always follow the two-step `memory_purge` flow (`dry_run=true` preview to obtain `confirm_token` -> present impact -> explicit user approval -> `dry_run=false` with `confirm_token` and `said`). Targets support `kind="messages"`, `"session"`, or `"document"` (up to 20 per call).
- **Memory rules**: use `memory_rule(action="list" | "set" | "revoke", ...)` for personal (`scope_kind="subject"`) or group-chat (`scope_kind="session"`, `scope_id="<group_session_id>"`, group admins only) rules. Personal rules govern future 1:1 memories (language, narrative perspective, or include/exclude content) and your private in-group member profiles (language and forbid rules only), and never apply to group shared memories; group rules govern group shared memories (include/exclude content only, with group forbids also protecting member profiles). Single-session rules on 1:1 conversations are not supported (ask the user to use the host `off` session control below, or `memory_purge` to remove recorded turns). Pass the user's words in `said` on `set` and `revoke`. Rules apply only to future memories — they do not rewrite existing memories or configure team wiki or coding guidelines.
- **Inspect original text**: use `read(ref="session:<id>", start=..., end=..., limit=...)` to read a session's original turns in order, or `read(ref="memory:<id>")` to inspect a full memory with provenance.

## 3. Batch-import recent local history

For importing recent local workspace sessions (typically 1-7 days), checking import progress, or resuming an interrupted import, read and follow the **`import-history`** skill (always preview and confirm destinations before importing).

## 4. Connection, workspace setup, and session controls

- **Project & connectors**: for a local folder use `everos_project_init` with an explicit project ID and action `link_local` or `unlink_local`. On request use `discover_local` in a chosen parent and let the person select relative roots before linking. Omit action only for requested shared initialization. Use `everos_connector` to inspect or manage project connectors.
- **User-only session controls** (typed by the user, handled before model inference):
  - `off` / `on`: pause or resume automatic recall and capture for this session (without backfilling the off gap; explicit tools remain available within session scope).
  - `personal`: lock an unbound session to personal memory and disable project/team tools.
  - `status`: show local upload and destination state.
  - `sync PROJECT` offers assignment, review or cancellation. Never run the legacy `sync` or `sync --personal` backfill for the user.
  - `web [6-digit code]`: open the EverOS web console or confirm a browser login.
  - Host entry syntax: `everos <cmd>` (for example, `everos status`).
