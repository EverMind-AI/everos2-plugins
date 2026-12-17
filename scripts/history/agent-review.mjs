/** Short evidence for the initiating agent. No model calls or transcript cache. */
import fs from "node:fs";
import path from "node:path";
import { stripHostWrappers } from "../../claude-code/hooks/scripts/lib/query.js";
import { deadline } from "../../claude-code/hooks/scripts/lib/everos.js";
import { privacySignal } from "./prescreen.mjs";

function clean(value, limit) {
  if (typeof value !== "string" || value.length > 4096 || privacySignal(value, true) === "privacy_hold") return "";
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
  if (entry.fixed || !entry.project_id || screen.reason !== "git_remote" || !screen.model_eligible) return screen.reason;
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

function readme(workspace) {
  let fd;
  try {
    const file = path.join(workspace, "README.md");
    if (!fs.lstatSync(file).isFile()) return "";
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const bytes = Buffer.alloc(4096);
    return brief(bytes.toString("utf8", 0, fs.readSync(fd, bytes)));
  } catch { return ""; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export async function agentPacket(preview, evidence, client, projects, matches) {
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
      entry.prescreen.warning ?? "", ...parts]);
  });
  const backgrounds = await Promise.all([...ids].map(async id => {
    const name = clean(projects.find(p => p.id === id)?.name, 96) || id;
    let description = "", source = "profile";
    try {
      const data = await client.workspace("GET", "/collab/projects/" + encodeURIComponent(id) + "/profile", undefined, deadline(2000));
      description = brief(data?.markdown) || brief(data?.profile?.approved_sections?.map(s => s.text).join("\n"));
    } catch { /* Optional context only. */ }
    if (!description && matches.length === 1 && matches[0].id === id &&
        matches[0].anchors.some(a => a.kind === "git_remote")) {
      description = readme(preview.workspace);
      source = "readme";
    }
    return { id, name, source: description ? source : "name", description };
  }));
  return { mode: "agent_review", preview_id: preview.id, days: preview.days, total: preview.entries.length,
    projects: backgrounds, columns: ["number", "git_project", "host", "messages", "utc", "warning", "title", "preview", "first", "last", "middle1?", "middle2?"],
    rows, omitted: Array.from(omitted, ([reason, numbers]) => ({ reason, numbers })), warnings: preview.warnings };
}
