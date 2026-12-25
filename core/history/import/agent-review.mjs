import { historyContext } from "#everos/history-api";
/** Short evidence for the initiating agent. No model calls or transcript cache. */
import { readWorkspaceBrief } from "#everos/history-workspaces";
import { stripHostWrappers } from "../../memory/query.js";
import { includesCredential } from "#everos/credentials";
import { deadline } from "#everos/memory-client";
import { privacySignal } from "./prescreen.mjs";

function clean(value, limit) {
  if (typeof value !== "string" || value.length > 4096 || includesCredential(value) ||
      privacySignal(value, true) === "privacy_hold") return "";
  const text = stripHostWrappers(value).replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/(?:https?|file):\/\/\S+|(?:[a-z]:[\\/]|~?\/)[^\s，。；]+/gi, "[path]")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!text || privacySignal(text, true) === "privacy_hold" ||
      /(?:^|\s)\[?(?:ERROR|WARN|INFO|DEBUG)\b/.test(text) ||
      /[<>`{}]|[a-z0-9_+-]{32,}|\d{10,}/i.test(text) ||
      /^(?:\[path\]|ok|yes|go|continue|go on|好|好的|行|可以|是|继续|确认|允许|改)[.!。！ ]*$/i.test(text)) return "";
  return [...text].slice(0, limit).join("");
}

// This is a default selection policy, not a change to the original binding.
// Keep skipped numbers for on-demand details without exposing their excerpts.
export function agentOmission(entry) {
  const screen = entry.prescreen;
  if (entry.fixed || !entry.project_id || !["git_remote","manual_root"].includes(screen.reason) || !screen.model_eligible) return screen.reason;
  if (screen.warning && !["technical_term", "workspace_path"].includes(screen.warning)) return screen.warning;
  return null;
}

export function agentEvidence(item, messages) {
  const title = clean(item.title, 80);
  const snippet = clean(item.snippet, 60);
  const queries = [];
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content !== "string" || m.content.split("\n", 7).length > 6) continue;
    const query = clean(m.content, 80);
    if (query) queries.push(query);
  }
  const fields = [title, snippet, queries[0] ?? "", queries.at(-1) ?? ""];
  const parts = fields.map((text, i) => fields.indexOf(text) === i ? text : "");
  // For sparse endpoints, add two distinct informative questions in order.
  // No second scan, summary call or expansion of the 300-character budget.
  if (queries.length > 2 && (!title || [title, parts[2], parts[3]].some(s => [...s].length < 8))) {
    const pool = [...new Set(queries.slice(1, -1))].filter(q => !fields.includes(q) && [...q].length >= 6);
    const selected = new Set([...pool].sort((a, b) => b.length - a.length).slice(0, 2));
    const room = Math.floor((300 - [...parts.join("")].length) / (selected.size || 1));
    for (const q of pool) {
      if (selected.has(q) && room >= 6) parts.push([...q].slice(0, room).join(""));
    }
  }
  return parts;
}

function brief(text) {
  if (typeof text !== "string") return "";
  return [...text.slice(0, 4096).split(/\r?\n/).slice(0, 20)
    .map(line => clean(line.replace(/^#+\s*/, ""), 180)).filter(Boolean).join(" ")].slice(0, 300).join("");
}

// Share the evidence budget between the project and its individual checkouts.
// Directory numbers refer to the private selection, never to absolute paths.
function combine(parts, limit = 300) {
  const pieces = parts.filter(Boolean);
  let remaining = limit;
  return pieces.map((piece, index) => {
    const budget = Math.floor((remaining + 1) / (pieces.length - index)) - 1;
    if (budget < 1) return "";
    const text = [...piece].slice(0, budget).join("");
    remaining -= [...text].length + 1;
    return text;
  }).filter(Boolean).join("\n");
}

export async function projectBackground(client, id, includeWiki = true) {
  const read = async kind => {
    try {
      const value = await historyContext(client, id, kind, deadline(2000));
      if (value?.project_id != null && value.project_id !== id) return null;
      return value;
    } catch { return null; } // Optional context never grants review or import access.
  };
  const [data, wiki] = await Promise.all([read("profile"), includeWiki ? read("wiki") : null]);
  const sections = data?.profile?.approved_sections;
  const profile = brief(data?.markdown) || (Array.isArray(sections) ?
    brief(sections.map(section => section?.text).filter(t => typeof t === "string").join("\n")) : "");
  const pages = wiki?.project_id === id && Array.isArray(wiki.pages) ?
    brief(wiki.pages.slice(0, 12).map(page => [page?.title, page?.description]
      .filter(v => typeof v === "string").join(" ")).join("\n")) : "";
  return { id, source: profile ? "profile" : pages ? "repository_wiki" : "name",
    description: combine([profile, pages]) };
}

export async function agentPacket(preview, evidence, client, projects, matches, suppliedDescription, background) {
  const rows = [], omitted = new Map(), ids = new Set();
  preview.entries.forEach((entry, index) => {
    const number = index + 1;
    const parts = evidence.get(entry);
    if (!parts?.some(Boolean)) {
      const reason = agentOmission(entry) ?? (parts === null ? "changed" : "no_safe_text");
      if (!omitted.has(reason)) omitted.set(reason, []);
      omitted.get(reason).push(number);
      return;
    }
    ids.add(entry.project_id);
    rows.push([number, entry.project_id, entry.host, entry.messages_total, new Date(entry.time).toISOString().slice(0, 16),
      [entry.prescreen.warning, entry.partial].filter(Boolean).join(" "), ...parts]);
  });
  const backgrounds = await Promise.all([...ids].map(async id => {
    const name = clean(projects.find(p => p.id === id)?.name, 96) || id;
    const projectBrief = preview.invitation && background?.id === id
      ? background : await projectBackground(client, id, !!preview.invitation);
    let { source, description } = projectBrief;
    if (preview.invitation?.roots) {
      const notes = [];
      for (const [i, root] of preview.invitation.roots.entries()) {
        if (!preview.entries.some(entry => entry.root_numbers.includes(i + 1))) continue;
        const note = brief(readWorkspaceBrief(root.dir));
        if (note) notes.push("#" + (i + 1) + " " + note);
      }
      const extra = brief(suppliedDescription);
      if (!description && (notes.length || extra)) source = notes.length ? "readme" : "user";
      // Allocate the README space before clipping each checkout so a long
      // first README cannot hide all following folders.
      const context = combine([description, extra], notes.length ? 150 : 300);
      const readmes = combine(notes, 300 - [...context].length - Number(!!context));
      description = [context, readmes].filter(Boolean).join("\n");
    } else if (!description && matches.length === 1 && matches[0].id === id &&
        matches[0].anchors.some(a => a.kind === "git_remote")) {
      description = brief(readWorkspaceBrief(preview.workspace));
      source = "readme";
    }
    return { id, name, source: description ? source : "name", description };
  }));
  return { mode: "agent_review", preview_id: preview.id, days: preview.days, total: preview.entries.length,
    ...(preview.invitation?.roots && {
      manual_numbers:preview.entries.flatMap((e,i)=>e.prescreen.reason==="manual_root" ? [i+1] : []),
      locations:preview.entries.map((e,i)=>({number:i+1,roots:e.root_numbers,reason:e.prescreen.reason})),
      groups:preview.invitation.roots.map((root,i)=>({number:i+1,label:root.label,manual:root.manual,
        sessions:preview.entries.filter(e=>e.root_numbers.includes(i+1)).length})),
    }),
    projects: backgrounds, columns: ["number", preview.invitation?.roots ? "project" : "git_project", "host", "messages", "utc", "warning", "title", "preview", "first", "last", "middle1?", "middle2?"],
    rows, omitted: Array.from(omitted, ([reason, numbers]) => ({ reason, numbers })), warnings: preview.warnings };
}
