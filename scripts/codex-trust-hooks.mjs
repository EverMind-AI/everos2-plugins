#!/usr/bin/env node
/**
 * Trust the EverOS plugin's hooks in Codex without the interactive /hooks screen.
 *
 *   node scripts/codex-trust-hooks.mjs [--check] [plugin id, default everos@everos2]
 *
 * With --check nothing is written: exit 0 when every hook is trusted, 1 when not.
 * `install.mjs install|update` already does this; this is the step on its own.
 * How it is done: trustCodexHooks in install.mjs. Honours CODEX_HOME.
 *
 * Prints one JSON line: {"trusted": [event...], "already": [event...]}, or
 * {"error"}. Exit 0 when every hook of the plugin is trusted afterwards, 1
 * otherwise (including: the plugin is not installed, or codex is not on PATH).
 */
import { trustCodexHooks } from "./install.mjs";

const args = process.argv.slice(2);
const check = args.includes("--check");
const timeoutIdx = args.indexOf("--timeout");
const parsedTimeout = timeoutIdx >= 0 ? Number(args[timeoutIdx + 1]) : NaN;
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 30000;
const pluginId = args.find((a, i) => !a.startsWith("--") && (timeoutIdx < 0 || i !== timeoutIdx + 1)) ?? "everos@everos2";

const outcome = await trustCodexHooks({ pluginId, check, timeoutMs });
const line = outcome.ok ? { trusted: outcome.trusted, already: outcome.already } : { error: outcome.error };
process.stdout.write(`${JSON.stringify(line)}\n`);
process.exit(outcome.ok ? 0 : 1);
