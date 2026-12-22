// A host's files describe what can run. Only this session's evidence can
// establish what did run. No installation or trust change is made on a read.
import fs from "node:fs";
import { readJsonObject } from "#everos/configuration";
import { useChinese } from "../../../core/connection/connection-summary.js";
import { pluginVersion } from "./installation.js";

const root = new URL("../../../", import.meta.url);
const loadedVersion = pluginVersion();
const spec = readJsonObject(new URL("hooks/automation.json", root));

function installed(file) {
  if (typeof file !== "string" || !/^[\w./-]+$/.test(file) || file.startsWith("/") || file.includes("..")) return false;
  try {
    const stat = fs.statSync(new URL(file, root));
    return stat.isFile() && stat.size > 0;
  } catch { return false; }
}

function installation() {
  if (!loadedVersion || !pluginVersion()) return "incomplete";
  if (loadedVersion !== pluginVersion()) return "reload_required";
  // Managed desktop hooks are registered in the user's settings at install time.
  // File presence alone never certifies that a live event ran.
  if (spec.commands) {
    const complete = spec.commands.UserPromptSubmit && spec.commands.Stop &&
      Object.values(spec.commands).every(file => installed("hooks/scripts/" + file));
    return complete ? "present" : "incomplete";
  }
  if (spec.entry) return [spec.entry, "hooks/scripts/lib/generic-capture.js", "hooks/scripts/lib/recall.js"]
    .every(installed) ? "present" : "incomplete";
  if (!installed(spec.manifest) || !installed("hooks/node.sh")) return "incomplete";
  const events = readJsonObject(new URL(spec.manifest, root))[spec.group];
  for (const name of ["capture", "recall"]) {
    const handlers = events?.[spec[name]];
    if (!Array.isArray(handlers) || !installed("hooks/scripts/" + name + ".js")) return "incomplete";
    const commands = handlers.flatMap(h => h?.hooks ?? h);
    if (!commands.some(h => typeof h?.command === "string" && h.command.includes("node.sh") &&
        h.command.trim().endsWith(" " + name + ".js"))) return "incomplete";
  }
  return "present";
}

export function inspectAutomation(config, check, observed = {}) {
  const zh = useChinese(config);
  const hooks = check?.hooks ?? "not_verified";
  const unverified = ["capture", "recall"].filter(key => !observed[key] || observed[key] === "not_verified");
  const automation = { installation: installation(), loaded_version: loadedVersion, unverified };
  const result = { hooks, hookSurface: check?.hookSurface, automation, hookGuide: "" };
  if (!unverified.length || hooks === "disabled") return result;

  const missing = automation.installation !== "present";
  const where = check?.hookGuide || spec[zh ? "zh" : "en"];
  const help = missing ? (zh ? "请按 INSTALL.md 检查插件文件及已加载的版本。" :
    "Check the plugin files and loaded version using INSTALL.md.") : where;
  const names = unverified.map(key => !zh ? key : key === "capture" ? "自动记录" : "自动召回");
  result.hookGuide = zh
    ? names.join("和") + "尚待验证。在允许记录的项目对话中使用后，请用 everos_status 复查。若仍未生效，" + help
    : "Not yet verified: " + names.join(" and ") + ". Recheck with everos_status after working in an eligible project conversation. If still missing: " + help;
  return result;
}
