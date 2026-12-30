import { sendHttp } from "#everos/http";
/**
 * Minimal client for the EverOS 2.0 engine (`/api/v3`). Native fetch, no dependencies.
 *
 * Every call shows `Authorization: Bearer <key>`.
 * Success envelope: { request_id, data }
 * Error envelope:   { request_id, error: { code, message, retryable, details } }
 */

import { includesCredential } from "./invitations/input-format.js";
import { sameIdentity } from "../../core/connection/connection-policy.js";
import { reviewNotice } from "../../core/memory/agent-memory.js";

export class EverosError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "EverosError";
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

/** One signal, shared by every request that must finish inside the same budget. */
export function deadline(ms) {
  return AbortSignal.timeout(ms);
}

/** Why memory is off, in a few words for a one-line warning. */
export function describeError(error) {
  if (error?.code === "NETWORK_ERROR") return "unreachable";
  if (error?.code === "TIMEOUT") return "not answering";
  if (error?.status === 401) return "refused the key (401)";
  if (error?.status) return `answered ${error.status}${error.code ? ` ${error.code}` : ""}`;
  return String(error?.message ?? error);
}

export function createClient(config) {
  const { url, key, fetchImpl } = config;
  function checkTarget(afterSend = false) {
    if (config.isCurrent && (!key || !config.isCurrent())) {
      const err = new EverosError(0, "CONNECTION_CHANGED", "The connection changed. Retry in the current profile.");
      if (afterSend) err.afterSend = true;
      throw err;
    }
  }
  async function call(method, path, body, signal, identity = false) {
    let res;
    checkTarget(false);
    const form = body instanceof FormData;
    const encoded = body === undefined || form ? body : JSON.stringify(body);
    if (!form && encoded && includesCredential(encoded)) {
      throw new EverosError(400, "CREDENTIAL_IN_INPUT", "EverOS: remove credentials from the input.");
    }
    try {
      res = await sendHttp(`${url}/api/v3${path}`, {
        method,
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${key}`,
          ...(path === "/memories/search" ? { "x-source": "hook" } : {}),
          // a form sets its own type, with the boundary
          ...(body === undefined || form ? {} : { "content-type": "application/json" }),
        },
        body: encoded,
      }, fetchImpl);
    } catch (cause) {
      // TIMEOUT and NETWORK_ERROR mean different things to a caller that only
      // needs the request to arrive: a timeout means the socket was open and
      // the engine has the body, a network error means it never got there.
      const timedOut = cause?.name === "TimeoutError" || cause?.name === "AbortError";
      throw new EverosError(
        0,
        timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        `${method} ${path} failed: ${timedOut ? "deadline exceeded" : String(cause?.message ?? cause)}`,
      );
    }

    let parsed;
    try {
      parsed = await res.json();
    } catch {
      throw new EverosError(res.status, undefined, `${method} ${path}: non-JSON response (HTTP ${res.status})`);
    }
    checkTarget(true);
    if (res.ok && parsed && typeof parsed === "object" && "data" in parsed) {
      if (identity) return { ...parsed.data, space_id: res.headers?.get?.("x-everos-space-id") || null };
      return parsed.data;
    }
    const err = parsed?.error;
    if (err) throw new EverosError(res.status, err.code, `${method} ${path}: ${err.message ?? res.status}`, err.details);
    throw new EverosError(res.status, undefined, `${method} ${path}: unexpected response (HTTP ${res.status})`);
  }

  return {
    linkDir: config.linkDir, server: config.url,
    approveWebLogin(code, signal) { return call("POST", "/web-login/approve", { code }, signal); },
    identity(signal) { return call("GET", "/me", undefined, signal, true); },
    // Only local, typed tools construct routes. No raw HTTP operation is exposed to a host.
    workspace(method, path, body, signal) { return call(method, path, body, signal); },
    listJoinRequests(signal) { return call("GET", "/me/join-requests", undefined, signal); },
    changeRecording(update, signal) { return call("POST", "/me/assistant-scope", update, signal); },
    assistantScope(signal) { return call("GET", "/me/assistant-scope", undefined, signal, true); },
    async recordingCheck(hashes, signal) {
      const result = await call("POST", "/me/recording-check", { anchor_hashes: hashes }, signal);
      if (typeof result?.pause !== "boolean" ||
          (result.pending_approval !== undefined && typeof result.pending_approval !== "boolean") ||
          (result.pending_approval && !result.pause)) {
        throw new EverosError(0, "INVALID_CHECK", "Could not verify the recording destination.");
      }
      return result;
    },
    async me(signal, options = null) {
      const include = [];
      if (options?.assistantScope) include.push("assistant_scope");
      if (options?.anchors) include.push("anchors");
      const sessionId = typeof options?.sessionId === "string" && options.sessionId ? options.sessionId : null;
      if (sessionId) include.push("session");
      const qs = new URLSearchParams();
      if (include.length) qs.set("include", include.join(","));
      if (sessionId) qs.set("session_id", sessionId);
      const path = qs.size ? `/me?${qs}` : "/me";
      const me = await call("GET", path, undefined, signal, true);
      if ((config.subject || config.spaceId) && !sameIdentity(config, me)) {
        throw new EverosError(403, "IDENTITY_MISMATCH", "Could not verify the saved connection.");
      }
      return me;
    },
    status(signal) { return call("GET", "/status", undefined, signal); },
    openSession(body, signal) { return call("POST", "/sessions", body, signal); },
    getSession(id, signal) { return call("GET", `/sessions/${encodeURIComponent(id)}`, undefined, signal); },
    getProject(id, signal) { return call("GET", `/projects/${encodeURIComponent(id)}`, undefined, signal); },
    add(body, signal) { return call("POST", "/memories/add", body, signal); },
    consolidate(body = {}, signal) { return call("POST", "/memories/consolidate", body, signal); },
    getTask(id, signal) { return call("GET", `/tasks/${encodeURIComponent(id)}`, undefined, signal); },
    projectImport(op,id,body,signal) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid project import.");
      if (op === "confirm") return call("POST","/project-imports",{id,...body},signal);
      if (!["open","sources","messages","seal","claim","read"].includes(op)) throw new Error("Invalid project import operation.");
      const action=["claim","read"].includes(op) ? "result/"+op : op;
      return call("POST","/project-imports/"+id+"/"+action,body,signal);
    },
    createImport(body, signal) { return call("POST", "/imports", body, signal); },
    getImport(id, signal) { return call("GET", `/imports/${encodeURIComponent(id)}`, undefined, signal); },
    listImports(signal, offset = 0) {
      const path = offset ? `/imports?limit=100&offset=${offset}` : "/imports";
      return call("GET", path, undefined, signal);
    },
    async updateImport(id, body, signal) {
      const path = `/imports/${encodeURIComponent(id)}`;
      try {
        return await call("POST", path, body, signal);
      } catch (error) {
        // Only an explicit method rejection is safe to repeat on a legacy service.
        if (error.status !== 405 || signal?.aborted) throw error;
        return call("PATCH", path, body, signal);
      }
    },
    /** What this session works on now; answers who else changes the same files and the tasks it looks like. */
    reportActivity(projectId, body, signal) {
      return call("POST", `/collab/projects/${encodeURIComponent(projectId)}/activity`, body, signal);
    },
    endActivity(projectId, session, signal) {
      return call("POST", `/collab/projects/${encodeURIComponent(projectId)}/activity/end`, { session }, signal);
    },
    /** Opening project overview + PageSpec routing table injected at SessionStart. */
    navigation(projectId, session, signal) {
      const qs = session ? `?session=${encodeURIComponent(session)}` : "";
      return call("GET", `/collab/projects/${encodeURIComponent(projectId)}/navigation${qs}`, undefined, signal);
    },
    handoffTask(id, signal) {
      return call("GET", `/collab/tasks/${encodeURIComponent(id)}`, undefined, signal);
    },
    search(body, signal) { return call("POST", "/memories/search", body, signal); },
    listMemories(params = {}, signal) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
      const suffix = qs.size ? `?${qs}` : "";
      return call("GET", `/memories${suffix}`, undefined, signal);
    },
    async getProfile(signal) {
      const lines = [];
      let cursor = null;
      for (let page = 0; page < 20; page += 1) {
        const qs = new URLSearchParams({ type: "profile_item", scope_kind: "subject", limit: "200" });
        if (cursor) qs.set("cursor", cursor);
        const data = await call("GET", `/memories?${qs}`, undefined, signal);
        const items = Array.isArray(data?.items) ? data.items : [];
        for (const m of items) {
          if (m?.scope && m.scope.kind !== "subject") continue;
          if (m?.data?.profile_kind && m.data.profile_kind !== "user") continue;
          const text = typeof m?.content === "string" ? m.content.trim() : "";
          const review = reviewNotice(m);
          if (text) lines.push(review ? text.split("\n").map((line) => `${review} ${line}`).join("\n") : text);
        }
        const next = typeof data?.next_cursor === "string" && data.next_cursor ? data.next_cursor : null;
        if (!next || next === cursor) break;
        cursor = next;
      }
      return lines.length ? { content: lines.join("\n") } : null;
    },
    /**
     * `POST /knowledge/documents` as a form: `fields` (title, source_type,
     * project_id, external_id, source_url) and the file. A document of the same
     * external_id, type and place is replaced rather than added.
     */
    putDocument({ fields, name, contentType, data }, signal) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) form.append(k, v);
      form.append("file", new Blob([data], { type: contentType }), name);
      return call("POST", "/knowledge/documents", form, signal);
    },
  };
}

// Metadata only. Never send the conversation, remote or local path to decide
// if automatic processing is permitted.
const SCOPE_MODES = new Set(["collab", "readonly", "off"]);
export async function assistantScope(client, signal) {
  try {
    const value = await client.assistantScope(signal);
    const modes = value?.project_modes;
    if (typeof value?.outside_projects === "boolean" &&
        modes && typeof modes === "object" && !Array.isArray(modes) &&
        Object.entries(modes).every(([id, mode]) => typeof id === "string" && !!id.trim() && SCOPE_MODES.has(mode))) {
      return value;
    }
  } catch (error) {
    if (error.status === 404) return { outside_projects: false, project_modes: {} };
    throw error;
  }
  return null;
}

// A credential change or a pause during either await invalidates this page.
export async function originalSessionPage(config, id, from, signal, guard) {
  const response = await sendHttp(`${config.url}/api/v3/sessions/${encodeURIComponent(id)}/messages?from=${from}&limit=1000`, {
    redirect: "error", headers: { authorization: `Bearer ${config.key}` }, signal,
  }, config.fetchImpl);
  guard();
  if (from === 1 && (response.status === 404 || response.status === 410)) return null;
  const body = await response.json();
  guard();
  if (!response.ok) throw new EverosError(response.status, body?.error?.code, body?.error?.message ?? "Cannot read original session messages");
  return { turns: body?.data?.turns, sessionId: body?.data?.session_id };
}
