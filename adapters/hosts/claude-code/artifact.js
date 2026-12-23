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
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../hooks/hook-io.js";
import * as transcript from "../../../ports/transcript.js";
import { savePublishedDocument } from "../../../core/memory/published-document.js";
import { ARTIFACT_MAX_BYTES, ARTIFACT_SOURCE_TYPE } from "../../../ports/constants.js";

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

runHook("PostToolUse", async (input, { debug }) => {
  if (!sessionEvent(input).primary || await transcript.isSubagentTranscript?.(input.transcript_path, input)) return;
  const page = publishedPage(input);
  if (!page) return;
  const link = artifactLink(input.tool_input, input.tool_response);
  if (!link) return;
  if (!input.session_id || input.session_id === "unknown") return;
  const config = loadConfig();
  const saved = await savePublishedDocument({
    config, debug, sessionId: input.session_id, cwd: input.cwd ?? process.cwd(),
    async readPage() {
      const data = await fs.readFile(page.file);
      if (data.length > ARTIFACT_MAX_BYTES) return;
      return {
        fields: {
          title: pageTitle(data.toString("utf8"), page.file),
          source_type: ARTIFACT_SOURCE_TYPE,
          external_id: link,
          source_url: link,
        },
        name: path.basename(page.file), contentType: page.type, data,
      };
    },
  });
  if (!saved) return;
  const where = saved.project ? "project " + saved.project : "your own documents";
  debug("Published page kept in " + where);
  return config.verbose ? { systemMessage: "EverOS: artifact kept in " + where } : undefined;
});
