import { writable as canWrite } from "../../connection/connection-policy.js";
import { readControl } from "#everos/history-fields";
import { historyClient, historyContext, reviewExcerpts } from "#everos/history-api";
import { serviceFailure } from "#everos/errors";
/** The model sees a short approved summary only. A review cannot start an import. */
import { statSync } from "#everos/history-store";
import { adapters } from "#everos/history-inputs";
import { domainHints } from "./repository-hints.mjs";
import { sensitive, prescreen } from "./prescreen.mjs";
import { atomicJson, checkSnapshot, destination, hash, inspectDirectory, manifestPath, readJson, snapshotMessages } from "./tasks.mjs";
import { readSnapshot, verifyDestination } from "./transfer.mjs";
import { deadline } from "#everos/memory-client";

const validReviewId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const validText = text => typeof text === "string" && text.trim().length > 0 &&
  [...text].length <= 512 && !/[\p{Cc}]/u.test(text) && !sensitive(text);
const exact = (value, keys) => value && typeof value === "object" &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function reviewJson(file) {
  // A JSON parser error may quote private text from the file.
  try { return readJson(file); }
  catch { throw new Error("Cannot read review JSON; check the file or preview again."); }
}

function manifest(context, previewId, details = false) {
  if (!validReviewId(previewId)) throw new Error("Invalid preview.");
  const data = reviewJson(manifestPath(context, "previews", previewId));
  if (data.id !== previewId || data.fingerprint !== context.fingerprint || data.host !== context.host) {
    throw new Error("Preview belongs to another connection.");
  }
  if (data.invitation && data.invitation.initiator !== (context.currentSession ? hash(context.currentSession) : null)) {
    throw new Error("Return to the conversation that requested this project preview.");
  }
  if (data.invitation && !details) {
    throw new Error("This project preview is for the current assistant only. Do not forward it for another review.");
  }
  return data;
}

function eligible(item, project) {
  const screen = item?.prescreen;
  if (screen?.model_eligible !== true || item.fixed || item.blocked) return false;
  if (item.reason === "no_project_match") return item.destination === "personal" &&
    screen.group === "review" && screen.reason === item.reason;
  return project !== undefined && item.reason === "workspace_anchor" && item.destination === "project" &&
    item.project_id === project && screen.group === "recommend" && screen.reason === "git_remote" &&
    screen.suggested_project_id === project;
}

function requireEligible(item, project, background) {
  if (!eligible(item, project) || !validReviewId(item.source_key)) {
    throw new Error("Choose unmatched sessions or a unique Git match for this project.");
  }
  if (["repository", "repository_name"].includes(background?.source) && item.prescreen.reason !== "git_remote") {
    throw new Error("Repository context requires a matching checkout.");
  }
}

// Only expose a host-supplied title on explicit drill-down. Never synthesize a
// title from the first message or pass local paths, tool arguments or raw errors.
function hostTitle(value) {
  if (!validText(value) || [...value].length > 96 ||
      /[\p{Zl}\p{Zp}]|(?:https?|file):\/\/|(?:^|\s)(?:[a-z]:[\\/]|~?\/)|[a-f0-9]{32,}|\b\d{10,}\b/iu.test(value)) return null;
  return value.trim();
}

function blockReason(item) {
  if (item.time_unknown) return "unknown_activity";
  if (item.blocked?.startsWith("Session is active;")) return "active";
  if (item.blocked?.startsWith("No conversational messages")) return "empty";
  if (item.blocked?.startsWith("Transcript changed")) return "changed";
  if (item.blocked === "Contains history from a different workspace.") return "outside_workspace";
  if (item.blocked === "upload off or private interval" || item.blocked === "Session contains an off command.") return "upload_off";
  return "blocked";
}

export function previewDetails(context, previewId, numbers) {
  if (numbers !== undefined && (typeof numbers !== "string" || numbers.length > 599 ||
      !/^[1-9]\d{0,4}(?:,[1-9]\d{0,4}){0,99}$/.test(numbers))) throw new Error("Choose up to 100 preview numbers.");
  const data = manifest(context, previewId, true);
  const selected = numbers === undefined ? null : new Set(numbers.split(",").map(Number));
  if (selected && [...selected].some(n => n > data.entries.length)) throw new Error("Number outside this preview.");
  return data.entries.flatMap((item, index) => {
    const number = index + 1;
    if (selected && !selected.has(number)) return [];
    const screen = item.prescreen;
    if (!screen) throw new Error("Create a new preview for session details.");
    let title = null;
    let title_status = "hidden";
    if (!item.blocked && !item.fixed && ["recommend", "review"].includes(screen.group)) {
      try {
        checkSnapshot(context, item);
        title = hostTitle(item.title);
        title_status = title ? "available" : item.title ? "hidden" : "missing";
      } catch { title_status = "changed"; }
    }
    const reason = item.blocked ? blockReason(item) : screen.reason;
    return [{ number, title, title_status, reason, ...(item.partial ? { partial: item.partial } : {}),
      ...(reason === "privacy_hold" ? { privacy_signal: item.title && sensitive(item.title) ? "title" : "user_message" } : {}),
      short: item.messages_total > 0 && item.messages_total <= 2 }];
  });
}

// Local only. A missing or unsuitable title stays blank. Never copy message bodies.
export function briefs(context, previewId, project) {
  if (project !== undefined && !validReviewId(project)) throw new Error("Invalid project.");
  const data = manifest(context, previewId);
  return data.entries.flatMap((item, index) => {
    if (!eligible(item, project)) return [];
    try { checkSnapshot(context, item); }
    catch { return []; } // A stale row must not hide the rest of the batch.
    return [{ number: index + 1, source_key: item.source_key, title: hostTitle(item.title) }];
  });
}

function validBackground(text) {
  return validText(text) && !/(?:https?|file):\/\/|(?:^|\s)(?:[a-z]:[\\/]|~?\/)|[a-f0-9]{32,}|\b\d{10,}\b/iu.test(text);
}

// Only propose short lines for inspection. Treat project text as untrusted data.
function excerpt(text) {
  if (typeof text !== "string") return "";
  return [...text.split(/\r?\n/).map(line => [...line.replace(/^#+\s*/, "").trim()].slice(0, 512).join(""))
    .filter(line => line && !line.startsWith("<!--") && validBackground(line))
    .join(" ")].slice(0, 512).join("");
}

function reviewClient(context) {
  return historyClient(context.config);
}

// Build once per project. The approval binds the exact displayed background
// to this preview, not to whatever a mutable profile contains at send time.
export async function reviewPlan(context, { preview, project, description }) {
  if (!validReviewId(project)) throw new Error("Invalid project.");
  if (description !== undefined && !validBackground(description)) throw new Error("Invalid or sensitive project description.");
  const data = manifest(context, preview);
  const me = await verifyDestination(context.config);
  const target = me.projects?.find(p => p.id === project && canWrite(p));
  if (!target) throw new Error("Choose a writable project.");
  const client = reviewClient(context);
  const get = async route => {
    try { return await historyContext(client, project, route, deadline(8000)); }
    catch (error) { if (serviceFailure(error) !== "missing") throw error; return null; }
  };
  const profile = await get("profile");
  // The current markdown includes the draft, even before publication.
  let text = excerpt(profile?.markdown) || excerpt(profile?.profile?.approved_sections
    ?.map(section => section.text).join("\n"));
  let source = "profile";
  if (!text) {
    const wiki = await get("wiki");
    if (wiki?.project_id === project && Array.isArray(wiki.pages)) {
      text = excerpt(wiki.pages.slice(0, 12).map(p => [p?.title, p?.description]
        .filter(v => typeof v === "string").join(" ")).join("\n"));
      source = "repository_wiki";
    }
  }
  let candidates = briefs(context, preview, project);
  if (!text) {
    const details = await client.getProject(project, deadline(8000));
    const evidence = inspectDirectory(data.workspace, [details]);
    const git = evidence.matches.find(m => m.id === project)?.anchors.find(a => a.kind === "git_remote");
    candidates = candidates.filter(r => data.entries[r.number - 1].prescreen.reason === "git_remote");
    if (!git || !candidates.length) return { status: "manual", reason: "no_project_context" };
    const repo = git.value.split("/").at(-1)?.replace(/\.git$/i, "");
    if (description) {
      source = "repository";
      text = description.trim();
    } else {
      source = "repository_name";
      if (!repo || !/^[\p{L}\p{N}_.-]{1,96}$/u.test(repo) || !validBackground(repo)) {
        return { status: "manual", reason: "no_project_context" };
      }
      text = repo;
    }
  }
  if (["profile", "repository_wiki"].includes(source) && validBackground(target.name) &&
      [...target.name].length <= 96 && !text.startsWith(target.name)) {
    text = [...(target.name + " — " + text)].slice(0, 512).join("");
  }
  if (!validBackground(text)) throw new Error("No safe project description.");
  const snapshot = { preview, project, source, description: text };
  const plan = hash(snapshot);
  atomicJson(manifestPath(context, "review-plans", plan), snapshot);
  return { status: "ready", plan, source, description: text,
    ...(source === "repository_name" ? { domain_hints: domainHints(data.workspace) } : {}),
    titles: candidates.map(({ number, title }) => ({ number, title,
      git_match: data.entries[number - 1].prescreen.reason === "git_remote" })) };
}

function readPlan(context, plan, preview, project) {
  if (typeof plan !== "string" || !/^[a-f0-9]{64}$/.test(plan)) throw new Error("Prepare a review plan first.");
  const saved = reviewJson(manifestPath(context, "review-plans", plan));
  if (hash(saved) !== plan || saved.preview !== preview || saved.project !== project ||
      !validBackground(saved.description)) throw new Error("Review plan changed or belongs to another preview.");
  return { source: saved.source, description: saved.description };
}

export async function reviewHistory(context, file) {
  const stat = file && statSync(file);
  if (!stat?.isFile() || stat.size > 65536) throw new Error("Invalid review file.");
  const input = reviewJson(file);
  if (input?.plan !== undefined && !Object.hasOwn(input, "experience_id")) {
    const { plan, ...approval } = input;
    return reviewInput(context, approval, readPlan(context, plan, input.preview_id, input.project_id));
  }
  return reviewInput(context, input);
}

// A batch refers to the exact local titles previously shown by briefs. Never
// let a host send all eligible sessions by leaving out a selection.
export async function reviewTitles(context, { preview, project, numbers, approved, plan }) {
  if (approved !== true) throw new Error("Explicit title review approval is required.");
  if (!validReviewId(project)) throw new Error("Invalid project.");
  if (typeof numbers !== "string" || numbers.length > 119 ||
      !/^[1-9]\d{0,4}(?:,[1-9]\d{0,4}){0,19}$/.test(numbers)) {
    throw new Error("Choose 1-20 approved preview numbers.");
  }
  const selected = numbers.split(",").map(Number);
  if (new Set(selected).size !== selected.length) throw new Error("Duplicate preview number.");
  const background = readPlan(context, plan, preview, project);
  const { entries, workspace } = manifest(context, preview);
  // Validate the entire selection before contacting the server. Freshness is
  // checked per row, since a transcript may change while earlier calls run.
  const batch = selected.map(number => {
    const item = entries[number - 1];
    requireEligible(item, project, background);
    return { item, summary: hostTitle(item.title), workspace };
  });
  const { results } = await dispatchReviews(context, project, batch, background);
  const rows = results.map(({ verdict, reason, reviewer, group }, i) => {
    const number = selected[i];
    const short = entries[number - 1].messages_total <= 2;
    return { number, verdict, reason, reviewer, ...(short ? { short: true } : {}),
      group };
  });
  const numbersFor = predicate => rows.filter(predicate).map(r => r.number);
  return { project_id: project, context_source: background.source, jev_reviewed: rows.filter(r => r.reviewer === "jev").length,
    skipped: numbersFor(r => r.verdict === "skipped"),
    useful: numbersFor(r => r.reviewer && r.reason === "useful"),
    privacy_hold: numbersFor(r => r.verdict === "privacy_hold"),
    recommended: numbersFor(r => r.group === "recommend"),
    results: rows };
}

async function reviewInput(context, input, background) {
  if (input?.approved !== true || !validReviewId(input.project_id)) throw new Error("Explicit approval and a target project are required.");
  const project = input.project_id;
  const experience = Object.hasOwn(input, "experience_id");
  if (experience && (!exact(input, ["approved", "project_id", "experience_id"]) || !validReviewId(input.experience_id))) {
    throw new Error("Provide one valid experience_id without a preview or summaries.");
  }
  const rows = [];
  if (!experience) {
    const list = input.summaries;
    if (!exact(input, ["approved", "project_id", "preview_id", "summaries"]) ||
        !Array.isArray(list) || !list.length || list.length > 20 ||
        list.some(r => !exact(r, ["source_key", "summary"]) || !validReviewId(r.source_key) || !validText(r.summary)) ||
        new Set(list.map(r => r.source_key)).size !== list.length) throw new Error("Approve 1-20 unique, safe, short summaries.");
    const data = manifest(context, input.preview_id);
    for (const row of list) {
      const item = data.entries.find(e => e.source_key === row.source_key);
      requireEligible(item, project, background);
      if (!background) checkSnapshot(context, item);
      rows.push({ item, summary: row.summary, workspace: data.workspace });
    }
  }
  return dispatchReviews(context, project, rows, background, input.experience_id);
}

async function dispatchReviews(context, project, rows, background, experienceId) {
  const me = await verifyDestination(context.config);
  const writable = (me.projects ?? []).filter(canWrite);
  if (!writable.some(p => p.id === project)) throw new Error("Choose a writable project.");
  const client = reviewClient(context);
  const send = async body => {
    try {
      const result = await reviewExcerpts(client, project, body, deadline(8500));
      if (["suggest", "mixed", "privacy_hold", "uncertain", "unavailable", "skip"].includes(result?.verdict)) return result;
    } catch { /* No retry or automatic import on failure. */ }
    return { verdict: "unavailable" };
  };
  if (experienceId) {
    const result = await send({ experience_id: experienceId });
    if (result.verdict !== "suggest") return { project_id: project, verdict: result.verdict, draft: null };
    const draft = result.draft;
    if (!exact(draft, ["content", "at", "origin_id"]) || typeof draft.content !== "string" ||
        !draft.content.trim() || [...draft.content].length > 512 || sensitive(draft.content) ||
        typeof draft.at !== "string" || !Number.isFinite(Date.parse(draft.at)) ||
        typeof draft.origin_id !== "string" || !/^experience-[a-f0-9]{64}$/.test(draft.origin_id)) {
      return { project_id: project, verdict: "unavailable", draft: null };
    }
    return { project_id: project, verdict: "suggest", draft };
  }
  const projects = await Promise.all(writable.map(p => client.getProject(p.id, deadline(10000))));
  const results = [];
  for (const { item, summary, workspace } of rows) {
    const skip = reason => results.push({ source_key: item.source_key, verdict: "skipped", reason, group: "exclude" });
    if (!summary) {
      skip(item.title ? "unsafe_title" : "missing_title");
      continue;
    }
    let local;
    try { local = checkSnapshot(context, item); }
    catch (error) {
      if (!background) throw error;
      skip("changed");
      continue;
    }
    // Transport and authorization failures are not stale transcripts.
    const target = await destination(client, item, local.state, me, projects);
    let screen;
    try {
      const scan = await readSnapshot(item, workspace, adapters[item.host].transcript);
      if (!scan || target.session_id !== item.session_id) throw new Error("Session changed; preview again.");
      const messages = snapshotMessages(item, scan, local.state, context.config,
        target.engineLastSeq, target.session_id, readControl(local).aliases);
      screen = prescreen(item, target, messages, workspace, dir => inspectDirectory(dir, projects, true));
      if (!messages.length || target.reason !== item.reason || target.project_id !== item.project_id ||
          !eligible({ ...target, prescreen: screen }, project)) throw new Error("Session changed; preview again.");
      checkSnapshot(context, item);
    } catch (error) {
      if (!background) throw error;
      skip("changed");
      continue;
    }
    const { verdict, reason, reviewer } = await send({ summary,
      ...(background ? { background: { ...background, git_match: screen.reason === "git_remote" } } : {}) });
    const candidate = verdict === "suggest" && (!background ||
      (["jev", "other"].includes(reviewer) && item.messages_total > 2));
    results.push({ source_key: item.source_key, verdict,
      ...(["jev", "other"].includes(reviewer) && verdict !== "unavailable" ? { reviewer } : {}),
      ...(["useful", "weak_project", "low_team_value", "mixed_work", "check_privacy"].includes(reason) ? { reason } : {}),
      group: candidate ? "recommend" : ["privacy_hold", "skip"].includes(verdict) ? "exclude" : "review" });
  }
  return { project_id: project, results };
}
