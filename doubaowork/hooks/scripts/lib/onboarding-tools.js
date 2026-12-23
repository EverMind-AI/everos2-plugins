import { signInCommand } from "./onboarding-api.js";

// The model can request an operation. A user selection is only accepted
// through the host interaction port, never a boolean in these schemas.
export const JOIN_TOOL = {
  name: "everos_join",
  description: `Use the original invitation only when the user asks to join. A quote or question is not consent. For an invitation, inspect the target before joining. Pass the exact displayed project and target when supplied. Joining a project does not need a second yes. Never treat an invitation as consent to switch an account, import history or enable personal memory. Ordinary first membership may require the person. awaiting_confirmation only prepares a private page. No application submitted. Do not claim an opened browser, approval, or a new session binding. Use a browser tool once if available. Otherwise direct the user to the private link in this tool result. If hidden, the original invitation opens a web-only join. Never repeat links in chat, commands or logs. Only pending_approval means an application is awaiting an admin. Never poll, reapply or ask the user to report approval. For no target use connect, for a selected sign-in use ${signInCommand}, to manage saved connections use connections. Follow CONNECT.md.`,
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      code: { type: "string", description: `The original invitation URL, a requested service address, connect, ${signInCommand} or connections. Never ask for a key or a personal code in chat.` },
      action: { type: "string", enum: ["inspect", "join", "join_only"], description: "Inspect without applying, join and connect, or only join without connecting this assistant." },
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
      !args.code || (args.action !== undefined && !JOIN_TOOL.inputSchema.properties.action.enum.includes(args.action))) {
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
  description: "Only on an explicit request, let the person choose whether to record personal conversations outside projects or remove a legacy limit on writable projects. This never imports history. An assistant cannot answer the prompt for them.",
  inputSchema: { type: "object", additionalProperties: false,
    properties: { setting: { type: "string", enum: ["outside_projects", "writable_projects"] } }, required: ["setting"] },
};
