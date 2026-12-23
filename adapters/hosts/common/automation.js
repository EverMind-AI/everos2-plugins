// A host's files describe what can run. Only this session's evidence can
// establish what did run. No installation or trust change is made on a read.
import fs from "node:fs";
import { readJsonObject } from "#everos/configuration";
import { useChinese } from "../../../core/connection/connection-summary.js";
import { loadedVersion, pluginVersion } from "./installation.js";

const root = new URL("../../../", import.meta.url);
const spec = readJsonObject(new URL("hooks/automation.json", root));

function installed(file) {
  if (typeof file !== "string" || !/^[\w./-]+$/.test(file) || file.startsWith("/") || file.includes("..")) return false;
  try {
    const stat = fs.statSync(new URL(file, root));
    return stat.isFile() && stat.size > 0;
  } catch { return false; }
}

function installation(diskVersion) {
  if (!loadedVersion || !diskVersion) return "incomplete";
  if (loadedVersion !== diskVersion) return "reload_required";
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
  const diskVersion = pluginVersion();
  const automation = { installation: installation(diskVersion), loaded_version: loadedVersion, disk_version: diskVersion, unverified };
  const result = { hooks, hookSurface: check?.hookSurface, automation, hookGuide: "" };
  // A first turn can be inspected before the host has delivered a single
  // completion event. No observation is not a reason to send someone to setup.
  if (hooks === "disabled") {
    result.hookGuide = zh ? "当前助手已关闭部分或全部自动记忆功能，原设置不变。" :
      "Some or all automatic memory features are turned off in this assistant. Your settings are unchanged.";
  } else if (hooks === "untrusted") {
    result.hookGuide = check.hookGuide || (zh ? "要使用自动记忆，还需你本人审核 EverOS。" :
      "Automatic memory needs your review of EverOS.");
  } else if (automation.installation === "reload_required") {
    result.hookGuide = zh ? "当前对话和已安装的 EverOS 版本不同。" : "This chat and the installed EverOS plugin are on different versions.";
  } else if (automation.installation === "incomplete") {
    result.hookGuide = zh ? "当前助手缺少自动记忆所需的插件文件。" :
      "The plugin is missing files needed for automatic memory.";
  }
  return result;
}
