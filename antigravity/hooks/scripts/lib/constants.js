/**
 * Every tunable in one place. Nothing here is user-configurable; see config.js
 * for what is. This is the one lib file that differs between the Claude Code
 * and the Codex plugin: the agent name and the command prefix below. Every
 * other file under lib/ that both plugins have is byte-identical
 * (tests/manifests.test.js checks it).
 */

/** The session's agent on the engine (`POST /sessions {agent: {name}}`) and the sender of assistant / tool messages. */
export const AGENT_NAME = "antigravity";
/**
 * How the user types the plugin's commands in this host: Claude Code lists a
 * plugin's commands/ under `/`; Codex has no plugin slash commands, so they are
 * skills, picked with `$` (see commands.js).
 */
export const COMMAND_PREFIX = "/everos-";

/** Where `everos_join` and the desktop app write the engine address and key; `EVEROS_AUTH__CLIENT_CONFIG` overrides it, as for the engine. */
export const DEFAULT_CLIENT_CONFIG = "~/.config/everos2/client.json";
/** User-facing plugin preferences (memory mode, language); `EVEROS_PLUGIN_CONFIG` overrides it. */
export const DEFAULT_PLUGIN_CONFIG = "~/.config/everos2/plugin.json";

export const SEARCH_TIERS = ["light", "medium", "heavy"];
export const SEARCH_TRACKS = ["chat", "work"];
export const MEMORY_MODES = ["all", "agent_memory"];
export const DEFAULT_MEMORY_MODE = "all";
export const LANG_MODES = ["auto", "zh", "en"];
export const DEFAULT_LANG = "auto";
/** AgentMemory's five engine memory types (`everos.algo.agent.stored.TYPES`). */
export const AGENT_MEMORY_TYPES = ["agent_node", "constraint_context", "state", "constraint", "experience"];
/** AgentMemory leaf types counted toward automatic consolidation (excludes container nodes). */
export const AGENT_LEAF_TYPES = ["state", "experience", "constraint"];

/**
 * Automatic AgentMemory consolidation trigger thresholds:
 * - Immediate when >= 200 new daytime leaf memories accumulate since the last run;
 * - Idle when >= 30 new daytime leaf memories accumulate and > 4 h pass with no activity.
 */
export const CONSOLIDATE_LEAF_COUNT = 200;
export const CONSOLIDATE_IDLE_LEAF_COUNT = 30;
export const CONSOLIDATE_IDLE_MS = 4 * 60 * 60 * 1000;
export const CONSOLIDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const CONSOLIDATE_TIMEOUT_MS = 3000;
export const CONSOLIDATE_FAIL_COOLDOWN_MS = 15 * 60 * 1000;

/** SessionStart's one call (`GET /me`): it only has to tell "memory works" from "memory is off". */
export const ME_TIMEOUT_MS = 2000;

/**
 * Both modes can run AgentMemory's two decision stages. Keep the maximum
 * deadline below the 30 s hook timeout to leave room for local work.
 */
export const RECALL_DEADLINE_MS = 15000;
export const RECALL_DEADLINE_MIN_MS = 500;
export const RECALL_DEADLINE_MAX_MS = 25000;
/** Maximum search results per prompt, including group headers, before local deduplication. */
export const SEARCH_LIMIT = 100;
/** Ask for the profile on the first recall of a session and every N recalls after it (a compaction drops it from the window). */
export const PROFILE_EVERY_RECALLS = 10;

/** Opening the session and every `/memories/add` batch of one turn share this. */
export const CAPTURE_DEADLINE_MS = 20000;
/**
 * How long a seal waits for its answer. Ending a session only closes it and
 * queues its extraction, so the answer is quick; the budget is short because
 * the host kills a session-end hook within a few seconds of exit.
 */
export const FLUSH_DISPATCH_MS = 1500;
/**
 * A command that calls the engine (upload off ends the session): the user is
 * waiting for the answer, inside the 30 s
 * UserPromptSubmit timeout.
 */
export const COMMAND_DEADLINE_MS = 5000;
/** Full-history sync may send several batches inside the 30 s hook timeout. */
export const SYNC_DEADLINE_MS = 25000;

/**
 * A turn's activity report (`POST /collab/projects/{id}/activity`) runs after
 * its messages are stored, inside the same Stop hook: each git command it runs
 * gets GIT_TIMEOUT_MS, the request ACTIVITY_DEADLINE_MS.
 */
export const ACTIVITY_DEADLINE_MS = 3000;
export const GIT_TIMEOUT_MS = 1500;
/** The engine keeps at most 300 changed files per session. */
export const ACTIVITY_MAX_PATHS = 300;
/** How much of a session's first request is told to the team as what it works on. */
export const INTENT_MAX_CHARS = 300;

/** The engine takes 1000 messages per request; half leaves room for large tool results. */
export const ADD_MAX_MESSAGES = 500;
export const TOOL_RESULT_MAX_CHARS = 20000;
/** `message_id` is at most 128 characters on the engine. */
export const MESSAGE_ID_MAX_LEN = 128;

export const QUERY_MAX_CHARS = 500;
/** Engine `SearchIn.query` hard limit (characters) for structured AgentMemory envelopes. */
export const AGENT_QUERY_MAX_CHARS = 4096;
export const MIN_QUERY_TOKENS = 3;

/** Token-based injection budgets for `<everos_memory>`. */
export const BLOCK_MAX_TOKENS = 6000;
export const SAID_MAX_TOKENS = 1000;
export const ITEM_MAX_TOKENS = 80;

/**
 * A published Claude artifact is kept as a document of the session's project:
 * its page read and uploaded, a 409 (the previous version still being read)
 * tried again after a pause, all inside one budget under the 30 s hook timeout.
 */
export const ARTIFACT_DEADLINE_MS = 20000;
export const ARTIFACT_RETRY_DELAY_MS = 1500;
export const ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;
export const ARTIFACT_SOURCE_TYPE = "claude_artifact";

export const STATE_TTL_DAYS = 30;
/** Lock wait budget for ordinary cache/ledger updates vs explicit user switches (/off, /on). */
export const STATE_LOCK_TIMEOUT_MS = 150;
export const STATE_COMMAND_LOCK_TIMEOUT_MS = 500;
/** How much of a prompt is kept as the key capture matches user messages on (Codex). */
export const PROMPT_KEY_MAX_CHARS = 2000;
/** Open turns whose prompt is remembered, per session (Codex). */
export const STATE_MAX_PROMPTS = 20;
/** Maximum committed message ids, authorized turn ids, compaction ids, and ledger entries kept in local session state. */
export const STATE_MAX_COMMITTED_IDS = 8;
export const STATE_MAX_ALLOWED_TURNS = 200;
export const STATE_MAX_COMPACTIONS = 100;
export const STATE_MAX_LEDGER_IDS = 500;

// The closing assistant entry lands a fraction of a second after Stop fires,
// so this budget (10 x 200ms = 2s) has to outlast that flush. It sits well
// inside the 20s capture deadline and the 30s host hook timeout.
export const TRANSCRIPT_READ_ATTEMPTS = 10;
export const TRANSCRIPT_READ_DELAY_MS = 200;
