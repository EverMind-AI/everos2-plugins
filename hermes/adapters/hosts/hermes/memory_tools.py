"""Hermes memory search, governance and read tool definitions."""

from __future__ import annotations

from typing import Any

from ....ports.client import SEARCH_TIERS, SEARCH_TRACKS

_PROJECT_ID_OR_LIST: dict[str, Any] = {
    "anyOf": [
        {"type": "string"},
        {"type": "array", "items": {"type": "string"}},
    ]
}

MEMORY_TOOLS: list[dict[str, Any]] = [
    {
        "name": "everos_memory_search",
        "description": (
            "For personal conversations, preferences and facts the user previously shared, use track='chat' "
            "and omit project_id, even inside a repository. If work finds no personal result, try chat once "
            "without adding projects. Respect any explicit track. "
            "Search personal memories (omit project_id) or personal plus team project "
            "memories, knowledge items, documents, wiki pages, and decisions (pass "
            "project_id='current', a project ID, a list of IDs, or '*' for all readable projects)."
        ),
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Natural-language search query.",
                },
                "top_k": {
                    "type": "integer",
                    "description": "Maximum number of results to return (default 20).",
                },
                "project_id": {
                    **_PROJECT_ID_OR_LIST,
                    "description": (
                        "Omit for personal memories only; pass 'current', a project ID, or a list "
                        "of project IDs for personal plus team knowledge and group chats; "
                        "pass '*' for all readable projects."
                    ),
                },
                "track": {
                    "type": "string",
                    "enum": list(SEARCH_TRACKS),
                    "default": "work",
                    "description": "Recall track (default work).",
                },
                "types": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional filter of memory or collab kinds (e.g. ['chunk'] or ['item', 'wiki']).",
                },
                "tier": {
                    "type": "string",
                    "enum": list(SEARCH_TIERS),
                    "default": "medium",
                    "description": "Retrieval tier (default medium).",
                },
                "agent_id": {"type": "string", "description": "Optional agent filter."},
                "paths": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Relevant repository file paths.",
                },
                "audience": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Other subjects the answer is also for.",
                },
                "filters": {
                    "type": "object",
                    "additionalProperties": True,
                    "description": (
                        "Recursive AND/OR filter over session_id (eq/ne/in), "
                        "timestamp (eq/ne/gt/gte/lt/lte), and sender_id (eq/in). "
                        'Scalars mean eq. Example: {"timestamp": {"gte": "2026-12-21T00:00:00Z"}} '
                        'or {"AND": [{"session_id": "s1"}, {"sender_id": {"in": ["u1", "u2"]}}]}. '
                        "On team Collab records, sender_id (and missing timestamp/session_id) "
                        "evaluates to UNKNOWN; only TRUE records are returned."
                    ),
                },
                "budget": {
                    "type": "object",
                    "additionalProperties": False,
                    "description": "Optional response budget caps: max_chars (1..1000000) and max_ms (1..60000).",
                    "properties": {
                        "max_chars": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 1000000,
                            "description": "Max response characters (1..1000000).",
                        },
                        "max_ms": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 60000,
                            "description": "Max server retrieval time in milliseconds (1..60000).",
                        },
                    },
                },
                "caller_session_id": {
                    "type": "string",
                    "description": "Calling engine session ID.",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "everos_memory_audit",
        "description": (
            "Inventory memories, 1-hop related items, and purgeable sources BEFORE calling "
            "everos_memory_correct or everos_memory_purge (never use for ordinary Q&A). "
            "Pass contains for exhaustive literal scan, query for direct semantic+fulltext discovery, "
            "or omit both for newest-first listing."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Semantic topic query (mutually exclusive with contains).",
                },
                "contains": {
                    "type": "string",
                    "description": "Case-insensitive literal substring scan (mutually exclusive with query).",
                },
                "project_id": {
                    **_PROJECT_ID_OR_LIST,
                    "description": "Omit for all readable personal/group memories, pass 'current', a project ID or list, or '*'.",
                },
                "session_id": {
                    "type": "string",
                    "description": "Restrict audit to a single session ID.",
                },
                "agent_id": {
                    "type": "string",
                    "description": "Restrict audit to one agent.",
                },
                "scope_kind": {
                    "type": "string",
                    "enum": ["subject", "session"],
                    "description": "Restrict audit to subject or session scope.",
                },
                "types": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Built-in memory types to include.",
                },
                "bundle": {
                    "type": "string",
                    "description": "Work-track bundle identifier.",
                },
                "since": {
                    "type": "string",
                    "description": "Inclusive ISO timestamp lower bound.",
                },
                "until": {
                    "type": "string",
                    "description": "Inclusive ISO timestamp upper bound.",
                },
                "expand": {
                    "type": "boolean",
                    "description": "Include 1-hop related memories (default true).",
                },
                "include_documents": {
                    "type": "boolean",
                    "description": "Include matching uploaded documents on page 1 (default true).",
                },
                "include_turns": {
                    "type": "boolean",
                    "description": "Include matching raw conversation turns (including unextracted turns) via full-text FTS on page 1 when query or contains is set (default true).",
                },
                "limit": {
                    "type": "integer",
                    "description": "Page size (1..100, default 50).",
                },
                "cursor": {
                    "type": "string",
                    "description": "Pagination cursor from next_cursor.",
                },
            },
        },
    },
    {
        "name": "everos_memory_correct",
        "description": (
            "Edit one or more personal memories in one call (items: 1..50) after user confirmation, "
            "using find+replace_with, content (direct edit), or text (natural-language rewrite). "
            "Pass the user's request words in said."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "items": {
                    "type": "array",
                    "description": "Memory edits to apply (1..50 items).",
                    "items": {
                        "type": "object",
                        "properties": {
                            "memory_id": {
                                "type": "string",
                                "description": "Target memory ID.",
                            },
                            "text": {
                                "type": "string",
                                "description": "Natural-language rewrite instruction.",
                            },
                            "content": {
                                "type": "string",
                                "description": "Direct replacement content.",
                            },
                            "find": {
                                "type": "string",
                                "description": "Exact substring to replace (must be paired with replace_with).",
                            },
                            "replace_with": {
                                "type": "string",
                                "description": "Replacement text for find.",
                            },
                            "entry_id": {
                                "type": "string",
                                "description": "Scene entry ID for scene direct/replace edits.",
                            },
                            "expected_version": {
                                "type": "integer",
                                "description": "Optional optimistic concurrency version.",
                            },
                        },
                        "required": ["memory_id"],
                    },
                },
                "said": {
                    "type": "string",
                    "description": "The user's own words that asked for this edit.",
                },
            },
            "required": ["items"],
        },
    },
    {
        "name": "everos_memory_purge",
        "description": (
            "Two-step permanent deletion of concrete sources (up to 20 targets: kind='messages', "
            "'session', or 'document') and memories resting solely on them. First call with dry_run=true "
            "to preview impact and obtain confirm_token; only call with dry_run=false, confirm_token, "
            "and said after explicit user approval."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "targets": {
                    "type": "array",
                    "description": "Concrete source targets to preview or purge (1..20).",
                    "items": {
                        "type": "object",
                        "properties": {
                            "kind": {
                                "type": "string",
                                "enum": ["messages", "session", "document"],
                                "description": "Source kind.",
                            },
                            "session_id": {
                                "type": "string",
                                "description": "Session ID for kind='messages' or 'session'.",
                            },
                            "from_seq": {
                                "type": "integer",
                                "description": "Starting message seq (inclusive) for kind='messages'.",
                            },
                            "to_seq": {
                                "type": "integer",
                                "description": "Ending message seq (inclusive) for kind='messages'.",
                            },
                            "doc_id": {
                                "type": "string",
                                "description": "Uploaded document ID for kind='document'.",
                            },
                        },
                        "required": ["kind"],
                    },
                },
                "dry_run": {
                    "type": "boolean",
                    "description": "Default true: preview impact and obtain confirm_token without deleting.",
                },
                "confirm_token": {
                    "type": "string",
                    "description": "Server-signed preview token required when dry_run=false.",
                },
                "said": {
                    "type": "string",
                    "description": "The user's confirmation words when deleting.",
                },
            },
            "required": ["targets"],
        },
    },
    {
        "name": "everos_memory_rule",
        "description": (
            "List (action='list'), create/revise (action='set'), or revoke (action='revoke') "
            "personal (scope_kind='subject') or group-chat (scope_kind='session', group chats only) "
            "memory rules. Personal rules govern future 1:1 memories (language, narrative perspective, "
            "or include/exclude content) and your private in-group member profiles (language and "
            "forbid rules only); group rules govern group shared memories (include/exclude content "
            "only). Pass the user's words in said on set/revoke."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "set", "revoke"],
                    "description": "Operation: 'list', 'set', or 'revoke'.",
                },
                "rule_id": {
                    "type": "string",
                    "description": "Required for action='revoke'; optional for action='set' to revise in place.",
                },
                "scope_kind": {
                    "type": "string",
                    "enum": ["subject", "session"],
                    "description": "Rule scope when creating ('subject' default for personal rules, or 'session' for group chats only).",
                },
                "scope_id": {
                    "type": "string",
                    "description": "Group-chat session ID when creating a group rule (scope_kind='session').",
                },
                "text": {
                    "type": "string",
                    "description": "Rule wording, required for action='set'.",
                },
                "forbid": {
                    "type": "boolean",
                    "description": "Set true when creating an exclude ('do not remember') rule.",
                },
                "expected_version": {
                    "type": "integer",
                    "description": "Optional optimistic concurrency check when revising a rule.",
                },
                "said": {
                    "type": "string",
                    "description": "The user's own words asking for this rule change.",
                },
            },
            "required": ["action"],
        },
    },
    {
        "name": "everos_read",
        "description": (
            "Open a cited record: session:<id> (original messages in order), memory:<id>, "
            "wiki:<path> (e.g. wiki:index.md), item:<id>, entity:<name>, task:<id_or_title>, "
            "source:<id>, or chunk:<id> (or refs for a chunk batch) from EverOS 2.0."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "ref": {
                    "type": "string",
                    "description": "Typed reference: session:<id>, memory:<id>, wiki:<path>, item:<id>, entity:<name>, task:<id>, source:<id>, or chunk:<id>.",
                },
                "refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 20,
                    "description": "Batch of up to 20 'chunk:<id>' references to read together.",
                },
                "project_id": {
                    "type": "string",
                    "description": "Actual project ID for team reads.",
                },
                "query": {
                    "type": "string",
                    "description": "For a Wiki page, pass the question for a cited excerpt instead of the full page.",
                },
                "start": {
                    "type": "integer",
                    "description": "Starting passage index (source:<id>) or starting seq (session:<id>).",
                },
                "end": {
                    "type": "integer",
                    "description": "Optional inclusive ending message seq for session:<id>.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max passages (<=20) or max session messages (default 100, max 1000).",
                },
                "session": {
                    "type": "string",
                    "description": "Agent session ID.",
                },
            },
        },
    },
]
