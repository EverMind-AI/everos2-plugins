#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "./hook-io.js";
import { captureLatest } from "./latest.js";

runHook("stop", async (input, { debug }) => {
  if (!sessionEvent(input).primary) {
    debug("stop skipped (subagent session)");
    return undefined;
  }
  const sessionId = input.session_id;
  if (!sessionId || sessionId === "unknown") return undefined;
  return captureLatest(input, loadConfig(), debug);
});
