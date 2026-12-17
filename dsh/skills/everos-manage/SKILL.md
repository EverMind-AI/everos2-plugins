---
name: everos-manage
description: Manage EverOS memory, sessions, rules, and workspace setup. Use when moving or syncing a personal or unmatched session into a project, auditing, correcting, or purging memories, listing, setting, or revoking memory rules, setting up a connection, project, or connector, or checking EverOS session controls.
---

# Manage EverOS memory, sessions, and setup

Use this skill for EverOS administration and memory maintenance. Keep destructive actions explicit and never invent tool outputs or bypass a denied tool.

## 1. Move or upload a non-project or personal session to a project

A session cannot change `project_id` in place once created on the engine, and a session manually locked to personal mode (with the `personal` control) cannot switch to a project — tell the user to start a new session and run `sync <project>` there.

- **If this session has not been uploaded yet** (for example upload was `off` from the start, or nothing has been saved yet): tell the user to run their host's `sync <project name or id>` command directly.
- **If this session was already uploaded to personal space (auto destination, not manually locked)**:
  1. Find and confirm this conversation's `session_id` via `everos_memory_audit(contains="<distinctive phrase from this session>")` (or `query=`, which also searches raw conversation turns including unextracted turns in `sources[]`). Verify the session belongs to this conversation and is not already in another project.
  2. Preview permanent removal first: call `everos_memory_purge(targets=[{"kind": "session", "session_id": "<id>"}], dry_run=true)`. Report the exact counts and affected items to the user and ask for explicit confirmation.
  3. Only after explicit user confirmation, call `everos_memory_purge(targets=[{"kind": "session", "session_id": "<id>"}], dry_run=false, confirm_token="<token>", said="<user's confirmation words>")`.
  4. Immediately tell the user to run their host's `sync <project name or id>` command on the **very next turn** with **no ordinary chat turn in between**. The plugin will detect the purged session, open a fresh replacement session (`-r2`) bound to the target project, and backfill the local conversation history. (Sending an ordinary message first causes automatic capture to reopen `-r2` in personal space.)
- Note: in manually locked `personal` mode, `everos_memory_audit` and `everos_memory_purge` are blocked by the tool guard and `sync <project>` is refused; instruct the user to start a new session.

## 2. Memory governance (audit, correct, purge, rules)

- **Inventory first**: call `everos_memory_audit` before proposing any edit or deletion (never use `everos_memory_audit` for ordinary Q&A). Use `contains` for an exhaustive literal scan, `query` for semantic + fulltext topic discovery, or omit both for newest-first listing. Check `writable` on each hit.
- **Correct memories**: after user confirmation, call `everos_memory_correct(items=[...], said="<user's request words>")` (1..50 items per call). Use `find` + `replace_with` for surgical substring replacement, `content` for direct edit, or `text` for a natural-language rewrite.
- **Purge sources**: always follow the two-step `everos_memory_purge` flow (`dry_run=true` preview to obtain `confirm_token` -> present impact -> explicit user approval -> `dry_run=false` with `confirm_token` and `said`). Targets support `kind="messages"`, `"session"`, or `"document"` (up to 20 per call).
- **Memory rules**: use `everos_memory_rule(action="list" | "set" | "revoke", ...)` for personal (`scope_kind="subject"`) or single-session (`scope_kind="session"`, `scope_id="<id>"`) rules governing future memories (language, narrative perspective, or include/exclude content). Pass the user's words in `said` on `set` and `revoke`. Rules apply only to future personal/session memories — they do not rewrite existing memories or configure team wiki or coding guidelines.
- **Inspect original text**: use `everos_read(ref="session:<id>", start=..., end=..., limit=...)` to read a session's original turns in order, or `everos_read(ref="memory:<id>")` to inspect a full memory with provenance.

## 3. Batch-import recent local history

For importing recent local workspace sessions (typically 1-7 days), checking import progress, or resuming an interrupted import, read and follow the **`import-history`** skill (always preview and confirm destinations before importing).

## 4. Connection, workspace setup, and session controls

- **Connection**: call `everos_status` to check connection and routing. When the user supplies a Cloud setup URL, `cloud`, or an invite code (`evr-inv-...`), pass it intact to `everos_join` (never search or echo invite secrets, and never approve browser/shared consent on the user's behalf).
- **Project & connectors**: use `everos_project_init` to bind or initialize a workspace project and `everos_connector` to inspect or manage project connectors.
- **User-only session controls** (typed by the user, handled before model inference):
  - `off` / `on`: pause or resume recall, capture, and memory tools for this session (without backfilling the off gap).
  - `personal`: lock an unbound session to personal space and disable project/team tools.
  - `status`: show local upload and destination state.
  - `sync [project | --personal]`: turn upload on and backfill local conversation history into the current destination, a named project, or personal space.
  - `web [6-digit code]`: open the EverOS web console or confirm a browser login.
  - Host entry syntax: OpenCode / Hermes `/everos:<cmd>`, Pi `/everos <cmd>`, DSH `/everos-<cmd>`.
