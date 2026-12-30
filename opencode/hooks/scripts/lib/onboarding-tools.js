import { onboardingView } from "./onboarding-feedback.js";
import { signInCommand } from "./onboarding-api.js";

// The model can request an operation. A user selection is only accepted
// through the host interaction port, never a boolean in these schemas.
export const JOIN_TOOL = {
  name: "everos_join",
  description: `Connect or join only on request. Quotes and questions are not consent. For each new console connection message, even if an older link is pending, pass the latest exact link once with action=join and any displayed project and target. Leave identity changes and consent to the person. An invitation never authorizes history import or personal uploads. Keep raw links private. Show only a plugin-provided clickable local fallback when opening fails. Prefer a visible in-app browser. Set browser=system only when this chat has no usable in-app browser. Follow CONNECT.md for confirmation and approval. Use connect for no target, ${signInCommand} for a selected sign-in, connections for saved accounts.`,
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      view: onboardingView,
      language: { type:"string", enum:["zh","en"], description:"Current conversation language." },
      code: { type: "string", description: `The original invitation URL, a requested service address, connect, ${signInCommand} or connections. Never ask for a key or a personal code in chat.` },
      action: { type: "string", enum: ["inspect", "join", "join_only"], description: "Inspect without applying, join and connect, or only join without connecting this assistant." },
      browser: { type: "string", enum: ["in_app", "system"], description: "Use in_app for a visible assistant browser. Choose system before joining only if unavailable. Never retry the invitation to change browsers." },
      expectedTarget: { type: "string", description: "Exact target name or service host with port and path shown in the invitation." },
      expectedProject: { type: "string", description: "Exact project name shown in the invitation. Omit for ordinary membership." },
      name: { type: "string", description: "Display name supplied by the person if requested. Never used to claim an identity." },
      email: { type: "string", description: "Optional contact information, never proof of identity." },
      cwd: { type: "string", description: "Current workspace directory, when available." },
    },
    required: ["code"],
  },
};

export function joinParameters(args) {
  if (!args || Object.entries(args).some(([key, value]) =>
      !Object.hasOwn(JOIN_TOOL.inputSchema.properties, key) || typeof value !== "string") ||
      (args.view !== undefined && args.view !== "onboarding") ||
      (args.language !== undefined && !["zh","en"].includes(args.language)) ||
      !args.code || (args.browser !== undefined && !JOIN_TOOL.inputSchema.properties.browser.enum.includes(args.browser)) ||
      (args.action !== undefined && !JOIN_TOOL.inputSchema.properties.action.enum.includes(args.action))) {
    throw new TypeError("Invalid invitation request");
  }
  return { rawCode: args.code, review: true, force: false,
    action: args.action ?? "join", expectedProject: args.expectedProject,
    expectedTarget: args.expectedTarget, name: args.name ?? null, email: args.email ?? null };
}

export const SESSION_PROJECT_TOOL = {
  name: "everos_session_project",
  description: "Only when the user explicitly assigns the current conversation to a project, including the from-now-on choice of sync PROJECT. Resolve the exact project ID first. Never use this for a project question, an invitation, a single note or history import. This cannot reassign a saved conversation, change the user's recording setting, bind a folder or copy earlier messages.",
  inputSchema: { type: "object", additionalProperties: false, required: ["project_id"],
    properties: { project_id: { type: "string", description: "Verified target project ID" } } },
};

export const SCOPE_TOOL = {
  name: "everos_recording_settings",
  description: "Only on an explicit request, let the person choose whether to enable or disable personal memory outside team projects for their account. This never imports history. An assistant cannot answer the prompt for them.",
  inputSchema: { type: "object", additionalProperties: false,
    properties: { setting: { type: "string", enum: ["outside_projects"] } }, required: ["setting"] },
};
