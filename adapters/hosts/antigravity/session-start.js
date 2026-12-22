#!/usr/bin/env node
import { runHook } from "./hook-io.js";
import { sessionNotice } from "../../../core/tools/notice.js";

runHook("SessionStart", async (input, ctx) => {
  const { message, context } = await sessionNotice(input, ctx);
  const lines = [message].filter(Boolean);
  if (!lines.length && !context) return undefined;
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
