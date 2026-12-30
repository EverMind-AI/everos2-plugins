import { createHash, randomUUID } from "node:crypto";
import { createClient, deadline } from "#everos/memory-client";
import {
  importMarker,
  pendingProjectImports,
  readStateDetail,
  withImportMarker,
} from "#everos/session-store";
import { useChinese } from "../connection/connection-summary.js";

export function rememberImport(config, host, event) {
  if (typeof event.prompt !== "string") return false;
  const parts = event.prompt.trim().split(/^EverOS-Project-Import: /m);
  if (parts.length !== 2) return false;
  const id = parts[1].match(/^([a-zA-Z0-9_-]{1,64})(?=\s|$)/)?.[1];
  if (
    !id ||
    !/github\.com\/EverMind-AI\/everos2-plugins\/blob\/main\/CONNECT\.md/.test(parts[0]) ||
    !parts[0].includes("import-history") ||
    !event.primary ||
    !event.id ||
    ["unknown", "default"].includes(event.id)
  )
    return false;
  const prior = importMarker(config, host, id);
  if (!prior || (prior.session === event.id && !prior.phase && prior.expires > Date.now())) {
    // Preserve the initiating workspace, never the appended text. A scope
    // instruction after the marker must not become a project-wide scan.
    importMarker(config, host, id, {
      session: event.id,
      expires: prior?.expires ?? Date.now() + 86400000,
      cwd: event.cwd,
      needsWorkspace: Boolean(parts[1].slice(id.length).trim()),
    });
  }
  return true;
}

// Only fixed facts cross into the additional model context. In particular,
// the displayed knowledge may contain arbitrary text supplied by a member.
const facts = {
  processing: "Still processing as of this turn.",
  added: "Completed with new project knowledge.",
  empty: "Completed with no new project knowledge.",
  partial: "Partially completed. The user can import again.",
  failed: "Processing failed. The user can import again.",
  uploadFailed: "Upload failed. The user can import again.",
};

function modelContext(replies, multiple) {
  return [
    "EverOS project history import (EverOS-Project-Import), verified this turn:",
    ...replies.map(({ outcome }) => facts[outcome]),
    multiple && "Separate imports are pending or reported. Do not combine outcomes or guess which one the user means.",
    "Only if asked about this import, answer directly. Do not run status, resume, poll, or query /imports.",
    "The plugin handles notices. Do not repeat them or assume they were read. Folder linking is independent.",
  ].filter(Boolean).join("\n");
}

function renderResult(result, zh) {
  if (!["ready", "partial", "failed"].includes(result.state) || !Array.isArray(result.knowledge)) return;
  let outcome;
  const contents = [...new Set(result.knowledge.map((item) => item.content).filter(Boolean))];
  const lines = [];
  if (contents.length) {
    outcome = "added";
    lines.push(zh ? "已为项目补充以下知识" : "Added to project knowledge");
    for (const text of contents) lines.push("• " + text);
  }
  if (result.state === "partial" || result.state === "failed" || result.failed) {
    outcome = result.state === "partial" || contents.length ? "partial" : "failed";
    lines.push(
      zh ? "项目历史导入未完成，请重新导入" : "The project import didn’t finish. Please import again.",
    );
  } else if (!contents.length && result.published === 0) {
    outcome = "empty";
    lines.push(zh ? "本次未发现新的项目知识" : "No new project knowledge found.");
  }
  if (outcome) return { outcome, text: lines.join("\n") };
}

async function receive(config, host, event, client, signal, { id, fingerprint }) {
  return withImportMarker(config, host, id, async (marker) => {
    if (
      !marker.ready ||
      marker.session !== event.id ||
      marker.fingerprint !== fingerprint ||
      config.isCurrent?.() === false
    )
      return;
    const save = (change) => importMarker(config, host, id, { ...marker, ...change });
    const zh = useChinese(config);
    const { binding } = marker;
    let failed = marker.uploadFailed;
    if (marker.verifySeal) {
      // A status check only. Never resume the upload on a normal user turn.
      const status = await client.projectImport("open", id, { binding }, signal);
      if (status.id !== id || status.project_id !== marker.project) return;
      failed = ["scanning", "uploading", "expired"].includes(status.state);
      if (config.isCurrent?.() === false) return;
      marker = save({ verifySeal: false, uploadFailed: failed });
    }
    if (failed) {
      save({ ready: false });
      return {
        outcome: "uploadFailed",
        text: zh ? "项目历史导入失败，请重新导入" : "Project history import failed. Please import again.",
      };
    }
    const event_id = marker.event_id ?? createHash("sha256").update(randomUUID()).digest("hex");
    // The server may have committed the claim even if the response is lost.
    if (!marker.event_id) marker = save({ event_id });
    const send = (op, delivery_id) =>
      client.projectImport(op, id, { binding, event_id, delivery_id }, signal);
    const claim = await send("claim");
    if (claim.state === "claimed" || claim.state === "expired") {
      save({ ready: false });
      return;
    }
    if (!claim.delivery_id) return claim.state === "processing" ? { outcome: "processing" } : undefined;
    const result = await send("read", claim.delivery_id);
    if (result.delivery_id !== claim.delivery_id || config.isCurrent?.() === false) return;
    const notice = renderResult(result, zh);
    if (!notice) return;
    // Close before handing the result over. The host has no display receipt.
    save({ ready: false });
    return notice;
  });
}

export async function projectSummary(config, host, event, separateContext = false) {
  if (
    !config?.dataDir ||
    !config.key ||
    !config.url ||
    !event.primary ||
    !event.id ||
    !event.prompt?.trim() ||
    /^\s*[/$]/.test(event.prompt)
  )
    return;
  const pending = pendingProjectImports(config, host, event.id);
  if (!pending.length) return;
  const local = readStateDetail(config.dataDir, event.id);
  if (!local.ok || !local.state.upload || local.state.autoPaused || local.state.targetPaused) return;
  const client = createClient(config);
  const signal = deadline(2400);
  const results = await Promise.allSettled(
    pending.map((marker) => receive(config, host, event, client, signal, marker)),
  );
  const replies = results.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
  if (!replies.length || config.isCurrent?.() === false) return;
  const systemMessage = replies.map((reply) => reply.text).filter(Boolean).join("\n");
  // Some hosts feed both channels to the model as one block.
  if (!separateContext) return systemMessage ? { systemMessage } : undefined;
  return {
    systemMessage: systemMessage || undefined,
    additionalContext: modelContext(replies, pending.length > 1),
  };
}
