import path from "node:path";

// Reader reuse does not imply permission to use another assistant's archive.
export function historyRoots(home, env = process.env) {
  return {
    "claude-code": env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
    codex: env.CODEX_HOME || path.join(home, ".codex"),
    antigravity: path.join(home, ".gemini", "antigravity-cli"),
    pi: env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"),
    opencode: env.OPENCODE_DB || (env.OPENCODE_DATA
      ? env.OPENCODE_DATA
      : path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode")),
    dsh: env.DSH_HOME || path.join(home, ".dsh"),
    hermes: env.HERMES_HOME || path.join(home, ".hermes"),
    cursor: path.join(home, ".cursor"),
    doubaowork: path.join(home, "Library/Application Support/DoubaoWork"),
    qwenwork: path.join(home, ".qwenworkcn"),
    workbuddy: env.WORKBUDDY_CONFIG_DIR || path.join(home, ".workbuddy-ai"),
  };
}

// Existing state directories may predate the current assistant ID.
export const hostDirs = {
  "claude-code": "claude",
  codex: "codex",
  antigravity: "agy",
  pi: "pi",
  opencode: "opencode",
  dsh: "dsh",
  hermes: "hermes",
  cursor: "cursor",
  workbuddy: "workbuddy",
  doubaowork: "doubaowork",
  qwenwork: "qwenwork",
};
