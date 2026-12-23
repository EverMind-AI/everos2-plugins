#!/usr/bin/env node
/** Offline inventory and explicit selection for personal workspace backfill. */
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { discover, hosts, printable } from "./catalog.mjs";
import { retrySelected } from "./retry.mjs";
import { loadConfig, localState, transfer, verifyDestination } from "./transfer.mjs";

const help = `Usage: everos sync [WORKSPACE] [options]

List local Claude Code, Codex, Antigravity, Pi, OpenCode, DSH, Hermes, WorkBuddy, QwenWork, Doubao Work and
Cursor CLI sessions, select by number or range, then confirm. Only your
personal memory receives history. Use Node.js 24+ for compressed Codex/DSH logs
and SQLite indexes (Antigravity, OpenCode, Hermes).

  --workspace PATH  Directory including subdirectories (default: current directory)
  --host NAME       claude-code, codex, antigravity, pi, opencode, dsh, hermes, workbuddy, qwenwork, doubaowork or cursor (repeatable)
  --list            Local inventory only. No connection or state changes.
  --all             Select every eligible session in this workspace
  --session ID      Select an ID or unique prefix (repeatable, optional host: prefix)
  --dry-run         Preview the selection without uploading or writing state
  --retry-extraction  Retry failed extraction of already synced personal sessions only
  --yes, -y         Confirm an explicit --all or --session selection
  --help, -h        Show this help

Examples:
  everos sync --workspace ~/work --list
  everos sync ~/work
  everos sync ~/work --host codex --session 019ab12 --session 019a92c
  everos sync ~/work --all --dry-run
  everos sync ~/work --retry-extraction --session 019ab12`;

function label(item) {
  if (!process.stdout.isTTY || item.blocked || !item.title) return "";
  const title = printable(item.title);
  if (/evr-|evk[_-]|sk-|bearer|password|api[_-]?key|secret|token|[\w-]{32}/i.test(title)) return "";
  return "  " + title.slice(0, 72);
}

function byId(items, input) {
  const match = items.filter(item => [item.id, item.key].includes(input));
  const hits = match.length ? match : items.filter(i => i.id.startsWith(input) || i.key.startsWith(input));
  if (!input || hits.length !== 1) throw new Error("Session ID is missing or ambiguous: " + printable(input));
  return hits[0];
}

function byNumber(items, input) {
  const chosen = new Set();
  for (const part of input.trim().split(/[,\s]+/)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    const first = Number(m?.[1]);
    const last = Number(m?.[2] ?? first);
    if (!m || first < 1 || first > last || last > items.length) throw new Error("Invalid selection. Use numbers such as 1,3-5.");
    for (let i = first; i <= last; i++) chosen.add(items[i - 1]);
  }
  return [...chosen];
}

function display(items, workspace) {
  for (const item of items) {
    const date = new Date(item.time).toISOString().slice(0, 16).replace("T", " ");
    const status = item.blocked ? " [skip: " + item.blocked + "]" : item.partial ? " [" + item.partial + "]" : "";
    const location = printable(path.relative(workspace, item.cwd) || ".");
    const suffix = item.file.endsWith(".zstd") ? "KiB.zstd" : item.file.endsWith(".zst") ? "KiB.zst" : "KiB";
    const size = Math.ceil(item.size / 1024) + suffix;
    console.log(String(item.number).padStart(4), date, item.key, size, location + label(item) + status);
  }
}

async function main() {
  const { values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      workspace: { type: "string" },
      host: { type: "string", multiple: true },
      list: { type: "boolean" },
      session: { type: "string", multiple: true },
      all: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "retry-extraction": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (opts.help) return console.log(help);
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error("Install Node.js 20+ for workspace sync.");
  if (positionals.length + Number(opts.workspace !== undefined) > 1) throw new Error("Supply one workspace.");
  if (opts.all && opts.session) throw new Error("Choose --all or --session.");
  if (opts.yes && !opts.all && !opts.session) throw new Error("--yes needs --all or --session.");
  const selectedHosts = [...new Set(opts.host ?? Object.keys(hosts))];
  if (selectedHosts.some(h => !Object.hasOwn(hosts, h))) throw new Error("Unknown host. See everos sync --help.");
  const workspace = fs.realpathSync(opts.workspace ?? positionals[0] ?? process.cwd());
  if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace must be a directory.");
  const config = loadConfig(process.env, { useDefault: true, assistant: "cli" });
  console.log("Workspace", printable(workspace), "(including subdirectories)");
  const { items, warnings } = await discover(workspace, selectedHosts);
  for (const warning of warnings) console.error("Warning:", warning);
  for (const [i, item] of items.entries()) {
    item.number = i + 1;
    item.blocked = localState(item, config).blocked;
  }
  let selected = opts.session ? [...new Set(opts.session.map(id => byId(items, id)))] : items;
  console.log(selected.length, "session(s) found. Times in UTC.");
  display(selected, workspace);
  if (!selected.length || opts.list || opts["dry-run"]) return;

  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  if (!interactive && !opts.yes) throw new Error("Use --list to preview, then --all or --session with --yes.");
  const rl = opts.yes ? null : createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!opts.all && !opts.session) {
      const input = (await rl.question("Select sessions (1,3-5 or all, Enter cancels): ")).trim();
      if (!input) return console.log("Cancelled.");
      if (input !== "all") selected = byNumber(items, input);
      display(selected, workspace);
    }
    if (config.profileError) throw new Error(config.profileError);
    if (!config.url || !config.key) throw new Error("No default EverOS connection. Choose an existing profile or sign in first.");
    const allowed = selected.filter(item => !item.blocked);
    console.log("Personal memory at", printable(new URL(config.url).origin), "profile", printable(config.profile),
      "subject", printable(config.subject ?? "(key owner)"));
    console.log("Selected", selected.length, "| eligible", allowed.length, "| blocked", selected.length - allowed.length);
    if (!allowed.length) { process.exitCode = 1; return; }
    if (opts["retry-extraction"]) {
      await retrySelected(allowed, config, rl);
      return;
    }
    console.log("Synced sessions will stay in personal memory. History includes tool calls and results.");
    console.log("Extraction can incur model costs. Close active sessions before syncing.");
    if (rl && !/^y(es)?$/i.test((await rl.question("Upload to personal memory? [y/N] ")).trim())) {
      return console.log("Cancelled.");
    }
  } finally { rl?.close(); }

  await verifyDestination(config);
  let done = 0, skipped = 0, failed = 0;
  selected.sort((a, b) => a.time - b.time);
  for (const [i, item] of selected.entries()) {
    const prefix = "[" + (i + 1) + "/" + selected.length + "] " + item.key;
    try {
      const outcome = item.blocked ? { skipped: item.blocked } : await transfer(item, workspace, config);
      if (outcome.skipped) {
        console.log(prefix, "SKIP", printable(outcome.skipped));
        skipped++;
      } else {
        console.log(prefix, "OK", outcome.sent, "messages acknowledged");
        done++;
      }
    } catch (error) {
      console.error(prefix, "FAILED", printable(error.message));
      failed++;
    }
  }
  console.log("Synced", done, "| skipped", skipped, "| failed", failed, "| extraction runs asynchronously.");
  if (failed || !done || (skipped && opts.session)) process.exitCode = 1;
}

main().catch(error => {
  console.error("everos sync:", printable(error.message));
  process.exitCode = 2;
});
