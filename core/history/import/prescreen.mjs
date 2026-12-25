/** Suggestions are local evidence, never an upload decision. */
import paths from "node:path";
import { within } from "#everos/history-catalog";
import { includesCredentialFragment } from "#everos/credentials";

const location = /(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\|https?:\/\/(?:localhost|127\.0\.0\.1))/i;
const technical = /(?:api[ _-]?keys?|password|secret|bearer)(?=\s*(?:配置|管理|逻辑|校验|验证|文档|接口|轮换|认证|字段|脱敏|加密|设置|config(?:uration)?\b|validation\b|rotation\b|authentication\b|management\b|field\b))/gi;

export function sensitive(text) {
  return location.test(text) || privateText(text);
}

function privateText(text) {
  return includesCredentialFragment(text) ||
    /(?:\bgh[pousr]_[a-z0-9]{20,}|github_pat_|-----BEGIN .*PRIVATE KEY)/i.test(text) ||
    /[\p{Cf}]|\bsk-[\w-]+|bearer|password|api[ _-]?key|secret|(?:token|\u5bc6\u7801|\u5bc6\u94a5|\u53e3\u4ee4)\s*(?:[=:\uff1a]|\u662f|\u4e3a)|[\w.+-]{1,128}@[\w.-]{1,253}\.\w+|do not share|don['’]t share|keep (?:this )?private|personal only|salary|payroll|medical records?|\u4e0d\u8981\u5171\u4eab|\u7981\u6b62\u5171\u4eab|\u4e0d\u8bb8\u5171\u4eab|\u4e0d\u8981\u5206\u4eab|\u4e0d\u8981\u544a\u8bc9|\u4ec5\u4f9b\u4e2a\u4eba|\u4e0d\u8981\u5916\u4f20|\u5207\u52ff\u5916\u4f20|\u4e2a\u4eba\u85aa\u8d44|\u7ee9\u6548\u8bc4\u4ef7|\u4ec5\u9650\u672c\u4eba|\u522b\u5206\u4eab|\u85aa\u916c|\u5de5\u8d44\u5355|\u75c5\u5386|\u8eab\u4efd\u8bc1\u53f7/iu.test(text);
}

// Only structured locations. Never interpret shell commands, patches or chat as paths.
function* locations(messages) {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      const name = call.function?.name;
      const edit = /^(?:write|edit|multiedit|write_file|edit_file|replace)$/i.test(name);
      if (!edit && !/^(?:exec_command|bash|shell|run_command)$/i.test(name)) continue;
      let args = call.function.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { yield null; continue; }
      }
      const file = args?.file_path ?? args?.filePath ?? args?.path;
      const dir = args?.workdir ?? args?.cwd ?? args?.Cwd;
      if (edit) yield typeof file === "string" && file ? { dir: paths.dirname(file), edit } : null;
      else if (dir !== undefined) yield { dir, edit };
    }
  }
}

// Only the consented host review may distinguish technical references from
// private values. Keep the stricter filter on all outbound JEV inputs.
// A home-directory path is a project hint only when every occurrence is
// rooted in this checkout. Import preserves the original, unredacted log.
function checkoutPaths(text, workspace) {
  if (!workspace || /https?:\/\/(?:localhost|127\.0\.0\.1)/i.test(text)) return false;
  const roots = [workspace].flat().map(root => root.replaceAll("\\", "/"));
  const paths = text.match(/(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s"'<>，。；]*/gi) ?? [];
  return paths.length > 0 && paths.every(raw => {
    const file = raw.replaceAll("\\", "/");
    return roots.some(root => file === root || file.startsWith(root + "/")) &&
      !/(?:\/\.|%|\/(?:credentials?|secrets?|id_rsa|id_ed25519)(?:[./]|$)|\.(?:pem|key|p12|pfx)\b)/i.test(file);
  });
}

export function privacySignal(text, agentReview, workspace) {
  if (!sensitive(text)) return null;
  if (!agentReview || privateText(text.replace(technical, ""))) return "privacy_hold";
  if (!location.test(text)) return "technical_term";
  return checkoutPaths(text, workspace) ? "workspace_path" : "local_path";
}

export function prescreen(item, target, messages, workspace, lookup, agentReview = false) {
  const hold = { group: "exclude", reason: "privacy_hold" };
  let warning = typeof item.title === "string" ? privacySignal(item.title, agentReview, workspace) : null;
  if (warning === "privacy_hold") return hold;
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content !== "string") continue;
    const signal = privacySignal(message.content, agentReview, workspace);
    if (signal === "privacy_hold") return hold;
    if (signal && warning !== "local_path" && (signal !== "technical_term" || !warning)) warning = signal;
  }
  const screen = classify(item, target, messages, workspace, lookup);
  return warning ? { ...screen, warning } : screen;
}

function classify(item, target, messages, workspace, lookup) {
  const review = reason => ({ group: "review", reason });
  if (target.fixed) return { group: "fixed", reason: target.reason };
  if (target.destination === "pending") return review(target.reason);
  const multi = Array.isArray(workspace);
  const ids = new Set();
  const seen = new Set();
  const unmatched = new Set();
  for (const tool of locations(messages)) {
    const location = tool?.dir;
    if (typeof location !== "string" || !location || location.length > 4096) return review("unknown_location");
    const dir = paths.resolve(item.cwd, location);
    // A command run at the launch root adds no new evidence. Edits there still count.
    if (!tool.edit && dir === paths.resolve(item.cwd)) continue;
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (seen.size > 12) return review("location_limit");
    const inside = [workspace].flat().some(root => {
      const rel = paths.relative(root, dir);
      return !paths.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + paths.sep) && within(root, dir);
    });
    if (!inside) {
      return review("outside_workspace");
    }
    const evidence = lookup(dir);
    if (!evidence.readable) return review("unknown_location");
    if (!evidence.matches.length) unmatched.add(evidence.root);
    if (unmatched.size > 1) return review("mixed_projects");
    for (const match of evidence.matches) {
      if (!evidence.manual && !match.anchors.some(a => a.kind === "git_remote")) return review("weak_anchor");
      ids.add(match.id);
    }
  }
  if (ids.size > 1 || (ids.size && (unmatched.size || (target.project_id && !ids.has(target.project_id))))) {
    return review("mixed_projects");
  }
  if (ids.size && !target.project_id) {
    return { ...review("work_in_other_repo"), suggested_project_id: [...ids][0] };
  }
  if (target.reason === "no_project_match") return { ...review(target.reason), model_eligible: true };
  if (multi) {
    if (unmatched.size || !target.evidence.length || target.evidence.some(e=>!e.selectedRoot || e.matches.length!==1 ||
        e.matches[0].id!==target.project_id)) return review("outside_workspace");
    const manual = target.evidence.some(e=>e.manual) || [...seen].some(dir=>lookup(dir).manual);
    return {group:manual ? "review" : "recommend", reason:manual ? "manual_root" : "git_remote",
      suggested_project_id:target.project_id,model_eligible:true};
  }
  if (unmatched.size || !target.evidence.length || !target.evidence.every(e => e.readable &&
      e.matches.length === 1 && e.matches[0].id === target.project_id &&
      e.matches[0].anchors.some(a => a.kind === "git_remote"))) return review("weak_anchor");
  return { group: "recommend", reason: "git_remote", suggested_project_id: target.project_id, model_eligible: true };
}
