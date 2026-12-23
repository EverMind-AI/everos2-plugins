import { sendHttp } from "#everos/http";
import { includesCredential } from "./invitations/input-format.js";

// One HTTP transport for the stdio bridge and the assistants' native tools.
// Only the host knows its session anchors. Named projects never inherit them.
function send(config, body, signal, anchors, stream) {
  return sendHttp(config.url + "/mcp", {
    method: "POST", redirect: "error", body, signal,
    headers: {
      authorization: "Bearer " + config.key,
      "content-type": "application/json",
      ...(stream ? { accept: "application/json, text/event-stream" } : {}),
      ...(anchors ? { "x-everos-anchors": anchors } : {}),
    },
  });
}

export async function forwardMcp(config, line, anchors, timeoutMs, externalSignal) {
  const { url, key } = config;
  let controller = null;
  let timer = null;
  let onExternalAbort = null;
  let signal;
  if (externalSignal) {
    controller = new AbortController();
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    signal = controller.signal;
  } else {
    signal = AbortSignal.timeout(timeoutMs);
  }
  let res;
  let text;
  try {
    res = await send(config, line, signal, anchors, true);
    text = await res.text();
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? error}`);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onExternalAbort) externalSignal.removeEventListener("abort", onExternalAbort);
  }
  if (!config.isCurrent()) {
    throw Object.assign(new Error("EverOS connection changed. Discarding the previous response."), {
      code: "EVEROS_CONNECTION_CHANGED",
    });
  }
  if (res.status === 202) return null;
  if (text.trim() === "") {
    if (res.ok) return null;
    throw new Error(`HTTP ${res.status}: empty response`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: not JSON`);
  }
  // A JSON-RPC answer on 2xx/400 (the engine answers a malformed message with
  // 400 and a JSON-RPC error); auth/server failures (401, 403, 5xx) or non-RPC
  // bodies are surfaced as transport/auth errors so handshake fallback triggers.
  if (
    res.status !== 401 &&
    res.status !== 403 &&
    res.status < 500 &&
    (body?.jsonrpc || Array.isArray(body))
  ) {
    return body;
  }
  const said = body?.error?.code === "pending_approval" ? "pending_approval" : body?.error?.message ?? body?.error;
  const safe = typeof said === "string" && !includesCredential(said) && !said.includes(key);
  throw new Error(`HTTP ${res.status}: ${safe ? said.slice(0, 200) : "service request failed"}`);
}

let rpcSeq = 1;

function failure(text, status, code) {
  const denied = status === 401 || status === 403 ||
    ["unauthenticated", "unauthorized", "forbidden", "permission_denied"].includes(code);
  return denied ? { ok: false, text, denied: true } : { ok: false, text };
}

export async function invokeTool(config, toolName, args, signal, anchors) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: rpcSeq++,
    method: "tools/call",
    params: { name: toolName, arguments: args ?? {} },
  });
  let res;
  try {
    if (config.isCurrent && !config.isCurrent()) return { ok: false, text: "Connection changed. Retry the request." };
    res = await send(config, body, signal, anchors, false);
  } catch (error) {
    const reason = error?.cause?.code ?? error?.message ?? String(error);
    return { ok: false, text: `EverOS: cannot reach ${config.url} (${reason}).` };
  }
  const payload = await res.json().catch(() => null);
  if (config.isCurrent && !config.isCurrent()) return { ok: false, text: "Connection changed. Retry the request." };
  if (!res.ok) {
    const msg = payload?.error?.message ?? `HTTP ${res.status}`;
    return failure(`EverOS: ${msg}`, res.status, payload?.error?.code);
  }
  if (payload?.error) {
    return failure(`EverOS: ${payload.error.message ?? JSON.stringify(payload.error)}`, res.status, payload.error.code);
  }
  const result = payload?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, text: "EverOS: the service did not return a valid tool result. Check progress before retrying." };
  }
  const blocks = Array.isArray(result.content) ? result.content : [];
  const text = blocks.map((b) => (typeof b?.text === "string" ? b.text : JSON.stringify(b))).join("\n").trim()
    || JSON.stringify(result);
  return { ok: !result.isError, text };
}

export function isMissingCallingSession(res) {
  if (!res || res.ok || typeof res.text !== "string") return false;
  try {
    const parsed = JSON.parse(res.text);
    return parsed?.code === "not_found"
      && typeof parsed?.message === "string"
      && parsed.message.includes("Calling session not found");
  } catch {
    return false;
  }
}

// Legacy stdio bridges receive only a sanitized description when listing tools fails.
export function mcpFailure(reason) {
  if (!reason) return null;
  if (/pending_approval|waiting for an admin to approve/i.test(reason)) return "pending";
  if (/\bHTTP 401\b/i.test(reason)) return "rejected";
  if (/\bHTTP 403\b/i.test(reason)) return "restricted";
  return "unavailable";
}
