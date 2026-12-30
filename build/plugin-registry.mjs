// Register each assistant once. Packaging, browser handoff, the CLI and OSS
// validation share the IDs. Only JS hosts need module and hook bindings.
export const hosts = {
  codex: {
    name: "Codex", prefix: "$everos:", controls: true, filterSetup: true, builtinBrowser: true,
    mcpClient: true, root: ["hook-status"], hooks: ["capture", "recall", "session-start"], stop: true, local: ["native-memory", "handoff-window", "chat-review"],
  },
  "claude-code": {
    name: "Claude Code", prefix: "/everos:", controls: true, filterSetup: true,
    mcpClient: true, hooks: ["artifact", "recall"], local: ["new-chat"], stop: true, prompt: true, transcript: "hooks/prompt-transcript",
  },
  cursor: {
    name: "Cursor", prefix: "/everos:", generic: true,
    hooks: ["capture", "flush", "recall", "session-start", "tool-guard"], local: ["hook-io", "latest", "new-chat"],
  },
  antigravity: {
    name: "Antigravity", prefix: "/everos-", generic: true,
    hooks: ["capture", "recall", "session-start", "tool-guard"], local: ["hook-io", "new-chat"],
  },
  opencode: {
    name: "OpenCode", prefix: "/everos:", generic: true, native: true, root: ["index", "tui", "tui-verify"], local: ["zod-schema"],
  },
  pi: {
    name: "Pi", prefix: "/everos ", generic: true, native: true, embedded: true, root: ["index"], local: ["history-ids"],
  },
  dsh: { name: "DSH", prefix: "/everos-", generic: true, native: true, root: ["index"] },
  workbuddy: {
    name: "WorkBuddy", mcpClient: true, prefix: "everos ", filterSetup: true, foregroundHistory: true, managed: true,
    hooks: ["recall"], stop: true, prompt: true, wrapIO: true, genericReader: true, local: ["shared"],
  },
  doubaowork: {
    name: "Doubao Work", prefix: "everos ", filterSetup: true, foregroundHistory: true, managed: true,
    personalZip: true, root: ["bridge.mjs", "probe.mjs"], hooks: ["hook.mjs"], stop: true,
    local: ["trajectory.mjs"], transcript: "hooks/prompt-transcript",
  },
  qwenwork: {
    name: "QwenWork", mcpClient: true, wrapIO: true, prefix: "everos ", filterSetup: true, foregroundHistory: true, managed: true,
    hooks: ["recall"], stop: true, prompt: true, bilingualSkills: true, local: ["flash.mjs", "new-chat"], baseTranscript: "hooks/prompt-transcript",
  },
};
export const assistants = { ...hosts, hermes: { name: "Hermes", prefix: "/everos:" } };
// A live hook reader does not imply support for scanning a history archive.
export const historyHosts = Object.keys(assistants).filter(id => assistants[id].history !== false);

// Sharing a transcript format never shares a data directory or identity.
export function historyReaderFor(host) {
  return Object.hasOwn(hosts, host) ? hosts[host].historyReader ?? host : host;
}

export const modules = {
  "adapters/services/cloud": ["endpoints", "claim-api", "gateway-service"],
  "adapters/services/self-hosted": ["review-api", "instance-service", "instance-claim"],
  "adapters/hosts/interaction": ["join-review", "workspace-review", "join-switch", "pairing-worker", "profile-review"],
  "adapters/services/invitations": ["invite-code", "invite-exchange", "input-api", "input-format", "identity", "invite-protocol"],
  "compat": ["application-api", "approval-binding", "pairing", "pairing-store", "profile-choice", "connection", "join", "member-review"],
  "core/connection": ["profile-policy.cjs", "switch-connection", "connection-policy", "connect", "connection-summary", "profile-menu", "profiles"],
  "core/onboarding": ["feedback-text", "onboarding-feedback", "browser-login", "browser-claim", "submit-review", "start-pairing", "redeem-invite", "join-transaction", "complete-invitation", "review-invitation", "handle-invitation", "invitation-setup", "claim-credential", "onboarding-outcome", "onboarding-tools", "private-input", "pending-join"],
  "core/project": ["anchors", "local-links", "project-init", "project-tools", "activity", "connectors", "introduction"],
  "core/memory": ["capture-policy", "agent-memory", "agent-query", "compaction", "consolidate", "feedback", "generic-capture", "progress", "query", "project-summary", "recall", "recording", "session", "session-policy"],
  "core/history": ["history-owner", "sync-history"],
  "core/tools": ["invoke", "tool-access", "command-input", "commands", "session-project", "notice", "search", "workspace"],
  "ports": ["constants"],
  "infra": ["http", "loopback", "profile-access", "local-identity", "application-store", "history-manifest", "consolidation-store", "git", "config", "profile-store.cjs", "state", "state-data", "tokens"],
  "adapters/services": ["results", "client-view", "memory-api", "onboarding-api", "website", "registry", "mcp-transport", "project-api", "service-errors", "everos", "engine-status", "service"],
  "adapters/hosts/common": ["join-input", "host-input", "installation", "automation", "credentials", "interaction", "render", "switch-prompt", "web-login"],
  "adapters/hosts/generic": ["generic-transcript", "generic-turn", "native-tools", "tool-guard-core"],
};
export const lib = "hooks/scripts/lib/";

function bindHost(items, host) {
  const { root = [], hooks = [], local = [], stop, prompt, managed, genericReader,
    wrapIO, transcript, baseTranscript } = hosts[host];
  const add = (dir, name, source = "adapters/hosts/" + host) => {
    const file = name.endsWith(".mjs") ? name : name + ".js";
    const output = dir + file;
    if (items.has(output)) throw Error("Duplicate output " + output);
    items.set(output, source + "/" + file);
  };
  if (stop) {
    for (const name of ["flush", "tool-guard"]) add("hooks/scripts/", name, "adapters/hosts/hooks");
    add(lib, "stop", "adapters/hosts/hooks");
    items.set(lib + (wrapIO ? "base-hook-io.js" : "hook-io.js"), "adapters/hosts/hooks/hook-io.js");
    if (wrapIO) add(lib, "hook-io");
    add(lib, "capture-turn", "core/memory");
    add(lib, "published-document", "core/memory");
  }
  if (prompt) {
    items.set("hooks/scripts/capture.js", "adapters/hosts/hooks/prompt-capture.js");
    add("hooks/scripts/", "session-start", "adapters/hosts/hooks");
  }
  if (managed) {
    items.set("install.mjs", "adapters/hosts/" + host + "/install.mjs");
    items.set("runtime.mjs", "adapters/hosts/desktop/runtime.mjs");
    items.set("desktop-skills.mjs", "adapters/hosts/desktop/skills.mjs");
    add(lib, "tool-events", "adapters/hosts/desktop");
    if (!genericReader) add(lib, "generic-turn", "adapters/hosts/generic");
  }
  if (genericReader) {
    for (const name of ["generic-turn", "generic-transcript"]) add(lib, name, "adapters/hosts/generic");
  }
  if (baseTranscript) items.set(lib + "base-transcript.js", "adapters/hosts/" + baseTranscript + ".js");
  for (const name of root) add("", name);
  for (const name of hooks) add("hooks/scripts/", name);
  items.set(lib + "transcript.js", "adapters/hosts/" + (transcript ?? host + "/transcript") + ".js");
  for (const name of local) add(lib, name);
}
export function entries(host) {
  const options = hosts[host];
  const items = new Map();
  if (options) {
    for (const [directory,names] of Object.entries(modules)) {
      if (directory.endsWith("/generic") && !options.generic) continue;
      for (const name of names) {
        const file = name.endsWith(".cjs") ? name : name + ".js";
        if (items.has(lib+file)) throw Error("Duplicate output " + file);
        items.set(lib+file, directory + "/" + file);
      }
    }
    bindHost(items, host);
    items.set("hooks/automation.json", "adapters/hosts/" + host + "/automation.json");
    if (!options.embedded) {
      items.set("mcp.js", "adapters/hosts/mcp/mcp.js");
      items.set(lib + "mcp-context.js", "adapters/hosts/mcp/mcp-context.js");
      if (!hosts[host].mcpClient || hosts[host].managed) items.set(lib + "relay.js", "adapters/hosts/mcp/relay.js");
      const client = hosts[host].mcpClient ? host : "mcp";
      items.set(lib + "mcp-client.js", "adapters/hosts/" + client + "/mcp-client.js");
      if (!hosts[host].managed) items.set("hooks/node.sh", "adapters/hosts/mcp/node.sh");
    }
  }
  // The CLI owns the Python file format. Ship that implementation with
  // Hermes so standalone installs do not import the checkout or the CLI.
  if (host === "hermes") {
    items.set("adapters/hosts/hermes/onboarding_text.py", "core/onboarding/feedback-text.js");
    items.set("profile_store.py", "compat/client_config.py");
    items.set("adapters/hosts/hermes/feedback_text.py", "core/memory/feedback.js");
  }
  items.set("workspace.html", "adapters/hosts/interaction/workspace.html");
  items.set("join.html", "adapters/hosts/interaction/join.html");
  const family = !options || options.native ? "native" : "mcp";
  for (const skill of ["everos-manage","handoff","project-memory"]) {
    const file = "skills/" + skill + "/SKILL.md";
    items.set(file, "adapters/hosts/" + family + "/" + file);
  }
  return items;
}
