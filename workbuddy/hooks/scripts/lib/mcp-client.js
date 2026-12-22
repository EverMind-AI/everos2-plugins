// Generic bridges may explicitly relay either legacy metadata format. They
// never inherit a parent assistant's environment or combine two callers.
function context(meta) {
  const turn = meta?.["x-codex-turn-metadata"];
  const session = meta?.["claudecode/sessionId"];
  const prompt = meta?.["claudecode/promptId"];
  if (!turn) return { session, turn: prompt };
  if (session !== undefined || prompt !== undefined) return {};
  return {
    session: turn.thread_id ?? turn.threadId ?? turn.conversation_id,
    turn: turn.turn_id ?? turn.turnId,
    workspaces: turn.workspaces,
  };
}

export const mcpClient = { context };
