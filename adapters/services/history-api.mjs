import { workspaceRequest } from "./client-view.js";
import { sendHttp } from "#everos/http";
import { createClient, deadline } from "./memory-api.js";

// History always uses the installed transport, even with a caller-supplied client.
export const historyClient = config => createClient({ ...config, fetchImpl: undefined });

export function importClient(config, { beforeRequest, checkDestination, onWritten, onFailure, lifetime }) {
  return createClient({ ...config, fetchImpl: async (url, options) => {
    beforeRequest();
    const write = url.endsWith("/memories/add");
    const body = write && options.body ? JSON.parse(options.body) : null;
    if (write) {
      checkDestination?.(body.session_id);
      options.headers["X-Priority"] = "low";
    }
    const budget = deadline(60000);
    const signal = lifetime ? AbortSignal.any([lifetime, budget]) : budget;
    const response = await sendHttp(url, { ...options, signal });
    if (write && !response.ok) onFailure?.("HTTP " + response.status);
    if (write && response.ok && body.messages?.length) await onWritten?.(body.messages.map(m => m.message_id));
    return response;
  } });
}

export function historyContext(client, id, source, signal) {
  const page = source === "wiki" ? "repository-wiki" : "profile";
  return workspaceRequest(client, "GET", "/collab/projects/" + encodeURIComponent(id) + "/" + page, undefined, signal);
}

export function reviewExcerpts(client, project, body, signal) {
  return workspaceRequest(client, "POST", "/collab/projects/" + encodeURIComponent(project) + "/history-review", { approved: true, ...body }, signal);
}
