"""Hermes project, Wiki, task and assignment tool definitions."""

from __future__ import annotations

from typing import Any

COLLABORATION_TOOLS: list[dict[str, Any]] = [
    {
        "name": "everos_project_context",
        "description": (
            "Read the current project's team rules, open tasks, and shared knowledge pages from EverOS 2.0."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {
                    "type": "string",
                    "description": "Optional project ID (defaults to the current workspace's project).",
                }
            },
        },
    },
    {
        "name": "everos_board",
        "description": (
            "Inspect the project board for tasks, dispute/drift cards, or pending inbox proposals. "
            "Pick section (prefer 'tasks' when querying or filtering tasks) and view (see parameter descriptions)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
                "section": {
                    "type": "string",
                    "enum": ["all", "tasks", "cards", "inbox"],
                    "description": (
                        "Board section: 'tasks' (tasks only; prefer when querying or filtering tasks), "
                        "'cards', 'inbox', or 'all' (default)."
                    ),
                },
                "view": {
                    "type": "string",
                    "enum": ["compact", "summary", "full"],
                    "description": (
                        "Detail level: 'summary' (counts only across sections), 'compact' (default; "
                        "task index rows without text bodies), 'full' (complete task rows with statement, "
                        "acceptance, progress, handoff, delivery, and linked MRs)."
                    ),
                },
                "query": {
                    "type": "string",
                    "description": "Find tasks by ID, !MR/#PR, branch, or text.",
                },
                "semantic": {
                    "type": "boolean",
                    "description": "With query, also compare descriptions via embeddings.",
                },
                "mine": {
                    "type": "boolean",
                    "description": "Only tasks assigned to me.",
                },
                "status": {
                    "anyOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ],
                    "description": "Task status or list of statuses, or 'open'/'closed' for cards.",
                },
                "assignee": {
                    "type": "string",
                    "description": "Task assignee name or subject ID.",
                },
                "unassigned": {
                    "type": "boolean",
                    "description": "Filter unassigned tasks.",
                },
                "active": {
                    "type": "boolean",
                    "description": "Filter tasks with a live holder.",
                },
                "has_handoff": {
                    "type": "boolean",
                    "description": "Filter tasks that have a handoff.",
                },
                "has_delivery": {
                    "type": "boolean",
                    "description": "Filter tasks that have a delivery.",
                },
                "parent_id": {
                    "type": "string",
                    "description": "Filter subtasks of this parent task ID.",
                },
                "branch": {"type": "string", "description": "Exact branch filter."},
                "mr": {
                    "type": "string",
                    "description": "Linked MR/PR number (!123, #123, or 123).",
                },
                "updated_since": {
                    "type": "string",
                    "description": "Inclusive ISO timestamp with timezone.",
                },
                "updated_before": {
                    "type": "string",
                    "description": "Exclusive ISO timestamp with timezone.",
                },
                "created_since": {
                    "type": "string",
                    "description": "Inclusive ISO timestamp with timezone.",
                },
                "created_before": {
                    "type": "string",
                    "description": "Exclusive ISO timestamp with timezone.",
                },
                "stale_days": {
                    "type": "integer",
                    "description": "Minimum days since last task update.",
                },
                "sort": {
                    "type": "string",
                    "enum": [
                        "updated_desc",
                        "updated_asc",
                        "created_desc",
                        "created_asc",
                        "name",
                        "priority",
                        "due",
                    ],
                    "description": "Sort order.",
                },
                "limit": {"type": "integer", "description": "Task page size (1..200)."},
                "cursor": {
                    "type": "string",
                    "description": "Pagination cursor from next_cursor.",
                },
                "inbox_limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "description": "Inbox page size (default 20 for section='inbox', 10 for section='all'; 1..200).",
                },
                "inbox_offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 10000,
                    "description": "Number of inbox entries to skip (default 0, max 10000).",
                },
                "inbox_newest_first": {
                    "type": "boolean",
                    "description": "Order inbox entries newest-first within priority groups (default true); false for oldest-first.",
                },
                "inbox_outside": {
                    "type": "boolean",
                    "description": (
                        "Filter inbox entries by outside-source waiting reasons: true for entries "
                        "waiting on outside/unconfirmed sources only, false for all other waiting reasons."
                    ),
                },
                "inbox_reason": {
                    "type": "string",
                    "description": (
                        "Exact waiting-reason string copied from an inbox entry's "
                        "reason field (not a keyword search)."
                    ),
                },
                "inbox_author_id": {
                    "type": "string",
                    "description": "Filter inbox entries by author subject ID.",
                },
            },
        },
    },
    {
        "name": "everos_current",
        "description": (
            "Read the settled current value of one property of an entity (entity + attr), "
            "with history and open disputes."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": "Entity name or ID."},
                "attr": {
                    "type": "string",
                    "description": "Property name, e.g. owner or timeout.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "scope": {
                    "type": "string",
                    "description": "Optional scope (e.g. prod, staging).",
                },
                "as_of": {
                    "type": "string",
                    "description": "Optional ISO timestamp for historical value.",
                },
                "session": {"type": "string", "description": "Agent session ID."},
            },
            "required": ["entity", "attr"],
        },
    },
    {
        "name": "everos_decide",
        "description": (
            "Decide a pending board item when explicitly asked: rule on a dispute/drift card "
            "(ref='card:<id>') or confirm/reject an inbox entry (ref='inbox:<id>')."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "ref": {
                    "type": "string",
                    "description": "'card:<card_id>' or 'inbox:<entry_id>'.",
                },
                "id": {
                    "type": "string",
                    "description": "Shorthand inbox entry ID when ref is omitted.",
                },
                "action": {
                    "type": "string",
                    "enum": [
                        "confirm",
                        "reject",
                        "pick",
                        "keep_split",
                        "acknowledge",
                        "dismiss",
                    ],
                    "description": "Decision action.",
                },
                "confirm": {
                    "type": "boolean",
                    "description": "For inbox entries when action is omitted (default true).",
                },
                "winner_item_id": {
                    "type": "string",
                    "description": "Winning item ID for card action='pick'.",
                },
                "reason": {
                    "type": "string",
                    "description": "Rationale for the ruling.",
                },
                "edits": {
                    "type": "object",
                    "additionalProperties": True,
                    "description": "Optional inbox edits before confirming.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
        },
    },
    {
        "name": "everos_push",
        "description": (
            "Write (action='push', default) or retract (action='retract' by origin_id) "
            "a project-level decision, fact, rule, or verified experience."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["push", "retract"],
                    "description": "'push' (default) or 'retract'.",
                },
                "content": {
                    "type": "string",
                    "description": "Complete statement including conditions and exceptions.",
                },
                "kind": {
                    "type": "string",
                    "enum": ["fact", "decision", "rule", "experience"],
                    "description": "Item kind (default 'fact').",
                },
                "decision_stage": {
                    "type": "string",
                    "enum": [
                        "proposed",
                        "accepted",
                        "rejected",
                        "deferred",
                        "superseded",
                    ],
                    "description": "Stage of a decision. Use proposed for a suggestion.",
                },
                "stance": {
                    "type": "string",
                    "enum": [
                        "propose",
                        "object",
                        "state",
                        "relay",
                        "decide",
                        "retract",
                    ],
                    "description": "Speaker's stance on the decision.",
                },
                "topics": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Topic labels.",
                },
                "sources": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Supporting source references.",
                },
                "corrects_id": {
                    "type": "string",
                    "description": "Optional item ID corrected by this push.",
                },
                "supersedes_id": {
                    "type": "string",
                    "description": "Optional earlier item ID superseded by this push.",
                },
                "valid_from": {
                    "type": "string",
                    "description": "ISO timestamp with timezone.",
                },
                "valid_to": {
                    "type": "string",
                    "description": "ISO timestamp with timezone.",
                },
                "entity": {"type": "string", "description": "Optional entity name."},
                "entity_type": {
                    "type": "string",
                    "description": "Optional entity type.",
                },
                "attr": {"type": "string", "description": "Optional attribute name."},
                "scope": {
                    "type": "string",
                    "description": "Optional scope (empty for project-wide).",
                },
                "value": {
                    "type": "string",
                    "description": "Legacy value statement (prefer content).",
                },
                "quote": {"type": "string", "description": "Verbatim quote."},
                "rationale": {"type": "string", "description": "Rationale."},
                "origin_id": {
                    "type": "string",
                    "description": "Caller origin ID (required for action='retract').",
                },
                "purge": {
                    "type": "boolean",
                    "description": "For action='retract': permanently purge when true.",
                },
                "search_keys": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Search phrases for experiences.",
                },
                "boundary": {
                    "type": "string",
                    "description": "Applicability conditions for experiences.",
                },
                "at": {
                    "type": "string",
                    "description": "When it was said/decided (ISO timestamp with timezone).",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
        },
    },
    {
        "name": "everos_wiki_create",
        "description": (
            "Only when explicitly asked, create or reuse a detailed project Wiki page "
            "on one topic using team sources."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "topic": {"type": "string", "description": "Specific topic name."},
                "aliases": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Alternative names for this topic.",
                },
                "focus": {
                    "type": "string",
                    "description": "Questions to cover or topic boundaries.",
                },
                "refresh": {
                    "type": "boolean",
                    "description": "Recheck a previously requested topic when explicitly asked.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
            "required": ["topic"],
        },
    },
    {
        "name": "everos_task",
        "description": (
            "Create (action='create') or update/claim (action='update') a task on the team board. "
            "Verify existing tasks with everos_board(section='tasks') first."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["create", "update"],
                    "description": "'create' or 'update'.",
                },
                "id": {
                    "type": "string",
                    "description": "Required for action='update': task ID or name.",
                },
                "title": {
                    "type": "string",
                    "description": "Required for action='create'; optional new title for action='update'.",
                },
                "status": {
                    "type": "string",
                    "enum": [
                        "todo",
                        "in_progress",
                        "in_review",
                        "blocked",
                        "done",
                        "canceled",
                    ],
                    "description": "For action='update': new task status.",
                },
                "evidence": {
                    "type": "string",
                    "description": "For action='update': PR link, test run, or blocking question.",
                },
                "branch": {
                    "type": "string",
                    "description": "For action='update': git branch.",
                },
                "done_when": {
                    "type": "string",
                    "description": "Acceptance criteria.",
                },
                "statement": {
                    "type": "string",
                    "description": "Task description.",
                },
                "parent": {
                    "type": "string",
                    "description": "For action='create': parent task ID or name.",
                },
                "area": {
                    "type": "string",
                    "description": "Area this task belongs to.",
                },
                "owner": {
                    "type": "string",
                    "description": "Assignee member name or ID.",
                },
                "due": {"type": "string", "description": "Due date (YYYY-MM-DD)."},
                "priority": {"type": "string", "description": "Task priority."},
                "link": {
                    "type": "string",
                    "description": "External link or PR URL.",
                },
                "new": {
                    "type": "boolean",
                    "description": "For action='create': force creation after checking similar open tasks.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
            "required": ["action"],
        },
    },
    {
        "name": "everos_task_handoff",
        "description": (
            "Record a task checkpoint, release this session's hold (release_session=true), "
            "transfer the task to a named teammate (to, moving it to pending_handoff), "
            "or decline a pending handoff (action='reject', reason=...)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Task ID or name."},
                "action": {
                    "type": "string",
                    "enum": ["handoff", "reject"],
                    "description": "'handoff' (default) or 'reject' to return a pending handoff to its sender.",
                },
                "summary": {
                    "type": "string",
                    "description": "Required for action='handoff': clear summary of where things stand.",
                },
                "reason": {
                    "type": "string",
                    "description": "Required for action='reject': why the pending handoff is declined.",
                },
                "release_session": {
                    "type": "boolean",
                    "description": "Release this session's hold for a same-owner tool switch.",
                },
                "dropped": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Approaches tried and dropped with reasons.",
                },
                "next": {"type": "string", "description": "Concrete next step."},
                "verified": {
                    "anyOf": [{"type": "boolean"}, {"type": "string"}],
                    "description": "Checks actually run and results (or boolean).",
                },
                "files": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Relevant file paths.",
                },
                "branch": {"type": "string", "description": "Git branch."},
                "commit": {"type": "string", "description": "Latest pushed git commit SHA."},
                "to": {
                    "type": "string",
                    "description": "Target teammate name or ID for transfer.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
            "required": ["id"],
        },
    },
    {
        "name": "everos_task_deliver",
        "description": (
            "Hand in finished work for a task (recording branch, commit, PR, and note) "
            "and move the task to review. Call once changes are committed and pushed."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Task ID or name."},
                "branch": {"type": "string", "description": "Git branch."},
                "commit": {"type": "string", "description": "Commit hash."},
                "pr": {"type": "string", "description": "PR or MR URL/number."},
                "repo": {
                    "type": "string",
                    "description": "Repository identifier.",
                },
                "note": {
                    "type": "string",
                    "description": "One sentence on what changed or remains.",
                },
                "project_id": {"type": "string", "description": "Actual project ID."},
                "session": {"type": "string", "description": "Agent session ID."},
            },
            "required": ["id"],
        },
    },
]
