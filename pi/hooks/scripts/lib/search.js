import { SEARCH_TIERS, SEARCH_TRACKS } from "./constants.js";

export const PERSONAL_SEARCH_GUIDANCE =
  "For personal conversations, preferences or facts the user previously told you, set track='chat' and omit project_id, even in a repository. " +
  "If a personal lookup on the default work track misses, check chat once without project_id. " +
  "Respect an explicitly requested track and scope. Do not switch modes or add projects to retry.";

export const PROJECT_ID_OR_LIST = {
  anyOf: [
    { type: "string" },
    { type: "array", items: { type: "string" } },
  ],
};

export const SEARCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string", description: "Natural-language search query." },
    top_k: { type: "integer", description: "Maximum number of results to return (default 20)." },
    project_id: {
      ...PROJECT_ID_OR_LIST,
      description:
        "Omit for personal memories only; pass 'current', a project ID, or a list of project IDs for personal plus team knowledge and group chats; pass '*' for all readable projects.",
    },
    track: { type: "string", enum: SEARCH_TRACKS, default: "work", description: "Use chat for personal conversations, preferences and previously shared facts. Use work for work records (default)." },
    types: {
      type: "array",
      items: { type: "string" },
      description: "Optional filter of memory or collab kinds (e.g. ['chunk'] or ['item', 'wiki']).",
    },
    tier: { type: "string", enum: SEARCH_TIERS, default: "medium", description: "Retrieval tier (default medium)." },
    agent_id: { type: "string", description: "Optional agent filter." },
    paths: { type: "array", items: { type: "string" }, description: "Relevant repository file paths." },
    audience: { type: "array", items: { type: "string" }, description: "Other subjects the answer is also for." },
    filters: {
      type: "object",
      additionalProperties: true,
      description: "Recursive AND/OR filter over session_id, timestamp, and sender_id.",
    },
    caller_session_id: { type: "string", description: "Calling engine session ID." },
  },
  required: ["query"],
};

// Validate before forwarding even when the host skips schema validation.
export function searchInput(args, config) {
  const input = { tier: config.tier ?? "medium", track: config.track ?? "work", ...args };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(SEARCH_SCHEMA.properties, key)) return { error: "Unsupported memory_search argument." };
  }
  if (!SEARCH_TIERS.includes(input.tier)) return { error: "Expected tier light, medium or heavy." };
  if (!SEARCH_TRACKS.includes(input.track)) return { error: "Expected track chat or work." };
  return { input };
}
