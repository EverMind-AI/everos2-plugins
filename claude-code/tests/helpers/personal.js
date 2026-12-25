// Shared contract-test setup: real plugin modules, temporary state and an HTTP boundary fake.
import path from "node:path";
import { startFakeEngine, KEY } from "./fake-engine.js";
import { tempDir } from "./run-hook.js";
import { transcript } from "./sync-transcript.js";
import { createClient } from "../../hooks/scripts/lib/everos.js";
import { recall } from "../../hooks/scripts/lib/recall.js";
import { readState, updateState } from "../../hooks/scripts/lib/state.js";
import { AGENT_NAME } from "../../hooks/scripts/lib/constants.js";

export const PROJECT = { id: "P", name: "Project", access: "member" };
export const LIVE = { project: "P", session: "s1", candidates: [{ id: "task1", name: "Project-only task", status: "open" }], overlaps: [] };

export async function setup(t, options = {}) {
  const dir = tempDir();
  const engine = await startFakeEngine({ transport: "fetch", projects: [PROJECT], anchors: { [`path=${dir}`]: "P" }, ...options });
  t.after(() => engine.close());
  const config = { url: engine.url, key: KEY, subject: "alice", dataDir: path.join(dir, "data"), fetchImpl: engine.fetchImpl, recallTimeoutMs: 1000 };
  const ctx = { config, debug() {} };
  const input = { session_id: "s1", cwd: dir };
  const sessionOptions = { hostSessionId: "s1", dataDir: config.dataDir, cwd: dir, debug() {} };
  const history = transcript(dir);
  const client = () => createClient(config);
  return {
    engine, config, ctx, input, sessionOptions, history, client,
    ask: (prompt, extra = {}) => recall({ ...input, prompt, ...extra }, ctx),
    state: () => readState(config.dataDir, "s1"),
    patch: (patch) => updateState(config.dataDir, "s1", patch),
    async open(project = null, id = "s1", agent = AGENT_NAME) {
      return client().openSession({ id, agent: { name: agent }, ...(project ? { project_id: project } : { anchors: [] }) });
    },
  };
}

/** Faults at the HTTP boundary, without replacing plugin modules or state I/O. */
export function failSessionReads(s, kind, { after = 0 } = {}) {
  let probes = 0;
  s.config.fetchImpl = async (url, init) => {
    if (init.method !== "GET" || !url.includes("/sessions/") || ++probes <= after) return s.engine.fetchImpl(url, init);
    if (kind === "network") throw new Error("connection lost");
    if (kind === "timeout") throw new DOMException("deadline exceeded", "TimeoutError");
    if (kind === "malformed") return new Response(JSON.stringify({ data: {} }), { status: 200 });
    return new Response(JSON.stringify({ error: { code: "unavailable", message: "cannot verify session" } }), { status: kind });
  };
  return () => probes;
}
