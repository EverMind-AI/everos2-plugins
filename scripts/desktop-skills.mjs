// Desktop apps discover individual skill folders in a shared user directory.
// Keep the authoritative instructions and standalone worker in the MCP adapter.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const skills = ["everos-manage", "handoff", "project-memory", "import-history"];
const marker = ".everos-managed";
const worker = "scripts/history.mjs";
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function payload(plugins, host, name) {
  const source = path.join(plugins, "claude-code/skills", name);
  let text = fs.readFileSync(path.join(source, "SKILL.md"), "utf8");
  if (!text.startsWith("---\nname: " + name + "\n")) throw new Error("Invalid skill source: " + name);
  const files = new Map();
  if (name === "import-history") {
    text = text.replaceAll("claude-code", host);
    text = text.replace(/   Tell the user the number of selected sessions,[\s\S]*?extraction is complete\./,
      "   Run start and resume in the foreground. Allow enough time for all selected sessions. " +
      "Report the returned upload counts and extraction state separately. " +
      "A queued response alone does not prove that uploading started. " +
      "If the command times out or progress is unclear, check status for this batch. " +
      "Resume only when asked, using the original batch ID.");
    if (!text.includes("Run start and resume in the foreground")) throw new Error("Missing desktop upload instructions.");
    if (!text.includes("--host " + host) || !text.includes("--source " + host)) throw new Error("Missing desktop history command.");
    files.set(worker, fs.readFileSync(path.join(source, worker), "utf8"));
  } else if (name === "everos-manage") {
    text = text.replace(/^  - Host entry syntax: .*$/m, "  - Host entry syntax: `everos <cmd>` (for example, `everos status`).")
      .replace(/^-.+For Codex hook review, .*\n/m, "")
      .replace("Prefer the built-in browser and\n   use only the side panel in Codex.", "Prefer the built-in browser.");
  }
  if (host === "qwenwork") {
    const [title, hint] = {
      "everos-manage": ["Manage EverOS", "Check my connection and explain the recording scope."],
      handoff: ["EverOS handoff", "Show my incoming handoffs without claiming a task."],
      "project-memory": ["EverOS project memory", "Summarize the project decisions and cite the sources."],
      "import-history": ["Review EverOS history", "Preview supported sessions from the past two days without uploading."],
    }[name];
    text = text.replace(/^description: (.*)$/m, (_, description) => [
      "name_en: " + title, "description: " + JSON.stringify(description),
      "description_en: " + JSON.stringify(description), "argument-hint: " + hint,
      "argument-hint-en: " + hint, "user-invocable: true",
    ].join("\n"));
  }
  files.set("SKILL.md", text);
  return files;
}

// Only retire a directory whose complete contents still match our last install.
// Never follow links or remove extra files introduced by the user or host.
function digest(host, name, files) {
  const hash = createHash("sha256").update(host + "/" + name);
  for (const key of [...files.keys()].sort()) hash.update("\0" + key + "\0").update(files.get(key));
  return hash.digest("hex");
}

function owned(dir, host, name) {
  if (!stat(dir)?.isDirectory() || !stat(path.join(dir, marker))?.isFile()) return false;
  const files = new Map();
  for (const file of fs.readdirSync(dir)) {
    if (file === marker) continue;
    const full = path.join(dir, file);
    if (file === "scripts" && name === "import-history") {
      if (!stat(full)?.isDirectory() || fs.readdirSync(full).length !== 1) return false;
      if (!stat(path.join(dir, worker))?.isFile()) return false;
      files.set(worker, fs.readFileSync(path.join(dir, worker)));
    } else if (file === "SKILL.md" && stat(full)?.isFile()) {
      files.set(file, fs.readFileSync(full));
    } else return false;
  }
  return fs.readFileSync(path.join(dir, marker), "utf8") === digest(host, name, files);
}

export function withDesktopSkills(action, host, plugins, dir, configure) {
  const root = path.join(dir, "skills");
  const remove = action === "uninstall";
  const check = action === "check";
  const preserved = [];
  const changes = [];
  const existing = stat(root);
  if (existing && !existing.isDirectory()) {
    if (!remove) throw new Error("Expected a regular skills directory: " + root);
    return { ...configure(), preserved: [root] };
  }
  for (const name of skills) {
    const target = path.join(root, name);
    const present = Boolean(stat(target));
    if (present && !owned(target, host, name)) {
      if (!remove && !check) throw new Error("Move the existing or modified skill before installing: " + target);
      preserved.push(target);
      continue;
    }
    if (remove && !present) continue;
    const files = remove ? null : payload(plugins, host, name);
    if (files && present && fs.readFileSync(path.join(target, marker), "utf8") === digest(host, name, files)) continue;
    changes.push({ target, name, present, files });
  }
  if (check) {
    const state = configure();
    const ready = !changes.length && !preserved.length;
    return { ...state, skillsReady: ready, ok: state.ok && ready,
      ...(!ready && state.installed ? { error: "Desktop skills are missing, outdated or modified.", preserved } : {}) };
  }
  if (!changes.length) return { ...configure(), preserved };

  fs.mkdirSync(root, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dir, ".everos-skills-"));
  const rollback = [];
  let keepBackup = false;
  try {
    for (const { target, name, present, files } of changes) {
      const next = path.join(stage, name);
      if (files) {
        for (const [rel, text] of files) {
          fs.mkdirSync(path.dirname(path.join(next, rel)), { recursive: true });
          fs.writeFileSync(path.join(next, rel), text);
        }
        fs.writeFileSync(path.join(next, marker), digest(host, name, files));
      }
      if (present) {
        const backup = next + ".previous";
        fs.renameSync(target, backup);
        rollback.push(() => fs.renameSync(backup, target));
        if (!owned(backup, host, name)) throw new Error("Skill changed during install: " + name);
      }
      if (files) {
        fs.renameSync(next, target);
        rollback.push(() => fs.renameSync(target, next));
      }
    }
    return { ...configure(), preserved };
  } catch (error) {
    try {
      for (const undo of rollback.reverse()) undo();
    } catch (rollbackError) {
      keepBackup = true;
      throw new AggregateError([error, rollbackError], "Restore skills from " + stage);
    }
    throw error;
  } finally {
    if (!keepBackup) fs.rmSync(stage, { recursive: true, force: true });
  }
}
