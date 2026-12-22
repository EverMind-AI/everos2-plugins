import { mcpClient } from "./mcp-client.js";

// Only the installed client's adapter can supply session and workspace facts.
const context = mcpClient.context ?? (() => ({}));

function callerSession(meta) {
  const id = context(meta).session;
  return typeof id === "string" && /^[a-zA-Z0-9_:.~-]{1,256}$/.test(id) ? id : undefined;
}

function workspace(meta, validate) {
  const ws = context(meta).workspaces;
  if (!ws || typeof ws !== "object" || Array.isArray(ws)) return null;
  const dirs = Object.keys(ws).map(validate).filter(Boolean);
  return dirs.length === 1 ? dirs[0] : null;
}

export const mcpContext = {
  callerSession, workspace,
  callerTurn: meta => context(meta).turn,
  directory: () => context().directory,
};
