#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../../../ports/hook-io.js";
import * as transcript from "../../../ports/transcript.js";
import { sessionNotice } from "../../../core/tools/notice.js";

// One line: where this session goes (uploaded or not, into which project), or,
// once, that memory is off for it - the one thing fail-open must never make
// silent. Nothing is opened here: the session is opened on the engine by the
// first recall or capture.
// In a project, the agent is also told how to work beside its teammates.
runHook("SessionStart", async (input, ctx) => {
  const ev = sessionEvent(input);
  if (!ev.primary || !ev.id || ev.id === "unknown") {
    ctx.debug("SessionStart: skipping subagent or unidentified session");
    return undefined;
  }
  if (typeof transcript.inspectSubagentTranscript === "function") {
    const info = await transcript.inspectSubagentTranscript(input.transcript_path, input, ev.parentSessionId);
    if (info?.isSubagent || info?.unresolved) {
      ctx.debug("SessionStart: skipping subagent or unresolved session");
      return undefined;
    }
  } else if (await transcript.isSubagentTranscript?.(input.transcript_path, input)) {
    ctx.debug("SessionStart: skipping subagent session");
    return undefined;
  }
  const config = loadConfig();
  const { message, context } = await sessionNotice(input, { ...ctx, config, startupDisplay: true });
  const lines = [message].filter(Boolean);
  if (!lines.length && !context) return undefined;
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
