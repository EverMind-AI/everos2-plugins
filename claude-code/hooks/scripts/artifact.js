#!/usr/bin/env node
/**
 * PostToolUse on the Artifact tool: a page Claude published as a claude.ai
 * artifact is kept as a document of the session's project, so the team's
 * memory reads it like any other document and cites it by its link.
 *
 * The artifact's link is its external id: publishing it again replaces the
 * same document (the engine finds it by link, type and project) instead of
 * adding another, so nothing is remembered here between runs. Only the page
 * itself is read, never the other files of a multi-file artifact; an asset
 * upload, a read, a listing or a delete is not a publish and is passed over.
 * Fail-open like every hook: a page that cannot be kept is said in the debug
 * log, never as an error of the host.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { createClient, deadline } from "./lib/everos.js";
import { sessionProject } from "./lib/session.js";
import { connectionKey, ensureConnectionScope, readStateDetail } from "./lib/state.js";
import {
  ARTIFACT_DEADLINE_MS,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_RETRY_DELAY_MS,
  ARTIFACT_SOURCE_TYPE,
} from "./lib/constants.js";

const LINK = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+/;
const PAGES = { ".html": "text/html", ".htm": "text/html", ".md": "text/markdown" };

/** The artifact's link: the one the publish answered with, else the one it updated. */
function artifactLink(toolInput, toolResponse) {
  const said = typeof toolResponse === "string" ? toolResponse : JSON.stringify(toolResponse ?? "");
  return LINK.exec(said)?.[0] ?? LINK.exec(String(toolInput?.url ?? ""))?.[0] ?? null;
}

/** What a reader calls the page: its <title>, else its first heading, else its file name. */
function pageTitle(text, file) {
  const fromTag = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1];
  const fromHeading = /^#\s+(.+)$/m.exec(text)?.[1] ?? /<h1[^>]*>([^<]*)<\/h1>/i.exec(text)?.[1];
  const title = (fromTag ?? fromHeading ?? path.basename(file, path.extname(file)))
    .replace(/\s+/g, " ")
    .trim();
  return (title || path.basename(file)).slice(0, 256);
}

/** Whether this call published a page (and which), or null. */
function publishedPage(input) {
  if (input.tool_name !== "Artifact") return null;
  const args = input.tool_input ?? {};
  if ((args.action ?? "publish") !== "publish" || args.asset || !args.file_path) return null;
  const type = PAGES[path.extname(args.file_path).toLowerCase()];
  return type ? { file: path.resolve(input.cwd ?? process.cwd(), args.file_path), type } : null;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

runHook("PostToolUse", async (input, ctx) => {
  const { config, debug } = ctx;
  if (!isConnected(config)) return undefined;
  const page = publishedPage(input);
  if (!page) return undefined;
  const sessionId = input.session_id ?? "unknown";
  const detail = readStateDetail(config.dataDir, sessionId);
  if (detail.state.destination === "personal") return undefined;
  if (!detail.ok || !detail.state.upload) {
    debug(`published ${page.file}; upload is off or state unreadable, not kept`);
    return undefined;
  }
  const privacyGen = detail.state.privacyGen ?? 0;
  ensureConnectionScope(config.dataDir, sessionId, config);
  const connKey = connectionKey(config);
  const authStillValid = () => {
    const cur = readStateDetail(config.dataDir, sessionId);
    return (
      cur.ok
      && cur.state.destination !== "personal"
      && cur.state.upload
      && (cur.state.privacyGen ?? 0) === privacyGen
      && (!connKey || !cur.state.connKey || cur.state.connKey === connKey)
    );
  };
  const link = artifactLink(input.tool_input, input.tool_response);
  if (!link) {
    debug(`published ${page.file} but no artifact link in the answer; not kept`);
    return undefined;
  }
  const data = await fs.readFile(page.file);
  if (data.length > ARTIFACT_MAX_BYTES) {
    debug(`${page.file} is ${data.length} bytes, over ${ARTIFACT_MAX_BYTES}; not kept`);
    return undefined;
  }

  const client = createClient(config);
  const signal = deadline(ARTIFACT_DEADLINE_MS);
  if (!authStillValid()) {
    debug(`published ${page.file}; upload/privacy/connection changed before sessionProject, not kept`);
    return undefined;
  }
  const project = await sessionProject(client, {
    hostSessionId: input.session_id,
    dataDir: config.dataDir,
    cwd: input.cwd ?? process.cwd(),
    memory: config.memory,
    signal,
    debug,
  });
  if (project === undefined) return undefined;
  const upload = {
    fields: {
      title: pageTitle(data.toString("utf8"), page.file),
      source_type: ARTIFACT_SOURCE_TYPE,
      external_id: link,
      source_url: link,
      project_id: project ?? undefined,
    },
    name: path.basename(page.file),
    contentType: page.type,
    data,
  };
  let doc;
  for (;;) {
    if (!authStillValid()) {
      debug(`published ${page.file}; upload/privacy/connection changed before putDocument, aborting`);
      return undefined;
    }
    try {
      doc = await client.putDocument(upload, signal);
      break;
    } catch (error) {
      // the previous version is still being read; the deadline ends the wait
      if (error.status !== 409) throw error;
      debug(`${link}: the previous version is being read; trying again`);
      await pause(ARTIFACT_RETRY_DELAY_MS);
    }
  }
  const where = project ? `project ${project}` : "your own documents";
  debug(`${link} kept as ${doc.doc_id} in ${where} (${doc.replacing ? "new version" : "new"})`);
  return config.verbose ? { systemMessage: `EverOS: artifact kept in ${where}` } : undefined;
});
