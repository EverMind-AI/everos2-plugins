#!/usr/bin/env node
import { runHook } from "../hooks/hook-io.js";
import { sessionNotice } from "../../../core/tools/notice.js";
import { OVERLAP_NOTICE, claimOverlapNotice, nativeMemoryState } from "./native-memory.js";

// One line: where this session goes (uploaded or not, into which project), or,
// once, that memory is off for it - the one thing fail-open must never make
// silent. Nothing is opened here: the session is opened on the engine by the
// first recall or capture. Codex shows it with the first prompt.
runHook("SessionStart", async (input, ctx) => {
  const { message, on, context } = await sessionNotice(input, ctx);
  const lines = message ? [message] : [];
  // Codex's own memory injects ~27,500 characters at session start. Running
  // both is a choice; say so once so it is made rather than discovered.
  if (on && nativeMemoryState() === "on" && claimOverlapNotice(ctx.config.dataDir)) lines.push(OVERLAP_NOTICE);
  if (!lines.length && !context) return undefined;
  // in a project, the agent is also told how to work beside its teammates
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
