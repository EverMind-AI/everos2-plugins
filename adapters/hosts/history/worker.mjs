#!/usr/bin/env node
/** Plugin-callable commands and one bounded uploader process per connection. */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { briefs, previewDetails, reviewHistory, reviewPlan, reviewTitles } from "../../../core/history/import/review.mjs";
import { hosts } from "../../../build/plugin-registry.mjs";
import { adapters } from "./transcripts.mjs";
import { cliProjectContext, cliOffer, cliPreview, projectTool } from "../interaction/project-interaction.mjs";
import { nativeChoice } from "../interaction/choice.mjs";
import { legacyPersonal, atomicJson, localTasks, preview, readJson, resume, start, status, taskContext } from "../../../core/history/import/tasks.mjs";
import { importProject } from "../../../core/history/import/project-import.mjs";
import { personalImport } from "../../../core/history/import/personal.mjs";
import { uploadTask } from "../../../core/history/import/deliver.mjs";
import { describeError } from "#everos/memory-client";
import { hosts as historyRoots } from "./catalog.mjs";
import { importMarker } from "#everos/session-store";

const script = fileURLToPath(import.meta.url);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

function acquire(context) {
  fs.mkdirSync(context.dir, { recursive: true, mode: 0o700 });
  const lock = path.join(context.dir, "worker.lock");
  const token = randomUUID();
  try {
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
    fs.closeSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const before = fs.statSync(lock);
    let prior;
    try { prior = readJson(lock); } catch { /* do not reap a newly created empty lock */ }
    if (prior?.pid && alive(prior.pid)) return null;
    if (!prior?.pid && Date.now() - before.mtimeMs < 120000) return null;
    const after = fs.statSync(lock);
    if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) return null;
    fs.unlinkSync(lock);
    return acquire(context);
  }
  return () => {
    try { if (readJson(lock).token === token) fs.unlinkSync(lock); } catch { /* already released */ }
  };
}

export function launch(context,projectImportId) {
  const log = path.join(context.dir, "worker.log");
  fs.mkdirSync(context.dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [script, ...(projectImportId ? ["project-upload","--id",projectImportId] : ["run"]), "--host", context.host], {
      detached: true, stdio: ["ignore", "ignore", fd], env: process.env,
    });
    child.unref();
  } finally { fs.closeSync(fd); }
}

function runnable({task}) {
  return !legacyPersonal(task) && ["queued", "uploading"].includes(task.state);
}

export async function run(context) {
  let release = acquire(context);
  if (!release) return;
  const controller = new AbortController();
  const cap = setTimeout(() => controller.abort(), 6 * 60 * 60 * 1000);
  const stop = () => { controller.abort(); release?.(); process.exit(143); };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  try {
    while (!controller.signal.aborted) {
      const next = localTasks(context).find(runnable);
      if (!next) {
        release(); release = null;
        if (!localTasks(context).some(runnable)) break;
        release = acquire(context);
        if (!release) break;
        continue;
      }
      try { await uploadTask(context, next.file, next.task, controller.signal); }
      catch (error) {
        next.task.state = "interrupted";
        next.task.error = describeError(error).slice(0, 240);
        atomicJson(next.file, next.task);
      }
    }
  } finally {
    clearTimeout(cap); release?.();
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
  }
}

export function createProjectHistory({ host, ask }) {
  return projectTool({ host, ask, submit });
}

// A desktop may revoke the command's execution context as soon as its
// parent exits. Keep the uploader in that command and only run this batch.
async function submit(context, register) {
  if (!hosts[context.host]?.foregroundHistory) {
    const result = await register();
    if (!result.id) return result;
    if (!["queued", "uploading"].includes(result.state)) return result;
    launch(context);
    return { ...result, message: "Report registration now. Upload and extraction run in the background. Do not poll or wait unless explicitly asked to monitor." };
  }
  const release = acquire(context);
  if (!release) throw new Error("An import is already running. Check its progress before trying again.");
  try {
    const result = await register();
    if (!result.id) return result;
    const entry = localTasks(context).find(({ task }) => task.batch_id === result.id);
    if (!entry) throw new Error("No checkpoint for this import on this device.");
    const { file, task } = entry;
    if (["queued", "uploading"].includes(task.state)) {
      try {
        await uploadTask(context, file, task, AbortSignal.timeout(6 * 60 * 60 * 1000));
      } catch (error) {
        task.state = "interrupted";
        task.error = describeError(error).slice(0, 240);
        atomicJson(file, task);
        throw new Error("Upload interrupted. Check status and resume this batch from the initiating desktop.");
      }
    }
    const report = await status(context, result.id);
    if (report.id !== result.id || report.request_id !== task.request_id) {
      throw new Error("Unable to verify this import. Check status from the initiating desktop.");
    }
    return { id: report.id, request_id: report.request_id, state: report.state,
      ...(report.partial_failure === true ? {partial_failure: true} : {}),
      upload: report.upload, extraction: report.extraction };
  } finally {
    release();
  }
}

function commandContext(host, command, id) {
  const context = taskContext(host);
  // Codex sets PLUGIN_DATA for hooks but not for shell commands run by the skill.
  // Only follow a marker for this request in the current Codex installation.
  if (host !== "codex" || !["project-import", "project-upload"].includes(command) ||
      process.env.PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA || importMarker(context.config, host, id))
    return context;
  const dataDir = path.join(historyRoots.codex, "plugins", "data", "everos-everos2");
  return importMarker({ dataDir }, host, id)
    ? taskContext(host, { ...process.env, PLUGIN_DATA: dataDir })
    : context;
}

async function main() {
  const { values, positionals, tokens } = parseArgs({ tokens: true, allowPositionals: true, options: {
    exclude: { type: "string", multiple: true },
    host: { type: "string" }, space: { type: "string" }, source: { type: "string" }, workspace: { type: "string" }, days: { type: "string" }, scope: { type: "string" },
    locations: {type:"string"}, folders: {type:"string",multiple:true}, plan: { type: "string" }, description: { type: "string" }, approved: { type: "boolean" }, project: { type: "string" }, preview: { type: "string" }, numbers: { type: "string" }, choices: { type: "string" }, id: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return { usage: "history.mjs personal-import --host HOST --space ID [--days N] [--workspace PATH] [--exclude PATH ...]; project-import --host HOST --id ID [--workspace PATH|.]; project-context|project-info|preview|agent-preview|start|status|resume|details|briefs|review|review-plan|review-titles --host HOST; preview --workspace PATH --days N (1-7) [--source HOST]; project-context or project-info --project ID [--space ID]; agent-preview (--workspace PATH | --locations 1,2 | --folders PATH [--folders PATH]) --days N (--approved or --project ID --scope SCOPE) [--source HOST]; details --preview ID [--numbers 1,2]; briefs --preview ID [--project ID]; review --choices FILE; review-plan --preview ID --project ID [--description TEXT]; review-titles --preview ID --project ID --plan ID --numbers 1,2 --approved; start --preview ID --choices FILE [--project ID]; status [--id ID]; resume --id ID", runtime: "Node.js 24+ supports all registered history sources (SQLite and Zstandard logs)." };
  if (positionals[0] === "personal-import") {
    const opts = tokens.filter(t => t.kind === "option").map(t => t.name).filter(n => n !== "exclude");
    if (positionals.length !== 1 || opts.some(n => !["host","space","days","workspace"].includes(n)) ||
        new Set(opts).size !== opts.length || !values.space || !values.host ||
        (values.days !== undefined && !/^[1-7]$/.test(values.days))) {
      throw new Error("Choose the connected assistant, Memory Space and 1 to 7 days for personal import.");
    }
    const context = taskContext(values.host);
    return submit(context, () => personalImport(context, {
      space: values.space, days: Number(values.days ?? 7), workspace: values.workspace,
      exclude: values.exclude, ask: nativeChoice,
    }));
  }
  if (values.exclude) throw new Error("Use --exclude only with personal-import.");
  if ((values.locations!==undefined || values.folders!==undefined) && (positionals[0]!=="agent-preview" || !values.project)) {
    throw new Error("Use locations only with an approved project review.");
  }
  if (values.space !== undefined && !["project-context", "project-info"].includes(positionals[0])) {
    throw new Error("Pass --space only with project-context or project-info.");
  }
  if (values.scope !== undefined && positionals[0] !== "agent-preview") {
    throw new Error("Use scope only with agent-preview.");
  }
  if (values.project !== undefined && !["agent-preview", "project-context", "project-info", "start", "briefs", "review-plan", "review-titles"].includes(positionals[0])) {
    throw new Error("This command cannot override the project.");
  }
  if (values.source !== undefined && (!["preview", "agent-preview"].includes(positionals[0]) ||
      !Object.hasOwn(adapters, values.source))) throw new Error("Choose a supported --source for preview or agent-preview.");
  if (["project-import", "project-upload"].includes(positionals[0])) {
    const allowed = positionals[0] === "project-import" ? ["host","id","workspace"] : ["host","id"];
    const options = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (positionals.length !== 1 || options.some(name => !allowed.includes(name)) || new Set(options).size !== options.length)
      throw new Error("Use a single workspace only on project-import. The upload uses the confirmed scope.");
  }
  const context = commandContext(values.host, positionals[0], values.id);
  switch (positionals[0]) {
    case "project-import": return importProject(context,values.id,{ask:nativeChoice,launch,workspace:values.workspace});
    case "project-upload": return importProject(context,values.id,{background:true});
    case "project-context": return cliProjectContext(context, values.project, values.space);
    case "project-info": return cliOffer(context, values.project, Number(values.days ?? 5), values.space);
    case "agent-preview":
      if (values.project !== undefined || values.scope !== undefined) {
        if (values.approved) throw new Error("An invitation requires the person's private review choice.");
        return cliPreview(context, { project: values.project, scope: values.scope,
          source: values.source, workspace: values.workspace, days: Number(values.days),
          locations:values.locations?.split(",").map(Number),workspaces:values.folders,description:values.description });
      }
      return preview(context, values.workspace ?? process.cwd(), Number(values.days), { agentReview: true, approved: values.approved, source: values.source });
    case "preview": return preview(context, values.workspace ?? process.cwd(), Number(values.days), { source: values.source });
    case "details": return previewDetails(context, values.preview, values.numbers);
    case "briefs": return briefs(context, values.preview, values.project);
    case "review": return reviewHistory(context, values.choices);
    case "review-plan": return reviewPlan(context, values);
    case "review-titles": return reviewTitles(context, values);
    case "start": return submit(context, () =>
      start(context, values.preview, readJson(values.choices), { project: values.project, ask: nativeChoice }));
    case "status": return status(context, values.id);
    case "resume": return submit(context, () => resume(context, values.id));
    case "run": return run(context);
    default: throw new Error("Choose preview, agent-preview, details, briefs, review, review-plan, review-titles, start, status or resume.");
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  main().then(result => { if (result !== undefined) console.log(JSON.stringify(result)); })
    .catch(error => { console.error(JSON.stringify({ error: describeError(error) })); process.exitCode = 1; });
}
