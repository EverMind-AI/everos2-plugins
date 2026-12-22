#!/usr/bin/env node
import { runHook } from "../../../ports/hook-io.js";
import { sessionNotice } from "../../../core/tools/notice.js";

// One line: where this session goes (uploaded or not, into which project), or,
// once, that memory is off for it - the one thing fail-open must never make
// silent. Nothing is opened here: the session is opened on the engine by the
// first recall or capture.
// In a project, the agent is also told how to work beside its teammates.
runHook("SessionStart", async (input, ctx) => {
  const { message, context } = await sessionNotice(input, ctx);
  const lines = [message].filter(Boolean);
  if (!lines.length && !context) return undefined;
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
