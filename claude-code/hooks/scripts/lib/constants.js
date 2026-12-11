/**
 * Every tunable in one place. Nothing here is user-configurable; see config.js
 * for what is. This is the one lib file that differs between the Claude Code
 * and the Codex plugin: the agent name and the command prefix below. Every
 * other file under lib/ that both plugins have is byte-identical
 * (tests/manifests.test.js checks it).
 */

/** The session's agent on the engine (`POST /sessions {agent: {name}}`) and the sender of assistant / tool messages. */
export const AGENT_NAME = "claude-code";
/**
 * How the user types the plugin's commands in this host: Claude Code lists a
 * plugin's commands/ under `/`; Codex has no plugin slash commands, so they are
 * skills, picked with `$` (see commands.js).
 */
export const COMMAND_PREFIX = "/everos:";

/** Where `everos connect` and the desktop app write the engine address and key; `EVEROS_AUTH__CLIENT_CONFIG` overrides it, as for the engine. */
export const DEFAULT_CLIENT_CONFIG = "~/.config/everos2/client.json";

/** SessionStart's one call (`GET /me`): it only has to tell "memory works" from "memory is off". */
export const ME_TIMEOUT_MS = 2000;

/**
 * Recall budget. A warm search is well under a second, so this is almost never
 * spent; what it buys is the tail, and a recall that times out costs the whole
 * feature for that turn. The maximum is 7 s because resolving the anchors runs
 * git before this deadline starts, inside the 30 s UserPromptSubmit timeout.
 */
export const RECALL_DEADLINE_MS = 5000;
export const RECALL_DEADLINE_MIN_MS = 500;
export const RECALL_DEADLINE_MAX_MS = 7000;
/** Memories asked of `POST /memories/search` per prompt; the engine ranks them. */
export const SEARCH_LIMIT = 8;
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
export const MIN_QUERY_TOKENS = 3;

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
/** How much of a prompt is kept as the key capture matches user messages on (Codex). */
export const PROMPT_KEY_MAX_CHARS = 2000;
/** Open turns whose prompt is remembered, per session (Codex). */
export const STATE_MAX_PROMPTS = 20;

// The closing assistant entry lands a fraction of a second after Stop fires,
// so this budget (10 x 200ms = 2s) has to outlast that flush. It sits well
// inside the 20s capture deadline and the 30s host hook timeout.
export const TRANSCRIPT_READ_ATTEMPTS = 10;
export const TRANSCRIPT_READ_DELAY_MS = 200;
