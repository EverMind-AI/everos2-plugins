import { useChinese } from "../../../core/connection/connection-summary.js";

import { reviewProjectChoice } from "../interaction/workspace-review.js";

export const mcpClient = {
  async projectDecline(result, prompt, signal) {
    // Codex may decline non-empty forms before displaying them. Never retry
    // a reasoned refusal or treat a bare decline as evidence of consent.
    const meta = result._meta;
    if (meta?.approvals_reviewer === "user") return "cancel";
    if (meta?.approvals_reviewer !== "auto_review") return "unanswered";
    if (Object.keys(meta).length !== 1 || result.content != null) return "cancel";
    return reviewProjectChoice(prompt, signal);
  },
  inspectHooks,
  async guardHandoff(input, config, tool, args) {
    if (!/^task(?:_|$)/.test(tool) || !input.turn_id) return null;
    const { guardHandoff } = await import("./handoff-window.js");
    return guardHandoff(input, config, args);
  },
  context(meta) {
    const turn = meta?.["x-codex-turn-metadata"];
    return {
      session: turn?.thread_id ?? turn?.threadId ?? turn?.conversation_id ?? process.env.CODEX_THREAD_ID,
      turn: turn?.turn_id ?? turn?.turnId,
      workspaces: turn?.workspaces,
    };
  },
  requiresExplicitWrite: true,
  // PreToolUse applies a rewrite only with this explicit decision.
  formatUpdatedInput: updatedInput => ({ permissionDecision: "allow", updatedInput }),
};

async function inspectHooks(config, clientInfo, cwd) {
  try {
    const { codexSurface, readHookStatus, hookGuidance } = await import("./hook-status.js");
    const surface = codexSurface(clientInfo, process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE);
    const hooks = await readHookStatus(cwd);
    return { hooks, hookSurface: surface, hookGuide: hookGuidance(hooks, surface, useChinese(config)) };
  } catch {
    // A missing component during an update must not turn a completed join into a failure.
    return { hooks: "not_verified", hookSurface: "unknown" };
  }
}
