/** Read-only workspace evidence. A directory name alone never establishes ownership. */
import fs from "node:fs";
import path from "node:path";
import { checkoutEvidence } from "../git.js";
import { stripVTControlCharacters } from "node:util";
import { normalizeRemote, recordingAnchors } from "../../core/project/anchors.js";

export const safeLabel = value => {
  const text = stripVTControlCharacters(String(value ?? "")).replace(/[\p{Cc}\p{Cf}]/gu, " ");
  return /evr-|evk[_-]|sk-|bearer|password|api[_-]?key|secret|token/i.test(text) ? "Workspace" : text.slice(0, 160);
};

export function anchorSpelling(kind, value) {
  // macOS resolves /tmp and /var to /private. Match these two system aliases
  // without following arbitrary server-provided paths on the user's machine.
  if (process.platform === "darwin" && kind === "path" && /^\/(tmp|var)\//.test(value)) {
    return "path=/private" + value;
  }
  return kind === "git_remote" ? `git_remote=${normalizeRemote(value)}` : `${kind}=${value}`;
}

export function workspaceAnchors(cwd) {
  return recordingAnchors(checkoutEvidence(cwd));
}

export function readWorkspaceBrief(workspace) {
  let fd;
  try {
    const file = path.join(workspace, "README.md");
    if (!fs.lstatSync(file).isFile()) return "";
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const bytes = Buffer.alloc(4096);
    return bytes.toString("utf8", 0, fs.readSync(fd, bytes));
  } catch { return ""; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
