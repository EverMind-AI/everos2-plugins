/** Project history is a one-time grant over messages, independent of live routing. */
import { serviceFailure, writeRejected } from "#everos/errors";
import { randomUUID } from "node:crypto";
import { readControl } from "#everos/history-fields";
import { askPerson } from "#everos/history-choice";
import { adapters } from "#everos/history-inputs";
import { activityMtime, discover } from "#everos/history-catalog";
import { atomicJson, readJson, manifestPath, hasCheckpoint, importDeviceId } from "#everos/history-store";
import { createClient, deadline } from "#everos/memory-client";
import {
  sessionIdFor,
  importMarker,
  pendingProjectImports,
  readStateDetail,
  withImportMarker,
} from "#everos/session-store";
import { includesCredential, isSetupMessage } from "#everos/credentials";
import { classify, linkSnapshot, permittedLocation, projectLocations } from "../../project/local-links.js";
import { writable } from "../../connection/connection-policy.js";
import { useChinese } from "../../connection/connection-summary.js";
import { wantedWriteMode } from "../../memory/session.js";
import { hash, snapshotMessages } from "./tasks.mjs";
import { assertCurrent, importDirectory, importChild, projectLabel } from "./project-scope.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";

function tuple(r) {
  return [
    r.session_id,
    r.host,
    r.mode,
    r.position,
    r.message_id,
    r.mtime,
    r.timestamp,
    r.digest,
    r.repository,
    r.local,
  ];
}
function digest(records) {
  return hash(records.map(({ ref }) => tuple(ref)));
}

function inWindow(window, mtime) {
  return Number.isSafeInteger(mtime) && mtime >= window.start && mtime < window.end;
}

export function projectRows(window, item, state, messages, repository) {
  const mtime = Math.trunc(item.mtime);
  if (
    !inWindow(window, mtime) ||
    state.upload === false ||
    state.writeMode === "chat" ||
    state.project?.id ||
    state.initialProject ||
    state.boundProject?.id ||
    state.destination === "project"
  )
    return [];
  const session_id = state.engineSessionId ?? sessionIdFor(item.id);
  const result = [];
  for (const [position, m] of messages.entries()) {
    const { message_id, timestamp, role, tool_calls, tool_call_id } = m;
    if (
      !Number.isSafeInteger(timestamp) ||
      !message_id ||
      !["user", "assistant", "tool"].includes(role) ||
      m.attachments?.length ||
      includesCredential(m) ||
      isSetupMessage(m) ||
      /EverOS-Project-Import:/.test(m.content ?? "")
    )
      continue;
    const content = m.content ?? "";
    const calls = (tool_calls ?? []).map((c) => [c.id, c.function.name, c.function.arguments]);
    const ref = {
      session_id,
      host: item.host,
      mode: state.writeMode === "work" ? "work" : "auto",
      position,
      mtime,
      message_id,
      timestamp,
      digest: hash([role, content, calls, tool_call_id ?? null]),
      repository,
      local: !(state.wrote || state.hasEngineTurns || state.syncIntent),
    };
    result.push({
      ref,
      message: {
        message_id,
        timestamp,
        role,
        content,
        tool_calls: tool_calls ?? [],
        tool_call_id: tool_call_id ?? null,
      },
    });
  }
  // A filtered call or result must never leave an orphan tool message.
  const calls = new Map();
  const completedCalls = new Set();
  for (const { message } of result) {
    for (const call of message.tool_calls) calls.set(call.id, message);
    if (message.role === "tool" && calls.has(message.tool_call_id)) completedCalls.add(message.tool_call_id);
  }
  const complete = (m) => m.tool_calls.every((c) => completedCalls.has(c.id));
  return result.filter(({ message: m }) =>
    m.role === "tool"
      ? completedCalls.has(m.tool_call_id) && complete(calls.get(m.tool_call_id))
      : complete(m),
  );
}

async function projectSource(context, window, client, directory) {
  assertCurrent(context);
  const me = await verifyDestination(context.config, { anchors: true });
  if (!writable(me.projects.find((p) => p.id === window.project_id)))
    throw new Error("No project write access.");
  const projects = await projectLocations(client, me.projects, deadline(10000));
  const target = projects.find((p) => p.id === window.project_id);
  const { rows } = linkSnapshot(client, me);
  const selection =
    directory === undefined ? null : await importDirectory(directory, client, projects, rows, target);
  return { target, projects, rows, selection };
}

export async function collectProject(context, window, client, snapshot, source) {
  const { target, projects, rows, selection } = source ?? (await projectSource(context, window, client));
  const hosts = Object.keys(adapters);
  const opts = { sourceRoots: context.sourceRoots, recent: true };
  const { locations } = await discover([], hosts, { ...opts, locationsSince: window.start });
  const roots = new Map();
  for (const { directory } of locations) {
    const child = selection && importChild(selection, directory);
    if (selection && !child) continue;
    const match = classify(directory, projects, rows, target);
    if (selection) {
      if (
        ["unknown", "conflict"].includes(match.status) ||
        (match.git ? match.root : null) !== selection.checkout
      )
        continue;
    } else if (!["linked", "local_link"].includes(match.status) || match.project?.id !== target.id) {
      continue;
    }
    if (!(await permittedLocation(client, match, deadline(10000)))) continue;
    const evidence = selection
      ? [selection.folder, child, match.hashes]
      : [match.hashes, match.local?.identity ?? null];
    roots.set(directory, hash(evidence));
  }
  if (!roots.size) return [];
  // Each allowed cwd was checked separately. Treating these as recursive
  // roots would decode unrelated transcripts inside excluded checkouts.
  const workspace = new Set(roots.keys());
  const { items } = await discover(workspace, hosts, opts);
  const records = [];
  const seen = new Set();
  for (const item of items.sort((a, b) => a.key.localeCompare(b.key))) {
    if (!roots.has(item.cwd) || includesCredential([item.title, item.snippet])) continue;
    if (!/\.jsonl(?:\.zst)?$/i.test(item.file)) continue;
    const selected = snapshot?.[hash(item.key)];
    if (snapshot && !selected) continue;
    const mtime = selected?.mtime ?? Math.trunc(activityMtime(item));
    if (!inWindow(window, mtime)) continue;
    const local = localState(item, context.config, { allowProject: false, sourceRoots: context.sourceRoots });
    if (local.blocked) continue;
    const scan = await readSnapshot(item, workspace, adapters[item.host].transcript, (cwd) => roots.has(cwd));
    if (!scan) continue;
    const state = {
      ...local.state,
      writeMode: local.state.writeMode ?? wantedWriteMode(context.config.memory),
    };
    const messages = snapshotMessages(
      item,
      scan,
      state,
      context.config,
      state.engineLastSeq ?? 0,
      state.engineSessionId ?? sessionIdFor(item.id),
      readControl(local).aliases,
    );
    // Re-read the authorized prefix only. The complete digest below catches
    // edits, reordering, changed destinations, identity and privacy changes.
    const accepted = projectRows(
      window,
      { ...item, mtime },
      state,
      selected ? messages.slice(0, selected.through) : messages,
      roots.get(item.cwd),
    );
    for (const row of accepted) row.fileKey = hash(item.key);
    if (!accepted.length) continue;
    const sid = accepted[0].ref.session_id;
    if (seen.has(sid)) throw new Error("Ambiguous project session identity.");
    seen.add(sid);
    records.push(...accepted);
  }
  assertCurrent(context);
  if (records.length > 20000) throw new Error("Choose a shorter time range.");
  return records;
}

export async function chooseProject(config, window, records, ask, source) {
  if (!records.length) return null;
  const sessions = new Set(records.map((r) => r.ref.session_id)).size;
  const zh = useChinese(config);
  const name = source ? projectLabel(source.target) : window.project_id;
  const folder = source?.selection?.folder.path;
  const scope = folder
    ? zh
      ? `仅限 ${folder} 及其普通子目录，不含嵌套仓库。\n`
      : `Only ${folder} and ordinary subfolders, excluding nested repositories.\n`
    : "";
  const ok = await askPerson(ask, {
    question: zh
      ? `${scope}找到最近 ${window.days} 天更新过的 ${sessions} 段对话，共 ${records.length} 条消息。确认整段导入到「${name}」吗？`
      : `${scope}Found ${sessions} chats updated in the last ${window.days} days, with ${records.length} messages. Import the entire chats into “${name}”?`,
    label: zh ? "导入项目对话" : "Import project chats",
    choices: zh ? ["确认导入", "取消"] : ["Import", "Cancel"],
  });
  return ok
    ? { confirmation_id: randomUUID(), count: records.length, manifest_digest: digest(records) }
    : null;
}

export async function sendProject(send, receipt, records) {
  if (!receipt || receipt.manifest_digest !== digest(records))
    throw new Error("Project history changed. Start again.");
  const { confirmation_id, count, manifest_digest, replaces } = receipt;
  const confirmed = await send("confirm", { confirmation_id, count, manifest_digest, replaces });
  if (confirmed.state !== "uploading") return confirmed;
  let missing;
  for (let offset = 0; offset < records.length; offset += 200) {
    const page = await send("sources", {
      offset,
      sources: records.slice(offset, offset + 200).map((r) => r.ref),
    });
    missing = page.missing;
  }
  if (!Array.isArray(missing)) throw new Error("Incomplete project import response.");
  for (let i = 0; i < missing.length; i += 20) {
    const messages = missing.slice(i, i + 20).map((index) => {
      if (!Number.isInteger(index) || !records[index]?.ref.local)
        throw new Error("Unexpected request for a private message.");
      return { index, message: records[index].message };
    });
    await send("messages", { messages });
  }
  return send("seal", {});
}

export async function importProject(context, id, { ask, launch, workspace, background = false } = {}) {
  const { config, host } = context;
  const origin = importMarker(config, host, id);
  if (
    !origin ||
    origin.expires < Date.now() ||
    (context.currentSession && origin.session !== context.currentSession)
  )
    throw new Error("Send the project import prompt in the original connected assistant.");
  if (
    !background &&
    ((origin.needsWorkspace && workspace === undefined) || (workspace === "." && !origin.cwd))
  )
    throw new Error(
      "Specify the requested workspace folder before importing. Do not search other locations.",
    );
  const directory = workspace === "." ? origin.cwd : workspace;
  const active = readStateDetail(config.dataDir, origin.session);
  if (!active.ok || !active.state.upload || active.state.targetPaused || active.state.autoPaused)
    throw new Error("Recording is unavailable for this session.");
  const binding = hash([importDeviceId(context), host, origin.session, context.fingerprint, id]);
  const file = manifestPath(context, "project", id);
  const client = createClient(config);
  let sealing = false;
  const send = async (op, details = {}) => {
    if (op === "seal") sealing = true;
    for (let attempt = 0; ; attempt++) {
      assertCurrent(context);
      try {
        return await client.projectImport(op, id, { binding, ...details }, deadline(30000));
      } catch (error) {
        if (attempt >= 2 || (serviceFailure(error) !== "limited" && writeRejected(error))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  };
  const run = async () => {
    const window = await send("open");
    if (
      window.id !== id ||
      !window.project_id ||
      !(window.days >= 1 && window.days <= 7) ||
      window.end - window.start !== window.days * 86400000
    )
      throw new Error("Invalid project import window.");
    if (background) {
      if (window.project_id !== origin.project) throw new Error("Project changed.");
      if (["processing", "ready", "partial", "failed"].includes(window.state)) return window;
      if (window.state !== "scanning") throw new Error("Please start a new import.");
      const receipt = readJson(file);
      if (!receipt.snapshot) throw new Error("Missing project snapshot.");
      if (origin.scoped && !receipt.directory) throw new Error("Missing confirmed workspace folder.");
      const source = await projectSource(context, window, client, receipt.directory);
      const records = await collectProject(context, window, client, receipt.snapshot, source);
      return sendProject(send, receipt, records);
    }
    if (origin.phase || hasCheckpoint(file) || window.state !== "scanning")
      return { state: origin.phase ?? window.state };
    const source = await projectSource(context, window, client, directory);
    const records = await collectProject(context, window, client, undefined, source);
    if (!records.length) return { state: "empty" };
    const receipt = await chooseProject(config, window, records, ask, source);
    if (!receipt) return { state: "cancelled" };
    assertCurrent(context);
    const snapshot = {};
    for (const { ref, fileKey } of records)
      snapshot[fileKey] = { mtime: ref.mtime, through: ref.position + 1 };
    const replaces = pendingProjectImports(config, host, null, window.project_id)
      .slice(-32)
      .map(({ id, binding }) => ({ id, binding }));
    const selected = source.selection?.folder.path;
    atomicJson(file, { ...receipt, snapshot, replaces, directory: selected });
    const queued = {
      session: origin.session,
      expires: origin.expires,
      scoped: Boolean(selected),
      project: window.project_id,
      binding,
      fingerprint: context.fingerprint,
      phase: "queued",
      ready: false,
    };
    importMarker(config, host, id, queued);
    try {
      await launch(context, id);
    } catch {
      importMarker(config, host, id, { ...queued, phase: "failed", uploadFailed: true, ready: true });
      return { state: "failed" };
    }
    // Only an offer. The normal workspace tool still owns preview, private
    // confirmation, and the write. Nothing on the upload path invokes it.
    const offer = source.selection?.canLink && {
      action: "link_local",
      project_id: window.project_id,
      cwd: selected,
    };
    return { state: "queued", ...(offer && { link_offer: offer }) };
  };
  if (!background) return run();
  const uploaded = await withImportMarker(config, host, id, async (marker) => {
    if (marker.phase !== "queued" || marker.binding !== binding || marker.fingerprint !== context.fingerprint)
      return { state: marker.phase ?? "inactive" };
    const save = (change) => importMarker(config, host, id, { ...marker, ...change });
    save({ phase: "uploading" });
    try {
      const result = await run();
      if (!["processing", "ready", "partial", "failed"].includes(result.state))
        throw new Error("Project import was not submitted.");
      save({ ready: true, phase: "submitted" });
      return { state: result.state };
    } catch {
      // Never re-upload on the next user turn. If only the seal response
      // was lost, check server state before returning any failure notice.
      save({
        ready: true,
        phase: sealing ? "checking" : "failed",
        uploadFailed: !sealing,
        verifySeal: sealing,
      });
      return { state: sealing ? "checking" : "failed" };
    }
  });
  return uploaded ?? { state: "busy" };
}
