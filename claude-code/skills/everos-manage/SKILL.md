---
name: everos-manage
description: Connect to EverOS 2.0, sign in, join a project, or verify an existing connection. Use for "帮我连上 EverOS2.0". Manage memory, sessions, rules, and workspace setup. Use when moving or syncing a personal or unmatched session into a project, auditing, correcting, or purging memories, listing, setting, or revoking memory rules, setting up a connection, project, or connector, or checking EverOS session controls.
---

# Manage EverOS memory, sessions, and setup

Use this skill for EverOS administration and memory maintenance. Keep destructive actions explicit and never invent tool outputs or bypass a denied tool.

For personal conversations, preferences or facts the user told you, use
`memory_search(query=..., track="chat")` without `project_id`. A personal lookup
leaves the session mode and connection unchanged. If the default work track
misses, check chat once unless the user specified a track.

## Join by invitation

1. Check `everos_status` silently. A paste starts a review. When the plugin
   asks an existing member to confirm a specific project, stay in this
   conversation. Only the person can use the host's choice or reply
   directly to the plugin. Never send a reply on their behalf, open a
   browser or resubmit. Stop if the host cannot collect the decision.
2. With no plugin, an older tool that might redeem immediately or a
   web-only request, open the original invitation in the person's browser
   yourself. Wait for their decision before offering installation.
3. With this plugin, if a hook already handled the paste, reuse its
   existing request. Otherwise give `everos_join` the complete original
   URL from the last line once (or the original legacy code). Only open a
   page if a private review link is returned. Never reapply.
4. Use a visible, local browser action. Prefer the built-in browser and
   use only the side panel in Codex. Keep the path and fragment intact.
   In a local terminal without a browser tool, follow the official
   [opener rules](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#open-the-page)
   for an original invitation only. Never use search, HTTP fetch or pass
   a pairing link, personal code or key to a command. If navigation is
   unavailable, point to the existing link. Only say it opened if it did.
5. Only show matching characters if the page requests assistant access.
   Joining with an already authorized account needs no second code.
   Let the person check their identity,
   destination and project, submit or decline and choose memory settings.
   Never check boxes, submit, authorize, change identity or import history
   on their behalf. Stop on cancellation or a mismatch.
6. Reuse an existing identity and check pending requests without resubmitting.
   After approval, verify `everos_status` and project membership separately.

## Connect to EverOS

- A request to connect means sign in or reuse access. It is never a request to resume uploads, run an "on" command, import history, or change profiles.
- Call `everos_status` silently first. Keep a verified connection unless the user asks to change it. Describe the permitted scope, and any outstanding hook approval. Do not claim that a conversation was saved. If readiness is unknown, offer inspection without claiming hooks are missing or untrusted. Never grant trust. Skip review for trusted hooks. Omit API and diagnostic details unless requested.
- For Codex hook review, use the person's stated interface or an explicit `hook_surface` hint. Desktop users open Settings → Hooks → EverOS 2.0 Memory. Only CLI users enter `/hooks`. With no clear signal, offer both alternatives, desktop first. A shell does not identify the interface. After review, start a new conversation in the linked project folder.
- With no connection, follow the tool's next step. When browser sign-in is offered and no invitation was supplied, call `everos_join` with `code="connect"` yourself. For an invitation, follow the invitation steps above. Do not send it to search or repeat it in chat. For a selected service that needs a personal code, explain where to get one. Never ask for an API key.
- If given a private review page, open it once. Show the matching characters privately. If the page cannot open, give them the private review link. Let the user decide and authorize. Check `everos_status` again when they return. Do not restart sign-in while waiting, or claim that approval is complete without verification.
- If the user wants to review, switch or remove saved connections, use `everos_join` with `code="connections"`. Only the person can choose in the private host form or one-time page. Never pass a target or consent in a tool call. A shared default affects assistants following it. Local removal leaves the credential valid on the service.
- Project recording applies to new conversations started in the linked Git repository or folder of a project the user can edit, including projects joined later. Keep any previous connection limits until the person accepts the new rule in connection settings. A read-only or uncertain project pauses automatic recording. Personal memory applies only outside projects.
- If the plugin is unavailable, offer to help the user enable the installed plugin in this assistant. Do not search the disk for credentials.

## 1. Move or upload a non-project or personal session to a project

A session cannot change `project_id` in place once created on the engine, and a session manually locked to personal mode (with the `personal` control) cannot switch to a project — tell the user to start a new session and run `sync <project>` there.

- **If this session has not been uploaded yet** (for example upload was `off` from the start, or nothing has been saved yet): tell the user to run their host's `sync <project name or id>` command directly.
- **If this session was already uploaded to personal memory (auto destination, not manually locked)**:
  1. Find and confirm this conversation's `session_id` via `memory_audit(contains="<distinctive phrase from this session>")` (or `query=`, which also searches raw conversation turns including unextracted turns in `sources[]`). Verify the session belongs to this conversation and is not already in another project.
  2. Preview permanent removal first: call `memory_purge(targets=[{"kind": "session", "session_id": "<id>"}], dry_run=true)`. Report the exact counts and affected items to the user and ask for explicit confirmation.
  3. Only after explicit user confirmation, call `memory_purge(targets=[{"kind": "session", "session_id": "<id>"}], dry_run=false, confirm_token="<token>", said="<user's confirmation words>")`.
  4. Immediately tell the user to run their host's `sync <project name or id>` command on the **very next turn** with **no ordinary chat turn in between**. The plugin will detect the purged session, open a fresh replacement session (`-r2`) bound to the target project, and backfill the local conversation history. (Sending an ordinary message first causes automatic capture to reopen `-r2` in personal memory.)
- Note: in manually locked `personal` mode, `memory_audit` and `memory_purge` are blocked by the tool guard and `sync <project>` is refused; instruct the user to start a new session.

## 2. Memory governance (audit, correct, purge, rules)

- **Inventory first**: call `memory_audit` before proposing any edit or deletion (never use `memory_audit` for ordinary Q&A). Use `contains` for an exhaustive literal scan, `query` for semantic + fulltext topic discovery, or omit both for newest-first listing. Check `writable` on each hit.
- **Correct memories**: after user confirmation, call `memory_correct(items=[...], said="<user's request words>")` (1..50 items per call). Use `find` + `replace_with` for surgical substring replacement, `content` for direct edit, or `text` for a natural-language rewrite.
- **Purge sources**: always follow the two-step `memory_purge` flow (`dry_run=true` preview to obtain `confirm_token` -> present impact -> explicit user approval -> `dry_run=false` with `confirm_token` and `said`). Targets support `kind="messages"`, `"session"`, or `"document"` (up to 20 per call).
- **Memory rules**: use `memory_rule(action="list" | "set" | "revoke", ...)` for personal (`scope_kind="subject"`) or group-chat (`scope_kind="session"`, `scope_id="<group_session_id>"`, group admins only) rules. Personal rules govern future 1:1 memories (language, narrative perspective, or include/exclude content) and your private in-group member profiles (language and forbid rules only), and never apply to group shared memories; group rules govern group shared memories (include/exclude content only, with group forbids also protecting member profiles). Single-session rules on 1:1 conversations are not supported (ask the user to use the host `off` session control below, or `memory_purge` to remove recorded turns). Pass the user's words in `said` on `set` and `revoke`. Rules apply only to future memories — they do not rewrite existing memories or configure team wiki or coding guidelines.
- **Inspect original text**: use `read(ref="session:<id>", start=..., end=..., limit=...)` to read a session's original turns in order, or `read(ref="memory:<id>")` to inspect a full memory with provenance.

## 3. Batch-import recent local history

For importing recent local workspace sessions (typically 1-7 days), checking import progress, or resuming an interrupted import, read and follow the **`import-history`** skill (always preview and confirm destinations before importing).

## 4. Connection, workspace setup, and session controls

- **Project & connectors**: use `everos_project_init` to bind or initialize a workspace project and `everos_connector` to inspect or manage project connectors.
- **User-only session controls** (typed by the user, handled before model inference):
  - `off` / `on`: pause or resume recall, capture, and memory tools for this session (without backfilling the off gap).
  - `personal`: lock an unbound session to personal memory and disable project/team tools.
  - `status`: show local upload and destination state.
  - `sync [project | --personal]`: turn upload on and backfill local conversation history into the current destination, a named project, or personal memory.
  - `web [6-digit code]`: open the EverOS web console or confirm a browser login.
  - Host entry syntax: Claude Code `/everos:<cmd>`, Codex `$everos:<cmd>`, Antigravity `/everos-<cmd>`, Cursor `everos <cmd>`.
