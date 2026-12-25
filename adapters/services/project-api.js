import { workspaceRequest } from "./client-view.js";
import { createClient } from "./everos.js";
import { invokeTool } from "./mcp-transport.js";
import { projectIntroduction } from "../../core/project/introduction.js";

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

async function source(config, tool, args, signal) {
  const response = await invokeTool(config, tool, args, signal);
  const result = valueOf(response.text);
  if (response.ok) return result;
  return response.denied || ["forbidden", "unauthorized", "unauthenticated", "permission_denied"].includes(result?.code)
    ? {denied:true} : null;
}

// No session, repository, or navigation request. Reading the project home
// and compact task headers neither reassigns the chat nor advances a cursor.
export async function projectSources(config, projectId, observed, signal) {
  const value = valueOf(observed?.value);
  if (value?.project_id != null && value.project_id !== projectId) return null;
  const same = value?.project_id === projectId;
  const home = same && observed.tool === "read" && value.kind === "wiki_index";
  const tasks = same && observed.tool === "board" && value.tasks?.view !== "summary" &&
    Array.isArray(value.tasks?.items) && (value.tasks.items.length > 0 ||
      Object.keys(observed.args ?? {}).every(k => ["project_id", "view", "section", "sort", "limit", "session"].includes(k)));
  const [wiki, board] = await Promise.all([
    home ? value : source(config, "read", {project_id:projectId, ref:"wiki:index.md"}, signal),
    tasks ? value : source(config, "board", {project_id:projectId, section:"tasks", view:"compact", sort:"updated_desc", limit:2}, signal),
  ]);
  // A refusal alone is not evidence that an admin disabled project tools.
  // The authenticated settings read also checks membership of this project.
  if (wiki?.denied && board?.denied) {
    const settings = await projectClient(createClient(config), signal)
      .readFeature(projectId, "mcp").catch(() => null);
    if (settings?.on === false) return { source_status: "tools_off", sources: [] };
  }
  return projectIntroduction(projectId, wiki, board, config.key);
}
