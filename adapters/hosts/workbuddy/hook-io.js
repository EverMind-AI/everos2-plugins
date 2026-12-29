import fs from "node:fs/promises";
import path from "node:path";
import { sessionEvent } from "#everos/host-input";
import { runHook as runBaseHook } from "../hooks/hook-io.js";
import { parseCommand } from "../../../core/tools/command-input.js";
import { privateInput } from "../../../core/onboarding/private-input.js";
import { routeHandoff } from "./mcp-client.js";
import { userText } from "./transcript.js";

const isWorkspace = cwd => typeof cwd === "string" && path.isAbsolute(cwd) && path.resolve(cwd) !== "/";

// Desktop can send "/" before a task has a workspace. Once the shared core
// pins that first destination, later events cannot safely change projects.
async function turnWorkspace(input) {
  if (!input.transcript_path || !input.session_id) return;
  const text = await fs.readFile(input.transcript_path, "utf8").catch(() => "");
  const lines = text.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { return; }
    if (row?.isSidechain === true) continue;
    if (row?.type !== "message" || row.role !== "user") continue;
    if (row.sessionId !== input.session_id || !isWorkspace(row.cwd)) return;
    if (input.prompt_id && input.prompt_id !== row.id) return;
    return row.cwd;
  }
}

export function runHook(event, handler) {
  return runBaseHook(event, async (input, ctx) => {
    if (!sessionEvent(input).primary && ["SessionStart", "Stop", "SessionEnd", "PreCompact"].includes(event)) {
      ctx.debug(`${event}: skipping subagent session`);
      return undefined;
    }
    if (event === "UserPromptSubmit") {
      const handoff = await routeHandoff(input, ctx.config);
      if (handoff) return handoff;
    }
    if (isWorkspace(input.cwd) || !["SessionStart", "UserPromptSubmit", "Stop"].includes(event)) {
      return handler(input, ctx);
    }
    if (event === "Stop") {
      // Defer even the routing metadata until the core has checked eligibility.
      return handler(input, { ...ctx, resolveWorkspace: () => turnWorkspace(input) });
    }
    if (event === "UserPromptSubmit") {
      const prompt = userText(input.prompt ?? "");
      if (privateInput(prompt) || ["off", "on", "personal", "profile", "confirm", "web"].includes(parseCommand(prompt)?.name)) {
        return handler(input, ctx);
      }
    }
    ctx.debug("WorkBuddy workspace unavailable; deferring automatic memory.");
  });
}
