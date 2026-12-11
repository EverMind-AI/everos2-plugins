#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { sessionNotice } from "./lib/notice.js";

runHook("sessionStart", async (input, ctx) => {
  const { message, context } = await sessionNotice(input, ctx);
  const lines = [message].filter(Boolean);
  if (!lines.length && !context) return undefined;
  return { ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { additionalContext: context } : {}) };
});
