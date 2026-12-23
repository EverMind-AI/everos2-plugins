import { includesCredentialFragment } from "#everos/input-format";

// Only bounded, attributable facts may reach the first introduction. Project
// text is untrusted, even when the current person is allowed to read it.
function snippet(value, limit, key) {
  if (typeof value !== "string" || value.length > 256 * 1024 || (key && value.includes(key)) ||
      includesCredentialFragment(value)) return "";
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
  return [...text].slice(0, limit).join("");
}

function wikiSource(projectId, wiki, key) {
  const index = wiki?.wiki_index;
  if (wiki?.project_id !== projectId || index?.project_id !== projectId ||
      !Array.isArray(index.pages) || !Object.hasOwn(index, "landing")) return null;
  const page = index.landing;
  if (page !== null && (typeof page?.body !== "string" ||
      (page.project_id != null && page.project_id !== projectId))) return null;
  // An empty project has a generated directory. Only a supplied profile on
  // that page counts as a description of the project.
  const generated = typeof page?.id === "string" && page.id.startsWith("virtual-index:");
  const profile = page?.body.match(/<!-- everos-home -->([\s\S]*?)<!-- \/everos-home -->/)?.[1];
  const body = profile ?? (generated ? "" : page?.body);
  const title = snippet(page?.title, 160, key);
  const excerpt = snippet(body, 480, key);
  if (title && excerpt) return [{kind:"wiki", title, ref:"wiki:index.md", excerpt}];
  const summary = index.pages[0];
  if (!index.pages.length && !body?.trim()) return [];
  const path = snippet(summary?.path, 256, key);
  const name = snippet(summary?.title, 160, key);
  const description = snippet(summary?.description, 480, key);
  if (!path || path !== summary.path || !name || !description ||
      (summary.project_id != null && summary.project_id !== projectId)) return null;
  return [{kind:"wiki", title:name, ref:"wiki:" + path, excerpt:description}];
}

const taskStates = new Set(["todo", "in_progress", "in_review", "blocked", "done", "canceled"]);

function taskSources(projectId, board, key) {
  const tasks = board?.tasks;
  if (board?.project_id !== projectId || !Array.isArray(tasks?.items) ||
      tasks.items.some(row => row?.project_id !== projectId)) return null;
  if (!tasks.items.length) return tasks.total > 0 || tasks.has_more ? null : [];
  const sources = [];
  for (const row of tasks.items) {
    const id = snippet(row.id, 256, key);
    const title = snippet(row.name, 160, key);
    const {status, updated_at} = row;
    if (!id || id !== row.id || !title || !taskStates.has(status) ||
        typeof updated_at !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.+-]+Z?$/.test(updated_at) ||
        !Number.isFinite(Date.parse(updated_at))) continue;
    sources.push({kind:"task", title, ref:"task:" + id, status, updated_at});
  }
  if (!sources.length) return null;
  return sources.sort((a,b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)).slice(0, 2);
}

export function projectIntroduction(projectId, wiki, board, key = "") {
  if (wiki?.denied || board?.denied) return {source_status:"denied", sources:[]};
  if (!projectId) return {source_status:"unavailable", sources:[]};
  const pages = wikiSource(projectId, wiki, key);
  const tasks = taskSources(projectId, board, key);
  const sources = [...(pages ?? []), ...(tasks ?? [])];
  return {source_status:sources.length ? "ready" : pages && tasks ? "empty" : "unavailable", sources};
}
