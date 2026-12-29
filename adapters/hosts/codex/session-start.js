#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../hooks/hook-io.js";
import { sessionNotice } from "../../../core/tools/notice.js";
import { OVERLAP_NOTICE, claimOverlapNotice, nativeMemoryState } from "./native-memory.js";
import { inspectSubagentTranscript, isEphemeralHookInput } from "./transcript.js";

// One line: where this session goes (uploaded or not, into which project), or,
// once, that memory is off for it - the one thing fail-open must never make
// silent. Nothing is opened here: the session is opened on the engine by the
// first recall or capture. Codex shows it with the first prompt.
runHook("SessionStart", async (input, ctx) => {
  const ev = sessionEvent(input);
  const info = ev.primary && !isEphemeralHookInput(input)
    ? await inspectSubagentTranscript(input.transcript_path, input, ev.parentSessionId)
    : null;
  if (!ev.primary || !ev.id || ev.id === "unknown" || isEphemeralHookInput(input) || info?.isSubagent || info?.unresolved) {
    ctx.debug("SessionStart: skipping subagent, ephemeral, unidentified, or unresolved session");
    return undefined;
  }
  const config = loadConfig();
  const { message, on, context } = await sessionNotice(input, { ...ctx, config, startupDisplay: true });
  const lines = message ? [message] : [];
  // Codex's own memory injects ~27,500 characters at session start. Running
  // both is a choice; say so once so it is made rather than discovered.
  if (on && nativeMemoryState() === "on" && claimOverlapNotice(config.dataDir)) lines.push(OVERLAP_NOTICE);
  if (!lines.length && !context) return undefined;
  // in a project, the agent is also told how to work beside its teammates
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
