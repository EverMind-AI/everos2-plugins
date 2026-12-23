// Optional diagnostics. This file is shipped only in the separate probe ZIP.
// Never persist prompt text, replies, tool data, paths or session identifiers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const allowed = new Set(["UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse"]);
const event = process.argv[2];
if (allowed.has(event)) {
  try {
    const file = path.join(os.homedir(), ".everos-doubao-events.jsonl");
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(file, flags, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.nlink === 1 && stat.size < 256 * 1024) {
        fs.writeSync(fd, JSON.stringify({ event, at: new Date().toISOString() }) + "\n");
      }
    } finally { fs.closeSync(fd); }
  } catch { /* A diagnostic must never interrupt a task. */ }
}
