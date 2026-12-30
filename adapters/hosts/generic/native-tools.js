import { inspectAutomation } from "../common/automation.js";
import { PERSONAL_SEARCH_GUIDANCE, PROJECT_ID_OR_LIST, SEARCH_SCHEMA } from "../../../core/tools/search.js";
import { JOIN_TOOL, SCOPE_TOOL, SESSION_PROJECT_TOOL } from "../../../core/onboarding/onboarding-tools.js";
import { chooseRecording, assignCurrentConversation } from "../../../core/onboarding/onboarding-outcome.js";
import { prepareProjectUse, invokeSessionTool } from "../../../core/tools/invoke.js";
import { resumePairing } from "../interaction/pairing-worker.js";
import { PROJECT_TOOLS, runWorkspaceTool, STATUS_TOOL } from "../../../core/tools/workspace.js";
import { joinInstructions } from "../../../core/connection/connect.js";
import { isConnected, loadConfig, resolvePromptLang } from "#everos/configuration";
import { statusLine } from "../../../core/tools/commands.js";
import { MEMORY_FEEDBACK } from "../../../core/memory/feedback.js";
import { COMMAND_PREFIX } from "../../../ports/constants.js";
import { handleInvitation } from "../../../core/onboarding/handle-invitation.js";
import { effectiveToolState } from "../../../core/tools/tool-access.js";
import { connectionKey, readStateDetail } from "#everos/session-store";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { checkToolAllowed, normalizeToolName } from "./tool-guard-core.js";

resumePairing();

export const NATIVE_TO_MCP = {
  everos_memory_search: "memory_search",
  everos_memory_audit: "memory_audit",
  everos_memory_correct: "memory_correct",
  everos_memory_purge: "memory_purge",
  everos_memory_rule: "memory_rule",
  everos_read: "read",
  everos_project_context: "navigation",
  everos_board: "board",
  everos_current: "current",
  everos_decide: "decide",
  everos_push: "push",
  everos_wiki_create: "wiki_create",
  everos_task: "task",
  everos_task_handoff: "task_handoff",
  everos_task_deliver: "task_deliver",
};

export const NATIVE_TOOLS = [
  ...PROJECT_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    label: name === "everos_project_init" ? "EverOS Project Init" : "EverOS Connector",
    parameters: inputSchema,
  })),
  ...[JOIN_TOOL, STATUS_TOOL, SCOPE_TOOL, SESSION_PROJECT_TOOL].map(({name,description,inputSchema}) => ({
    name, label: name === SESSION_PROJECT_TOOL.name ? "EverOS Session Project" : name === "everos_join" ? "EverOS Join" : name === "everos_status" ? "EverOS Status" : "EverOS Recording Settings",
    description, parameters: inputSchema,
  })),
  {
    name: "everos_memory_search",
    label: "EverOS Memory Search",
    description:
      `${PERSONAL_SEARCH_GUIDANCE} Search project knowledge, documents, wiki or decisions with the requested project ID.`,
    parameters: SEARCH_SCHEMA,
  },
  {
    name: "everos_memory_audit",
    label: "EverOS Memory Audit",
    description:
      "Inventory memories, 1-hop related items, and purgeable sources BEFORE calling everos_memory_correct or everos_memory_purge (never use for ordinary Q&A). Pass contains for exhaustive literal scan, query for direct semantic+fulltext discovery, or omit both for newest-first listing.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Semantic topic query (mutually exclusive with contains)." },
        contains: { type: "string", description: "Case-insensitive literal substring scan (mutually exclusive with query)." },
        project_id: {
          ...PROJECT_ID_OR_LIST,
          description: "Omit for all readable personal/group memories, pass 'current', a project ID or list, or '*'.",
        },
        session_id: { type: "string", description: "Restrict audit to a single session ID." },
        agent_id: { type: "string", description: "Restrict audit to one agent." },
        scope_kind: { type: "string", enum: ["subject", "session"], description: "Restrict audit to subject or session scope." },
        types: { type: "array", items: { type: "string" }, description: "Built-in memory types to include." },
        bundle: { type: "string", description: "Work-track bundle identifier." },
        since: { type: "string", description: "Inclusive ISO timestamp lower bound." },
        until: { type: "string", description: "Inclusive ISO timestamp upper bound." },
        expand: { type: "boolean", description: "Include 1-hop related memories (default true)." },
        include_documents: { type: "boolean", description: "Include matching uploaded documents on page 1 (default true)." },
        include_turns: { type: "boolean", description: "Include matching raw conversation turns (including unextracted turns) via full-text FTS on page 1 when query or contains is set (default true)." },
        limit: { type: "integer", description: "Page size (1..100, default 50)." },
        cursor: { type: "string", description: "Pagination cursor from next_cursor." },
      },
    },
  },
  {
    name: "everos_memory_correct",
    label: "EverOS Memory Correct",
    description:
      "Edit one or more personal memories in one call (items: 1..50) after user confirmation, using find+replace_with, content (direct edit), or text (natural-language rewrite). Pass the user's request words in said.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Memory edits to apply (1..50 items).",
          items: {
            type: "object",
            properties: {
              memory_id: { type: "string", description: "Target memory ID." },
              text: { type: "string", description: "Natural-language rewrite instruction." },
              content: { type: "string", description: "Direct replacement content." },
              find: { type: "string", description: "Exact substring to replace (must be paired with replace_with)." },
              replace_with: { type: "string", description: "Replacement text for find." },
              entry_id: { type: "string", description: "Scene entry ID for scene direct/replace edits." },
              expected_version: { type: "integer", description: "Optional optimistic concurrency version." },
            },
            required: ["memory_id"],
          },
        },
        said: { type: "string", description: "The user's own words that asked for this edit." },
      },
      required: ["items"],
    },
  },
  {
    name: "everos_memory_purge",
    label: "EverOS Memory Purge",
    description:
      "Two-step permanent deletion of concrete sources (up to 20 targets: kind='messages', 'session', or 'document') and memories resting solely on them. First call with dry_run=true to preview impact and obtain confirm_token; only call with dry_run=false, confirm_token, and said after explicit user approval.",
    parameters: {
      type: "object",
      properties: {
        targets: {
          type: "array",
          description: "Concrete source targets to preview or purge (1..20).",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["messages", "session", "document"], description: "Source kind." },
              session_id: { type: "string", description: "Session ID for kind='messages' or 'session'." },
              from_seq: { type: "integer", description: "Starting message seq (inclusive) for kind='messages'." },
              to_seq: { type: "integer", description: "Ending message seq (inclusive) for kind='messages'." },
              doc_id: { type: "string", description: "Uploaded document ID for kind='document'." },
            },
            required: ["kind"],
          },
        },
        dry_run: { type: "boolean", description: "Default true: preview impact and obtain confirm_token without deleting." },
        confirm_token: { type: "string", description: "Server-signed preview token required when dry_run=false." },
        said: { type: "string", description: "The user's confirmation words when deleting." },
      },
      required: ["targets"],
    },
  },
  {
    name: "everos_memory_rule",
    label: "EverOS Memory Rule",
    description:
      "List (action='list'), create/revise (action='set'), or revoke (action='revoke') personal (scope_kind='subject') or group-chat (scope_kind='session', group chats only) memory rules. Personal rules govern future 1:1 memories (language, narrative perspective, or include/exclude content) and your private in-group member profiles (language and forbid rules only); group rules govern group shared memories (include/exclude content only). Pass the user's words in said on set/revoke.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "set", "revoke"], description: "Operation: 'list', 'set', or 'revoke'." },
        rule_id: { type: "string", description: "Required for action='revoke'; optional for action='set' to revise in place." },
        scope_kind: { type: "string", enum: ["subject", "session"], description: "Rule scope when creating ('subject' default for personal rules, or 'session' for group chats only)." },
        scope_id: { type: "string", description: "Group-chat session ID when creating a group rule (scope_kind='session')." },
        text: { type: "string", description: "Rule wording, required for action='set'." },
        forbid: { type: "boolean", description: "Set true when creating an exclude ('do not remember') rule." },
        expected_version: { type: "integer", description: "Optional optimistic concurrency check when revising a rule." },
        said: { type: "string", description: "The user's own words asking for this rule change." },
      },
      required: ["action"],
    },
  },
  {
    name: "everos_read",
    label: "EverOS Read",
    description:
      `Open a cited record: session:<id> (original messages in order), memory:<id>, wiki:<path> (e.g. wiki:index.md), item:<id>, entity:<name>, task:<id_or_title>, source:<id>, or chunk:<id> (or refs for a chunk batch).`,
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Typed reference: session:<id>, memory:<id>, wiki:<path>, item:<id>, entity:<name>, task:<id>, source:<id>, or chunk:<id>.",
        },
        refs: { type: "array", items: { type: "string" }, maxItems: 20, description: "Batch of up to 20 'chunk:<id>' references to read together." },
        project_id: { type: "string", description: "Actual project ID for team reads." },
        query: { type: "string", description: "For a Wiki page, pass the question for a cited excerpt instead of the full page." },
        start: { type: "integer", description: "Starting passage index (source:<id>) or starting seq (session:<id>)." },
        end: { type: "integer", description: "Optional inclusive ending message seq for session:<id>." },
        limit: { type: "integer", description: "Max passages (<=20) or max session messages (default 100, max 1000)." },
        session: { type: "string", description: "Agent session ID." },
      },
    },
  },
  {
    name: "everos_project_context",
    label: "EverOS Project Context",
    description: `Read the current project's team rules, open tasks, and shared knowledge pages from EverOS.`,
    parameters: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Optional project ID (defaults to the current git workspace's project)." },
      },
    },
  },
  {
    name: "everos_board",
    label: "EverOS Board",
    description:
      "Inspect the project board for tasks, dispute/drift cards, or pending inbox proposals. Pick section (prefer 'tasks' when querying or filtering tasks) and view (see parameter descriptions).",
    parameters: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
        section: {
          type: "string",
          enum: ["all", "tasks", "cards", "inbox"],
          description: "Board section: 'tasks' (tasks only; prefer when querying or filtering tasks), 'cards', 'inbox', or 'all' (default).",
        },
        view: {
          type: "string",
          enum: ["compact", "summary", "full"],
          description: "Detail level: 'summary' (counts only across sections), 'compact' (default; task index rows without text bodies), 'full' (complete task rows with statement, acceptance, progress, handoff, delivery, and linked MRs).",
        },
        query: { type: "string", description: "Find tasks by ID, !MR/#PR, branch, or text." },
        semantic: { type: "boolean", description: "With query, also compare descriptions via embeddings." },
        mine: { type: "boolean", description: "Only tasks assigned to me." },
        status: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Task status or array of statuses, or 'open'/'closed' for cards.",
        },
        assignee: { type: "string", description: "Task assignee name or subject ID." },
        unassigned: { type: "boolean", description: "Filter unassigned tasks." },
        active: { type: "boolean", description: "Filter tasks with a live holder." },
        has_handoff: { type: "boolean", description: "Filter tasks that have a handoff." },
        has_delivery: { type: "boolean", description: "Filter tasks that have a delivery." },
        parent_id: { type: "string", description: "Filter subtasks of this parent task ID." },
        branch: { type: "string", description: "Exact branch filter." },
        mr: { type: "string", description: "Linked MR/PR number (!123, #123, or 123)." },
        updated_since: { type: "string", description: "Inclusive ISO timestamp with timezone." },
        updated_before: { type: "string", description: "Exclusive ISO timestamp with timezone." },
        created_since: { type: "string", description: "Inclusive ISO timestamp with timezone." },
        created_before: { type: "string", description: "Exclusive ISO timestamp with timezone." },
        stale_days: { type: "integer", description: "Minimum days since last task update." },
        sort: {
          type: "string",
          enum: ["updated_desc", "updated_asc", "created_desc", "created_asc", "name", "priority", "due"],
          description: "Sort order.",
        },
        limit: { type: "integer", description: "Task page size (1..200)." },
        cursor: { type: "string", description: "Pagination cursor from next_cursor." },
        inbox_limit: { type: "integer", minimum: 1, maximum: 200, description: "Inbox page size (default 20 for section='inbox', 10 for section='all'; 1..200)." },
        inbox_offset: { type: "integer", minimum: 0, maximum: 10000, description: "Number of inbox entries to skip (default 0, max 10000)." },
        inbox_newest_first: { type: "boolean", description: "Order inbox entries newest-first within priority groups (default true); false for oldest-first." },
        inbox_outside: { type: "boolean", description: "Filter inbox entries by outside-source waiting reasons: true for entries waiting on outside/unconfirmed sources only, false for all other waiting reasons." },
        inbox_reason: { type: "string", description: "Exact waiting-reason string copied from an inbox entry's reason field (not a keyword search)." },
        inbox_author_id: { type: "string", description: "Filter inbox entries by author subject ID." },
      },
    },
  },
  {
    name: "everos_current",
    label: "EverOS Current Value",
    description: `Read the settled current value of one property of an entity (entity + attr), with history and open disputes.`,
    parameters: {
      type: "object",
      properties: {
        entity: { type: "string", description: "Entity name or ID." },
        attr: { type: "string", description: "Property name, e.g. owner or timeout." },
        project_id: { type: "string", description: "Actual project ID." },
        scope: { type: "string", description: "Optional scope (e.g. prod, staging)." },
        as_of: { type: "string", description: "Optional ISO timestamp for historical value." },
        session: { type: "string", description: "Agent session ID." },
      },
      required: ["entity", "attr"],
    },
  },
  {
    name: "everos_decide",
    label: "EverOS Decide",
    description:
      "Decide a pending board item when explicitly asked: rule on a dispute/drift card (ref='card:<id>') or confirm/reject an inbox entry (ref='inbox:<id>').",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "'card:<card_id>' or 'inbox:<entry_id>'." },
        id: { type: "string", description: "Shorthand inbox entry ID when ref is omitted." },
        action: {
          type: "string",
          enum: ["confirm", "reject", "pick", "keep_split", "acknowledge", "dismiss"],
          description: "Decision action.",
        },
        confirm: { type: "boolean", description: "For inbox entries when action is omitted (default true)." },
        winner_item_id: { type: "string", description: "Winning item ID for card action='pick'." },
        reason: { type: "string", description: "Rationale for the ruling." },
        edits: { type: "object", additionalProperties: true, description: "Optional inbox edits before confirming." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
    },
  },
  {
    name: "everos_push",
    label: "EverOS Push",
    description:
      "Write (action='push', default) or retract (action='retract' by origin_id) a project-level decision, fact, rule, or verified experience.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["push", "retract"], description: "'push' (default) or 'retract'." },
        content: { type: "string", description: "Complete statement including conditions and exceptions." },
        kind: {
          type: "string",
          enum: ["fact", "decision", "rule", "experience"],
          description: "Item kind (default 'fact').",
        },
        decision_stage: {
          type: "string",
          enum: ["proposed", "accepted", "rejected", "deferred", "superseded"],
          description: "Stage of a decision. Use proposed for a suggestion.",
        },
        stance: {
          type: "string",
          enum: ["propose", "object", "state", "relay", "decide", "retract"],
          description: "Speaker's stance on the decision.",
        },
        topics: { type: "array", items: { type: "string" }, description: "Topic labels." },
        sources: { type: "array", items: { type: "string" }, description: "Supporting source references." },
        corrects_id: { type: "string", description: "Optional item ID corrected by this push." },
        supersedes_id: { type: "string", description: "Optional earlier item ID superseded by this push." },
        valid_from: { type: "string", description: "ISO timestamp with timezone." },
        valid_to: { type: "string", description: "ISO timestamp with timezone." },
        entity: { type: "string", description: "Optional entity name." },
        entity_type: { type: "string", description: "Optional entity type." },
        attr: { type: "string", description: "Optional attribute name." },
        scope: { type: "string", description: "Optional scope (empty for project-wide)." },
        value: { type: "string", description: "Legacy value statement (prefer content)." },
        quote: { type: "string", description: "Verbatim quote." },
        rationale: { type: "string", description: "Rationale." },
        origin_id: { type: "string", description: "Caller origin ID (required for action='retract')." },
        purge: { type: "boolean", description: "For action='retract': permanently purge when true." },
        search_keys: { type: "array", items: { type: "string" }, description: "Search phrases for experiences." },
        boundary: { type: "string", description: "Applicability conditions for experiences." },
        at: { type: "string", description: "When it was said/decided (ISO timestamp with timezone)." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
    },
  },
  {
    name: "everos_wiki_create",
    label: "EverOS Wiki Create",
    description: "Only when explicitly asked, create or reuse a detailed project Wiki page on one topic using team sources.",
    parameters: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Specific topic name." },
        aliases: { type: "array", items: { type: "string" }, description: "Alternative names for this topic." },
        focus: { type: "string", description: "Questions to cover or topic boundaries." },
        refresh: { type: "boolean", description: "Recheck a previously requested topic when explicitly asked." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
      required: ["topic"],
    },
  },
  {
    name: "everos_task",
    label: "EverOS Task",
    description:
      "Create (action='create') or update/claim (action='update') a task on the team board. Verify existing tasks with everos_board(section='tasks') first. Pass project_id and session explicitly.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update"], description: "'create' or 'update'." },
        id: { type: "string", description: "Required for action='update': task ID or name." },
        title: { type: "string", description: "Required for action='create'; optional new title for action='update'." },
        status: {
          type: "string",
          enum: ["todo", "in_progress", "in_review", "blocked", "done", "canceled"],
          description: "For action='update': new task status.",
        },
        evidence: { type: "string", description: "For action='update': PR link, test run, or blocking question." },
        branch: { type: "string", description: "For action='update': git branch." },
        done_when: { type: "string", description: "Acceptance criteria." },
        statement: { type: "string", description: "Task description." },
        parent: { type: "string", description: "For action='create': parent task ID or name." },
        area: { type: "string", description: "Area this task belongs to." },
        owner: { type: "string", description: "Assignee member name or ID." },
        due: { type: "string", description: "Due date (YYYY-MM-DD)." },
        priority: { type: "string", description: "Task priority." },
        link: { type: "string", description: "External link or PR URL." },
        new: { type: "boolean", description: "For action='create': force creation after checking similar open tasks." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
      required: ["action"],
    },
  },
  {
    name: "everos_task_handoff",
    label: "EverOS Task Handoff",
    description:
      "Record a task checkpoint, release this session's hold (release_session=true), transfer the task to a named teammate (to, moving it to pending_handoff), or decline an incoming pending handoff (action='reject', reason=...).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task ID or name." },
        action: {
          type: "string",
          enum: ["handoff", "reject"],
          description: "'handoff' (default) to leave/transfer work; 'reject' to decline a pending handoff and return it to the sender.",
        },
        summary: { type: "string", description: "Required for action='handoff': clear summary of progress, choices, verification, and remaining risks." },
        reason: { type: "string", description: "Required for action='reject': why the pending handoff is declined." },
        release_session: { type: "boolean", description: "Release this session's hold for a same-owner tool switch." },
        dropped: { type: "array", items: { type: "string" }, description: "Approaches tried and dropped with reasons." },
        next: { type: "string", description: "Concrete next step." },
        verified: {
          anyOf: [{ type: "boolean" }, { type: "string" }],
          description: "Checks actually run and results (or boolean).",
        },
        files: { type: "array", items: { type: "string" }, description: "Relevant file paths." },
        branch: { type: "string", description: "Git branch." },
        commit: { type: "string", description: "Latest pushed git commit SHA." },
        to: { type: "string", description: "Target teammate name or ID for transfer." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
      required: ["id"],
    },
  },
  {
    name: "everos_task_deliver",
    label: "EverOS Task Deliver",
    description:
      "Hand in finished work for a task (recording branch, commit, PR, and note) and move the task to review. Call once changes are committed and pushed.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task ID or name." },
        branch: { type: "string", description: "Git branch." },
        commit: { type: "string", description: "Commit hash." },
        pr: { type: "string", description: "PR or MR URL/number." },
        repo: { type: "string", description: "Repository identifier." },
        note: { type: "string", description: "One sentence on what changed or remains." },
        project_id: { type: "string", description: "Actual project ID." },
        session: { type: "string", description: "Agent session ID." },
      },
      required: ["id"],
    },
  },
];

// Bind descriptions at registration. Independent hosts may share this module.
export function nativeTools(locale) {
  const config = loadConfig(process.env, { readOnly: true });
  const guidance = MEMORY_FEEDBACK[resolvePromptLang(config.lang, locale)].tools;
  return NATIVE_TOOLS.map(tool => {
    if (tool.name === "everos_join" && !isConnected(config)) {
      return { ...tool, description: tool.description + " " + joinInstructions(config) };
    }
    if (["memory_search", "read", "current", "navigation"].includes(NATIVE_TO_MCP[tool.name])) {
      return { ...tool, description: tool.description + " " + guidance };
    }
    return tool;
  });
}

function cleanArgs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export { callEngineMcp } from "../../../core/tools/invoke.js";

export async function executeNativeTool(toolName, args, { cwd, hostSessionId, config: providedConfig, signal, switchPrompt, env = process.env, primary = true, parentSession = null } = {}) {
  let config = providedConfig ?? loadConfig(env, {
    readOnly: primary === false || toolName === "everos_status" || toolName === JOIN_TOOL.name,
  });
  const denied = checkToolAllowed(toolName, args, hostSessionId, config, { primary, parentSession });
  if (denied) return { ok: false, text: denied };

  if (toolName === SESSION_PROJECT_TOOL.name) return assignCurrentConversation(args, {config, hostSessionId, cwd, signal});
  if (toolName === SCOPE_TOOL.name) return chooseRecording(args, config, switchPrompt);
  if (toolName === "everos_join") {
    // Never let a model-supplied tool argument overwrite a different saved engine URL.
    const res = await handleInvitation(args, { switchPrompt, config, cwd, env, signal, sessionId: hostSessionId,
      hookGuide: current => inspectAutomation(current).hookGuide });
    return { ok: res.ok, text: res.message };
  }

  const ready = await prepareProjectUse({
    config, env, tool: normalizeToolName(toolName), args, session: hostSessionId, signal, primary, parentSession,
  });
  if (ready.access.deny || ready.pending) return { ok: false, text: ready.access.deny || ready.pending };
  config = ready.config;
  if (PROJECT_TOOLS.some((t) => t.name === toolName)) {
    const scope = projectToolInput(toolName, args, hostSessionId, config, { primary, parentSession });
    if (scope.deny) return { ok: false, text: scope.deny };
    return runWorkspaceTool(toolName, args, { config, cwd, signal, env, sessionId: hostSessionId, ask: switchPrompt, primary, parentSession });
  }

  if (toolName === "everos_status") {
    const live = await runWorkspaceTool(toolName, args ?? {}, { config, cwd, signal, env, sessionId: hostSessionId, primary, parentSession,
      readHooks: (observed, current) => inspectAutomation(current, null, observed) });
    if (args?.view === "onboarding" || !live.ok || live.local || live.firstUse) return live;
    const statusState = live.statusState ?? (() => {
      const fresh = effectiveToolState(config.dataDir, hostSessionId || "unknown", {
        primary, parentSession, connection: connectionKey(config),
      });
      return fresh.ok ? fresh.state : null;
    })();
    if (!statusState) return live;
    const conn = live.text;
    return { ok: true, text: `${conn}\n${statusLine(statusState, config)}` };
  }

  const input = toolName === "everos_project_context"
    ? (args?.project_id ? { project_id: args.project_id } : {})
    : cleanArgs(args);
  return invokeSessionTool(NATIVE_TO_MCP[toolName] ?? toolName, input, { config, cwd, hostSessionId, signal, primary, parentSession });
}
