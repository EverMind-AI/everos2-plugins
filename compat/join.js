// Installed as hooks/scripts/lib/join.js. Keep the CLI and historical exports
// available without making any of them an alternate application workflow.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { onboarding } from "../core/connection/connect.js";
import { redeemInvite } from "../core/onboarding/redeem-invite.js";
import { loadConfig } from "../infra/config.js";

export { redeemInvite };
export { extractInviteCode, decodeInviteEngine, isWorkspaceInvite } from "../adapters/services/invitations/invite-code.js";
export { deviceName, existingAbsDir, isInsideDir, gitUserName, gitUserEmail, readProfiles, writeClientConfig } from "../infra/local-identity.js";
export { joinUpdatedInput } from "../adapters/hosts/common/join-input.js";

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

async function runCli(argv) {
  let stdin = false;
  let independent = false;
  let rawCode = null;
  let name = null;
  let email = null;
  let url = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--code" || arg === "--join") && i + 1 < argv.length) rawCode = argv[++i];
    else if (arg === "--stdin") stdin = true;
    else if (arg === "--independent") independent = true;
    else if (arg === "--name" && i + 1 < argv.length) name = argv[++i];
    else if (arg === "--email" && i + 1 < argv.length) email = argv[++i];
    else if (arg === "--url" && i + 1 < argv.length) url = argv[++i];
    else if (!arg.startsWith("-") && rawCode === null) rawCode = arg;
  }
  const config = loadConfig(process.env, { independent });
  if (stdin) {
    if (rawCode) throw new Error("Supply one connection code only.");
    if (process.stdin.isTTY) {
      process.stderr.write("Paste a single code (hidden), then press Enter: ");
      const input = createInterface({ input: process.stdin, terminal: true });
      try {
        rawCode = await input.question("");
      } finally {
        input.close();
        process.stderr.write("\n");
      }
    } else {
      rawCode = fs.readFileSync(0, "utf8").trim();
    }
  }
  if (!rawCode || argv.includes("--help")) {
    process.stderr.write("Usage: node join.js <invite-code> | --stdin [--independent] [--name <name>] [--email <email>] [--url <service>]\n");
    process.stderr.write(`${onboarding(config)}\n`);
    process.stderr.write("Use --independent only to start a separate connection for this assistant while keeping an older shared configuration.\n");
    process.exitCode = argv.includes("--help") ? 0 : 2;
    return;
  }
  const res = await redeemInvite({ rawCode, url, name, email, config, review: true, switchPrompt: () => "browser" });
  if (res.reviewUrl) {
    const { openReview } = await import("../adapters/hosts/common/web-login.js");
    await openReview(res);
  }
  (res.ok ? process.stdout : process.stderr).write(`${res.message}\n`);
  process.exitCode = res.ok ? 0 : 1;
}

if (isDirectRun()) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`EverOS: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
