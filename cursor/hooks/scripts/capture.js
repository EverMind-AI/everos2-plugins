#!/usr/bin/env node
import { loadConfig } from "./lib/config.js";
import { sessionEvent } from "./lib/host-input.js";
import { runHook } from "./lib/hook-io.js";
import { captureLatest } from "./lib/latest.js";

runHook("stop", async (input, { debug }) => {
  if (!sessionEvent(input).primary) {
    debug("stop skipped (subagent session)");
    return undefined;
  }
  const sessionId = input.session_id;
  if (!sessionId || sessionId === "unknown") return undefined;
  return captureLatest(input, loadConfig(), debug);
});
