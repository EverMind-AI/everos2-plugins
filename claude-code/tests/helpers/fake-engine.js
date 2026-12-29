import { createServer } from "node:http";
import { EventEmitter } from "node:events";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const KEY = "evk_test_key";
// the memory tools the engine lists to every caller over MCP
export const MCP_TOOLS = ["memory_search", "read", "memory_get", "memory_correct", "raw_read", "session_open", "session_append"];

/** An address nothing listens on: a port bound and released (fetch blocks well-known ports like 9 outright). */
export async function deadUrl() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}`;
}

/**
 * In-process stand-in for an EverOS 2.0 engine (`/api/v3`), holding sessions and
 * messages the way the engine does for what the plugin calls: Bearer keys,
 * create-or-return sessions with anchors, idempotent message ids, an ended
 * session reopened by new messages and ended again with a new task. It validates like the engine and fails loudly
 * on anything else: a double that accepts anything hides contract drift.
 *
 * `anchors` maps "kind=value" to a project id (the caller is a member of all);
 * `projectNames` maps a project id to its name (default: the id).
 */
export async function startFakeEngine(options = {}) {
  const requests = [];
  const sessions = new Map(); // id -> {id, subject_id, project_id, agent, closed_at, turns: [], task_id}
  const purged = new Set(options.purged ?? []);
  const anchors = options.anchors ?? {};
  const projectIds = () => [...new Set([...Object.values(anchors), ...(options.projects ?? []).map((p) => p.id)])].sort();
  const projectName = (id) => options.projectNames?.[id] ?? id;
  let joinedProject = false;
  const projects = () => {
    const rows = options.projects ?? projectIds().map((id) => ({ id, name: projectName(id), access: "member" }));
    if (!joinedProject || options.workspaceOnly || rows.some(p => p.id === "proj-joined")) return rows;
    return [...rows, {id: "proj-joined", name: "Review project", access: "member"}];
  };
  const subject = options.subject === undefined ? "alice" : options.subject;
  let searchFn = options.searchFn ?? (() => ({ items: [], meta: { truncated: null, degraded: [] } }));
  let profileFn = options.profileFn ?? (() => null); // the caller's newest profile memory, or null
  let memoriesFn = options.memoriesFn ?? null; // (params) => MemoryItem[] | { items, next_cursor }
  let consolidateFn = options.consolidateFn ?? null; // (body) => { task_ids }
  const tasks = new Map(Object.entries(options.tasks ?? {})); // id -> { id, op, state, attempt }
  let consolidateSeq = 0;
  let activityFn = options.activityFn ?? (() => ({})); // what an activity report answers, over the defaults
  let recordingCheckFn = options.recordingCheckFn ?? (() => ({ pause: false }));
  let statusFn = options.statusFn ?? (() => ({
    strategies: ["chat.baseline", "chat.memory", "agent_memory.extract", "agent_memory.consolidate", "agent_memory.recall"],
    strategies_not_ready: {},
    recall: "recall.default",
    tracks: { chat: "medium", work: "medium" },
    degraded: [],
    models_configured: true,
  }));
  let stall = options.stall ?? false;
  let failAdd = null;
  const documents = new Map(); // [external_id, source_type, project_id] -> document
  let busyDocuments = 0; // uploads answered 409 before the next is taken

  const handleRequest = (req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      const [path, query = ""] = req.url.split("?");
      const params = new URLSearchParams(query);
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
      requests.push({ method: req.method, path, query: Object.fromEntries(params), body, authorization: req.headers.authorization, anchors: req.headers["x-everos-anchors"] });
      if (stall) return; // never answer: exercises the client deadline

      const send = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status < 300 ? { request_id: "r", data } : data));
      };
      const fail = (status, code, message, details = null) =>
        send(status, { request_id: "r", error: { code, message, retryable: false, details } });

      if (path === "/plugins/join/start") return fail(404, "not_found", "legacy service");
      if (path === "/api/v3/collab/invites/redeem" && req.method === "POST") {
        if (options.redeemFn) {
          const out = await options.redeemFn(body, req.headers.authorization);
          if (out?.error) return fail(out.status ?? 403, out.code ?? "forbidden", out.error);
          return send(200, out);
        }
        joinedProject = true;
        const reused = req.headers.authorization === `Bearer ${KEY}`;
        return send(200, {
          subject_id: subject ?? "alice",
          project_id: "proj-joined",
          key_id: reused ? "k-existing" : "k-new",
          key: reused ? "" : KEY,
          connect: reused ? "" : `everos connect --url http://127.0.0.1:${server.address()?.port ?? 8200} --key ${KEY}`,
          status: "joined",
          access: "member",
          key_reused: reused,
        });
      }

      if (path === "/api/v3/collab/invites/preview" && req.method === "POST") {
        if (!req.headers.authorization && !options.modernInvitations) return fail(404, "not_found", "legacy service");
        if (req.headers.authorization && req.headers.authorization !== `Bearer ${KEY}`) return fail(401, "unauthenticated", "key refused");
        return send(200, { status: options.inviteStatus ?? "available", project_id: options.workspaceOnly ? null : "proj-joined", project_name: options.workspaceOnly ? null : "Review project", require_approval: !!options.inviteApproval });
      }

      if (req.headers.authorization !== `Bearer ${KEY}`) return fail(401, "unauthenticated", "key refused");

      if (path === "/mcp" && req.method === "POST") {
        if (body?.id === undefined) { res.writeHead(202); return res.end(); }
        if (options.mcpFn && body?.method === "tools/call") {
          const result = await options.mcpFn(body.params ?? {}, { sessions, anchors, headers: req.headers });
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        const result = body.method === "tools/list" ? { tools: MCP_TOOLS.map((name) => ({ name })) } : { echo: body.method };
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      }
      if (path === "/api/v3/me/recording-check" && req.method === "POST") {
        return send(200, await recordingCheckFn(body));
      }
      if (path === "/api/v3/me/assistant-scope" && req.method === "GET") {
        // Existing recall/capture scenarios are for a consenting personal connection.
        return send(200, options.assistantScope ?? { outside_projects: true, project_modes: {} });
      }
      if (path === "/api/v3/me" && req.method === "GET") {
        const list = subject ? projects() : [];
        if (options.legacyMe) {
          return send(200, { subject: subject ? { id: subject, name: subject } : null, management: !subject, projects: list });
        }
        const include = [...new Set(params.getAll("include").flatMap(v => v.split(",")).map(s => s.trim()).filter(Boolean))];
        const allowedParts = new Set(["assistant_scope", "anchors", "session"]);
        if (include.some(p => !allowedParts.has(p))) return fail(422, "invalid_argument", "include");
        const sessionId = params.get("session_id");
        if (include.includes("session") && !sessionId) return fail(422, "invalid_argument", "session_id required");
        if (sessionId && !include.includes("session")) return fail(422, "invalid_argument", "session_id requires include=session");
        if (sessionId && !ID.test(sessionId)) return fail(422, "invalid_argument", "session_id");
        const includeAnchors = include.includes("anchors");
        const outProjects = list.map(p => ({
          ...p,
          anchors: includeAnchors
            ? Object.entries(anchors).filter(([, pid]) => pid === p.id).map(([a]) => ({ kind: a.split("=")[0], value: a.slice(a.indexOf("=") + 1) }))
            : null,
        }));
        const outScope = subject && include.includes("assistant_scope")
          ? (options.assistantScope ?? { outside_projects: true, project_modes: {} })
          : null;
        let outSession = null;
        if (include.includes("session") && sessionId) {
          const held = purged.has(sessionId) ? null : sessions.get(sessionId);
          outSession = held && (!subject || held.subject_id === subject)
            ? { status: "ok", id: held.id, project_id: held.project_id, mode: held.mode ?? "auto", last_seq: held.turns.length }
            : { status: "missing", id: sessionId, project_id: null, mode: null, last_seq: null };
        }
        return send(200, {
          subject: subject ? { id: subject, name: subject } : null,
          management: !subject,
          projects: outProjects,
          assistant_scope: outScope,
          session: outSession,
        });
      }
      if (path === "/api/v3/status" && req.method === "GET") {
        const answer = await statusFn();
        if (answer && typeof answer === "object" && "__httpStatus" in answer) {
          return fail(answer.__httpStatus, answer.code ?? "error", answer.message ?? "status failed");
        }
        return send(200, answer);
      }
      if (!subject && path.startsWith("/api/v3/") ) return fail(401, "unauthenticated", "acts as no subject");

      if (path === "/api/v3/sessions" && req.method === "POST") {
        if (!ID.test(body?.id ?? "")) return fail(422, "invalid_argument", "id");
        if (purged.has(body.id)) return fail(410, "gone", "session was purged");
        if (body.mode !== undefined && !["auto", "chat", "work"].includes(body.mode)) {
          return fail(422, "invalid_argument", "mode");
        }
        const hits = new Set();
        for (const a of body.anchors ?? []) {
          const [kind, ...rest] = String(a).split("=");
          if (!rest.length || !["git_remote", "path"].includes(kind)) return fail(422, "invalid_argument", `anchor ${a}`);
          if (anchors[a]) hits.add(anchors[a]);
        }
        if (hits.size > 1) return fail(422, "invalid_argument", "anchors match more than one project", { projects: [...hits].sort() });
        const project = body.project_id ?? [...hits][0] ?? null;
        if (body.project_id) {
          const target = projects().find((p) => p.id === body.project_id);
          if (!target) return fail(404, "not_found", "no such project");
          if (target.access === "viewer") return fail(403, "forbidden", "read-only project");
        }
        const agent = body.agent?.name ?? null;
        const held = sessions.get(body.id);
        if (held) {
          const heldMode = held.mode ?? "auto";
          if (
            held.subject_id !== subject
            || held.project_id !== project
            || held.agent !== agent
            || (body.mode !== undefined && heldMode !== body.mode)
          ) {
            return fail(409, "conflict", "session exists with other fields");
          }
          return send(200, view(held));
        }
        const made = { id: body.id, subject_id: subject, project_id: project, agent, mode: body.mode ?? "auto", closed_at: null, turns: [], task_id: null };
        sessions.set(body.id, made);
        return send(201, view(made));
      }
      const project = /^\/api\/v3\/projects\/([^/]+)$/.exec(path);
      if (project && req.method === "GET") {
        const id = decodeURIComponent(project[1]);
        const visible = projects().find(p => p.id === id);
        if (!visible && !projectIds().includes(id)) return fail(404, "not_found", `project ${id} not found`);
        const held = Object.entries(anchors).filter(([, p]) => p === id).map(([a]) => ({ kind: a.split("=")[0], value: a.slice(a.indexOf("=") + 1) }));
        return send(200, { id, name: visible?.name ?? projectName(id), members: [], anchors: held });
      }
      const one = /^\/api\/v3\/sessions\/([^/]+)$/.exec(path);
      if (one && req.method === "GET") {
        const sid = decodeURIComponent(one[1]);
        const held = purged.has(sid) ? null : sessions.get(sid);
        if (!held || held.subject_id !== subject) return fail(404, "not_found", "no such session");
        return send(200, view(held));
      }
      if (path === "/api/v3/purge" && req.method === "POST") {
        const held = sessions.get(body?.id);
        if (!held || held.subject_id !== subject) return fail(404, "not_found", "no such session");
        sessions.delete(body.id);
        purged.add(body.id);
        return send(200, { id: body.id, purged: true, messages: held.turns.length, memories: 0, marked: 0 });
      }
      if (path === "/api/v3/memories/add" && req.method === "POST") {
        const bad = validateAdd(body);
        if (bad) return fail(422, "invalid_argument", bad);
        if (failAdd && failAdd(body) === "fail") return fail(503, "unavailable", "busy");
        if (purged.has(body.session_id)) return fail(410, "gone", "session was purged");
        let held = sessions.get(body.session_id);
        if (held && held.subject_id !== subject) return fail(404, "not_found", "no such session");
        if (body.retry_extraction_task_id && held?.extraction && !options.ignoreRetry) {
          const source = tasks.get(body.retry_extraction_task_id);
          if (source?.state !== "dead") return fail(409, "conflict", "not a failed task");
          source.next_task ??= "retry-" + source.id;
          tasks.set(source.next_task, { id: source.next_task, op: source.op, state: "queued" });
          return send(200, { session_id: held.id, task_id: source.next_task, last_seq: held.turns.length });
        }
        if (!held) {
          if (body.project_id) {
            const target = projects().find((p) => p.id === body.project_id);
            if (!target) return fail(404, "not_found", "no such project");
            if (target.archived_at) return fail(409, "conflict", "project is archived");
            if (target.access === "viewer") return fail(403, "forbidden", "read-only project");
          }
          held = { id: body.session_id, subject_id: subject, project_id: body.project_id ?? null, agent: null, closed_at: null, turns: [], task_id: null };
          sessions.set(held.id, held);
        } else if (held.project_id !== null) {
          const target = projects().find((p) => p.id === held.project_id);
          const archived = !target || Boolean(target.archived_at);
          const canWrite = !archived && (target.access === "admin" || target.access === "member");
          if (!canWrite) {
            if (body.project_id !== undefined && body.project_id !== null) {
              if (archived && target) return fail(409, "conflict", `project ${held.project_id} is archived`);
              return fail(403, "forbidden", target ? `a viewer of project ${held.project_id} adds nothing to it` : `not a member of project ${held.project_id}`);
            }
            held.project_id = null;
          }
        }
        if (body.project_id !== undefined && body.project_id !== null && held.project_id !== body.project_id) {
          return fail(409, "conflict", `session ${held.id} is in another project than ${body.project_id}`);
        }
        const fresh = [];
        for (const m of body.messages) {
          const id = m.message_id ?? `gen_msg_${JSON.stringify(m)}`;
          const prior = held.turns.find((t) => t.message_id === id);
          if (!prior) { fresh.push({ ...m, message_id: id }); continue; }
          if (JSON.stringify({ ...prior, seq: undefined }) !== JSON.stringify({ ...m, message_id: id, seq: undefined })) {
            return fail(409, "conflict", `message_id ${id} already exists with other content`);
          }
        }
        if (held.closed_at && fresh.length) { held.closed_at = null; held.task_id = null; } // reopened
        for (const m of fresh) held.turns.push({ ...m, seq: held.turns.length + 1 });
        if (body.end_of_session && !held.closed_at) { held.closed_at = "2026-11-18T00:00:00Z"; held.task_id = `task-${held.id}-${held.turns.length}`; }
        return send(fresh.length ? 201 : 200, { session_id: held.id, last_seq: held.turns.length, task_id: held.task_id, created: fresh.length > 0, deferred: false });
      }
      if (path === "/api/v3/memories" && req.method === "GET") {
        const type = params.get("type");
        const scopeKind = params.get("scope_kind");
        const limit = Number(params.get("limit")) || 50;
        const cursor = params.get("cursor");
        if (type === "profile_item") {
          const rawProfile = await profileFn({ cursor, limit, scope_kind: scopeKind });
          if (rawProfile && !Array.isArray(rawProfile) && Array.isArray(rawProfile.items)) {
            return send(200, rawProfile);
          }
          const list = Array.isArray(rawProfile) ? rawProfile : (rawProfile ? [rawProfile] : []);
          const filtered = scopeKind
            ? list.filter((m) => !m?.scope || m.scope.kind === scopeKind)
            : list;
          return send(200, { items: filtered.slice(0, limit), next_cursor: null });
        }
        if (memoriesFn) {
          const rawList = await memoriesFn({ type, scope_kind: scopeKind, limit, cursor });
          if (rawList && !Array.isArray(rawList) && Array.isArray(rawList.items)) {
            return send(200, rawList);
          }
          let items = Array.isArray(rawList) ? [...rawList] : [];
          if (type) items = items.filter((m) => m?.type === type);
          if (scopeKind) items = items.filter((m) => !m?.scope || m.scope.kind === scopeKind);
          items.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
          if (cursor) items = items.filter((m) => m.id < cursor);
          const page = items.slice(0, limit);
          const next_cursor = items.length > limit ? page.at(-1)?.id ?? null : null;
          return send(200, { items: page, next_cursor });
        }
        return send(200, { items: [], next_cursor: null });
      }
      if (path === "/api/v3/memories/consolidate" && req.method === "POST") {
        if (consolidateFn) {
          const out = await consolidateFn(body ?? {});
          if (out?.__httpStatus) return fail(out.__httpStatus, out.code ?? "error", out.message ?? "consolidate failed");
          return send(200, out);
        }
        consolidateSeq += 1;
        const tid = `consolidate-task-${consolidateSeq}`;
        tasks.set(tid, { id: tid, op: "memory.consolidate", state: "queued", attempt: 0 });
        return send(200, { task_ids: [tid] });
      }
      const taskMatch = /^\/api\/v3\/tasks\/([^/]+)$/.exec(path);
      if (taskMatch && req.method === "GET") {
        const tid = decodeURIComponent(taskMatch[1]);
        const found = tasks.get(tid);
        if (!found) return fail(404, "not_found", `task ${tid} not found`);
        return send(200, found);
      }
      if (path === "/api/v3/memories/search" && req.method === "POST") {
        if (typeof body?.query !== "string" || !body.query.trim() || body.query.length > 4096) return fail(422, "invalid_argument", "query");
        if (!["light", "medium", "heavy"].includes(body.tier)) return fail(422, "invalid_argument", "tier");
        if (body.top_k !== undefined && !(Number.isInteger(body.top_k) && (body.top_k === -1 || (body.top_k >= 1 && body.top_k <= 200)))) return fail(422, "invalid_argument", "top_k");
        if (body.track !== undefined && !["chat", "work"].includes(body.track)) return fail(422, "invalid_argument", "track");
        if (body.types !== undefined && (!Array.isArray(body.types) || body.types.length > 8 || body.types.some((t) => typeof t !== "string"))) {
          return fail(422, "invalid_argument", "types");
        }
        if (body.budget !== undefined) {
          if (typeof body.budget !== "object" || body.budget === null || Array.isArray(body.budget)) {
            return fail(422, "invalid_argument", "budget");
          }
          if (body.budget.max_ms !== undefined && !(Number.isInteger(body.budget.max_ms) && body.budget.max_ms >= 1 && body.budget.max_ms <= 60000)) {
            return fail(422, "invalid_argument", "budget.max_ms");
          }
        }
        const found = await searchFn(body);
        return send(200, found);
      }
      if (path === "/api/v3/knowledge/documents" && req.method === "POST") {
        // the form as the engine reads it; the body is re-read from the raw text
        const form = await new Request("http://fake/", { method: "POST", headers: { "content-type": req.headers["content-type"] }, body: raw }).formData();
        const fields = Object.fromEntries([...form.entries()].filter(([k]) => k !== "file"));
        requests.at(-1).body = { fields, file: form.get("file") ? { name: form.get("file").name, type: form.get("file").type, text: await form.get("file").text() } : null };
        if (!(form.get("file") instanceof Blob)) return fail(422, "invalid_argument", "file is required");
        if (!fields.title || fields.title.length > 256) return fail(422, "invalid_argument", "title");
        if (fields.source_url && !/^https?:\/\/\S+$/.test(fields.source_url)) return fail(422, "invalid_argument", "source_url");
        if (busyDocuments > 0) { busyDocuments -= 1; return fail(409, "conflict", "being read"); }
        const place = JSON.stringify([fields.external_id, fields.source_type ?? "file", fields.project_id ?? null]);
        const held = fields.external_id ? documents.get(place) : undefined;
        const doc = { doc_id: held?.doc_id ?? `d_${String(documents.size + 1).padStart(12, "0")}`, title: fields.title, project_id: fields.project_id ?? null, external_id: fields.external_id ?? null, source_url: fields.source_url ?? null, replacing: Boolean(held) };
        if (fields.external_id) documents.set(place, doc);
        return send(held ? 200 : 201, doc);
      }
      const pending = /^\/api\/v3\/collab\/tasks\/([A-Za-z0-9_-]+)$/.exec(path);
      if (pending && req.method === "GET" && options.pendingHandoffs?.includes(pending[1])) {
        return send(200, { id:pending[1], project_id:projectIds()[0], holder:null, status:"pending_handoff",
          handoff:{to_subject_id:subject} });
      }
      const activity = path.match(/^\/api\/v3\/collab\/projects\/([^/]+)\/activity(\/end)?$/);
      if (activity && req.method === "POST") {
        if (!projectIds().includes(decodeURIComponent(activity[1]))) return fail(404, "not_found", "no such project");
        if (activity[2]) return send(200, { ended: true });
        return send(200, { session: body.session, paths: (body.paths ?? []).length, overlaps: [], task: null, candidates: [], ...activityFn(body) });
      }
      return fail(404, "not_found", `fake: no route ${req.method} ${path}`);
    });
  };
  const server = createServer(handleRequest);

  function view(s) {
    return {
      id: s.id, subject_id: s.subject_id, project_id: s.project_id, parent_session_id: null,
      agent: s.agent ? { id: `ag-${s.agent}`, name: s.agent } : null, opened_at: "2026-11-18T00:00:00Z",
      closed_at: s.closed_at, last_seq: s.turns.length, task_id: s.task_id, kind: null, mode: s.mode ?? "auto", next_index: 0, created: false,
      ...(s.extraction ? { extraction: s.extraction, writable: true, members_listed: false } : {}),
    };
  }

  // Unit tests can exercise the same HTTP contract through fetch without a
  // listening socket; hook-process tests still use the real loopback server.
  async function fetchImpl(url, init = {}) {
    const req = new EventEmitter();
    const parsedUrl = new URL(url);
    Object.assign(req, { url: parsedUrl.pathname + parsedUrl.search, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)) });
    let status = 200, headers, response;
    handleRequest(req, {
      writeHead(code, values) { status = code; headers = values; },
      end(body) { response = new Response(body, { status, headers }); },
    });
    if (init.body) req.emit("data", init.body);
    await Promise.all(req.listeners("end").map((end) => end()));
    if (!response) throw new Error("fake fetch received no response");
    return response;
  }
  if (options.transport !== "fetch") {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  }
  const port = server.address()?.port;
  return {
    url: port ? `http://127.0.0.1:${port}` : "http://fake-engine",
    fetchImpl,
    requests,
    sessions,
    purged,
    only(method, path) { return requests.filter((r) => r.method === method && r.path === path); },
    setSearch(fn) { searchFn = fn; },
    setProfile(fn) { profileFn = fn; },
    setMemories(fn) { memoriesFn = fn; },
    setConsolidate(fn) { consolidateFn = fn; },
    tasks,
    setActivity(fn) { activityFn = fn; },
    setRecordingCheck(fn) { recordingCheckFn = fn; },
    setStatus(fn) { statusFn = fn; },
    setStall(v) { stall = v; },
    setFailAdd(fn) { failAdd = fn; },
    setBusyDocuments(n) { busyDocuments = n; },
    documents,
    close() { server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); },
  };
}

/** The engine's Message rules that the plugin could break; a string naming the first broken one, or null. */
function validateAdd(body) {
  if (!ID.test(body?.session_id ?? "")) return "session_id";
  if (!Array.isArray(body.messages) || body.messages.length > 1000) return "messages";
  if (typeof body.end_of_session !== "boolean") return "end_of_session";
  const seen = new Map();
  for (const [i, m] of body.messages.entries()) {
    if (typeof m.sender_id !== "string" || !m.sender_id || m.sender_id.length > 256) return `messages[${i}].sender_id`;
    if (!["user", "assistant", "tool", "system", "compaction"].includes(m.role)) return `messages[${i}].role`;
    if (!Number.isInteger(m.timestamp) || m.timestamp < 1e12) return `messages[${i}].timestamp`;
    if (typeof (m.content ?? "") !== "string") return `messages[${i}].content`;
    if (m.message_id !== undefined && (typeof m.message_id !== "string" || !m.message_id || m.message_id.length > 128)) return `messages[${i}].message_id`;
    if (m.tool_calls?.length && m.role !== "assistant") return `messages[${i}].tool_calls`;
    if (m.role === "tool" && typeof m.tool_call_id !== "string") return `messages[${i}].tool_call_id`;
    if (m.message_id) {
      const prior = seen.get(m.message_id);
      if (prior !== undefined && prior !== JSON.stringify(m)) return `message_id ${m.message_id} twice with different content`;
      seen.set(m.message_id, JSON.stringify(m));
    }
  }
  return null;
}
