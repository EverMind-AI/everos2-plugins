import { workspaceRequest } from "./client-view.js";
import { createClient } from "./everos.js";
import { projectWelcome } from "../../core/project/introduction.js";

// Only this adapter maps project operations to the shared v3 protocol.
// The caller owns the deadline. Legacy request functions are accepted too.
export function projectOperations(request) {
  const project = id => "/projects/" + encodeURIComponent(id);
  const settings = (id, name) => "/collab" + project(id) + "/" + name;
  const source = id => "/connectors/" + encodeURIComponent(id);
  return {
    getProject: id => request("GET", project(id)),
    createProject: name => request("POST", "/projects", { name }),
    attachAnchor: (id, anchor) => request("POST", project(id) + "/anchors", anchor),
    readFeature: (id, name) => request("GET", settings(id, name)),
    setFeature: (id, name, value) => request("PUT", settings(id, name), value),
    coldstart: id => request("GET", settings(id, "coldstart")),
    wikiConfig: id => request("GET", settings(id, "wiki-compile/config")),
    listSources: id => request("GET", project(id) + "/connectors"),
    sourceKinds: () => request("GET", "/connector-kinds"),
    createSource: (id, draft) => request("POST", project(id) + "/connectors", draft),
    getSource: id => request("GET", source(id)),
    checkSource: id => request("POST", source(id) + "/check", {}),
    browseSource(id, { query, parent }) {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (parent) params.set("parent", parent);
      return request("GET", source(id) + "/browse?" + params);
    },
    updateSource: (id, body) => request("POST", source(id), body),
    syncSource: id => request("POST", source(id) + "/sync", {}),
  };
}

export function projectClient(client, signal) {
  return projectOperations((verb, path, body) => workspaceRequest(client, verb, path, body, signal));
}

function valueOf(result) {
  if (typeof result !== "string") return result;
  try { return JSON.parse(result); } catch { return null; }
}

// The server owns membership and visibility. No fallback to unrelated reads
// on a failure, and no extra content lookup to disambiguate a refusal.
export async function projectSources(config, projectId, observed, signal) {
  const value = valueOf(observed?.value);
  if (value?.project_id != null && value.project_id !== projectId) return null;
  try {
    const data = await projectClient(createClient(config), signal).readFeature(projectId, "welcome");
    return projectWelcome(projectId, data, config.key);
  } catch (error) {
    const denied = [401,403].includes(error?.status);
    const disabled = denied && error.code === "project_tools_off";
    return {source_status: disabled ? "tools_off" : denied ? "denied" : "unavailable", sources:[]};
  }
}
