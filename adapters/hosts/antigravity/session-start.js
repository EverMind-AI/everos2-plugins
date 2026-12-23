#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "./hook-io.js";
import { sessionNotice } from "../../../core/tools/notice.js";

runHook("SessionStart", async (input, ctx) => {
  if (!sessionEvent(input).primary || input._identityUnresolved || !input.session_id || input.session_id === "unknown") {
    ctx.debug("SessionStart: skipping subagent, unresolved, or unidentified session");
    return undefined;
  }
  const config = loadConfig();
  const { message, context } = await sessionNotice(input, { ...ctx, config });
  const lines = [message].filter(Boolean);
  if (!lines.length && !context) return undefined;
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
