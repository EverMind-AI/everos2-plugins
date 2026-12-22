// Read only the tracked index in the selected checkout.
import { execFileSync } from "node:child_process";

export function tracked(workspace, args) {
  try {
    return execFileSync("git", args, { cwd: workspace, encoding: "utf8", timeout: 2000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; } // Optional evidence only, including oversized repositories.
}
