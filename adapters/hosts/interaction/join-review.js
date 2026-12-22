// An invitation never goes into a browser link, process arguments or a file.
// A short-lived worker holds it in memory. Only a confirmed review may redeem it.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { serveReview } from "#everos/loopback";
import { fileURLToPath } from "node:url";
import { AGENT_NAME } from "../../../ports/constants.js";
import { loadConfig } from "#everos/configuration";
import { requestReview as requestReviewPage } from "#everos/website";
import { reviewMarker } from "./pairing-worker.js";
import { displayName } from "../../../core/connection/connection-summary.js";
// Keep the legacy JS entry point without importing the coordinator on worker startup.
export async function reviewInvitation(...args) {
  const core = await import("../../../core/onboarding/review-invitation.js");
  return core.reviewInvitation(...args);
}

// Older installations resolve this export lazily, even after an in-place update.
export async function reviewMembership(options) {
  const compat = await import("../../../compat/member-review.js");
  return compat.reviewMembership(options);
}

const hash = value => createHash("sha256").update(value).digest("hex");
const page = "/plugins/join";
const lifetime = 600000;
const manual = "If this computer is remote, open EverOS yourself and paste the original invitation in Join. Use a personal connection code to connect this assistant.";
const failure = { ok: false, message: "EverOS: could not open the invitation. Check the service and request a new invitation if it expired. " + manual };

export async function requestReview(config, target, code, secret, env, member, project) {
  return startReview({ code, invitation: hash(secret), target, member, project, independent: config.independent,
    baseline: reviewMarker(config).baseline, zh: config.lang === "zh" }, env);
}

export function startReview(request, env) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--review"], {
    stdio: ["pipe", "pipe", "ignore"], detached: true, env, windowsHide: true,
  });
  const response = new Promise(resolve => {
    child.on("error", () => resolve(failure));
    child.stdin.on("error", () => resolve(failure));
    child.stdout.on("error", () => resolve(failure));
    let reply = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", bytes => { reply += bytes; });
    child.stdout.once("end", () => {
      try { resolve(JSON.parse(reply)); } catch { resolve(failure); }
    });
  });
  child.stdin.end(JSON.stringify(request));
  child.unref();
  return response;
}

function present(base, challenge, legacyTarget, zh, path = page, serviceUrl) {
  const match = challenge.slice(0, 8).toUpperCase();
  const url = serviceUrl ?? (base + path + "#pair=" + AGENT_NAME + "." + challenge);
  const check = match.slice(0, 4) + " " + match.slice(4);
  const fallback = legacyTarget ? " Your service is " + legacyTarget + ". " + manual : "";
  if (path === "/plugins/accept") {
    const message = (zh
      ? "EverOS：请核对工作区、项目和身份，由你本人决定是否加入。页面未打开时，请点下方私密链接。"
      : "EverOS: review the workspace, project and account. Only you can confirm. If the page did not open, use this private link.") + "\n" + url;
    process.stdout.end(JSON.stringify({ ok: true, pending: true, reviewUrl: url, data: { status: "awaiting_confirmation", submitted: false }, message }));
    return;
  }
  const message = zh
    ? "EverOS：请在浏览器中核对身份和项目，仅由你本人确认。核对码 " + check +
      "。页面未打开时，请点下方私密链接（10 分钟内有效，请勿转发）。\n" + url +
      (legacyTarget ? "\n目标服务：" + legacyTarget + "。远程设备无法打开时，请在该服务网页上加入。" : "")
    : "EverOS: check " + check + " and your identity before joining. Only you can confirm. " +
      "If the page did not open, use this private link within 10 minutes. Do not forward it.\n" + url +
      (fallback ? "\n" + fallback : "");
  process.stdout.end(JSON.stringify({ ok: true, pending: true, reviewUrl: url, data: { status: "awaiting_confirmation", submitted: false }, message }));
}

async function memberPage(ctx, cfg, member) {
  const path = "/plugins/accept";
  const { reviewMember } = await import("../../../core/onboarding/review-invitation.js");
  const review = await reviewMember(cfg, ctx.target, ctx.code, ctx.active, AbortSignal.timeout(8000), ctx.project);
  if (review.result) {
    process.stdout.end(JSON.stringify(review.result));
    return;
  }
  return localReview(ctx, {
    page: path, present: origin => present(origin, ctx.challenge, false, ctx.zh, path),
    info: { status: "waiting", assistant: AGENT_NAME, server: ctx.target,
      account: displayName(member, cfg.key) || "Current account",
      project: review.project, approval: review.approval, legacy: review.legacy },
    valid: body => Object.keys(body).length === 2,
    accept: async () => ({ status: await ctx.submit({}) }),
  });
}

async function remoteReview(ctx, config) {
  const review = await requestReviewPage(ctx, AGENT_NAME, config);
  if (review.legacy) return legacyPage(ctx);
  if (review.failure) {
    process.stdout.end(JSON.stringify({ ok: false, message: "EverOS: " + review.failure }));
    return;
  }
  if (!review.url) throw Error();
  present(null, ctx.challenge, false, ctx.zh, null, review.url);
  const choice = await review.readDecision(ctx.active);
  if (!choice) return;
  // The decision may have been consumed even if its acknowledgement is lost.
  // This is the only call site. Never retry an anonymous submission.
  const status = await ctx.submit(choice).catch(() => "failed");
  await review.finish(status);
}

// Compatibility for older services without /plugins/join. Never bind a LAN
// address or accept a request from a browser tab belonging to another site.
async function legacyPage(ctx) {
  return localReview(ctx, {
    page, present: origin => present(origin, ctx.challenge, ctx.target),
    info: { status: "waiting", assistant: AGENT_NAME, server: ctx.target, needs_name: true, legacy: true },
    valid: body => body.outside_projects === undefined && (!body.accept ||
      (typeof body.display_name === "string" && body.display_name.trim() && body.display_name.length <= 256)),
    accept: async body => ({ status: await ctx.submit({ display_name: body.display_name }) }),
  });
}

// Serve only on the assistant's own machine. A browser must prove it opened
// this exact page. A second submission cannot redeem the request again.
async function localReview(ctx, { page, present, info, valid, accept, unchanged }) {
  return serveReview({
    page, present, info, challenge: ctx.challenge, clear: () => ctx.clear(),
    html: readFileSync(new URL("../../../join.html", import.meta.url)),
    isActive: () => ctx.active() && (!unchanged || unchanged()),
    valid: body => typeof body.accept === "boolean" && valid(body),
    submit: body => body.accept ? accept(body) : { status: "cancelled" },
  });
}

async function review() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) raw += part;
  const { target, code, invitation, independent, baseline, switching, profiles, member, project, zh } = JSON.parse(raw);
  const cfg = loadConfig(process.env, { independent });
  const marker = reviewMarker(cfg);
  const { verifyReviewOwner, submitReview } = await import("../../../core/onboarding/submit-review.js");
  verifyReviewOwner(cfg, marker.baseline, { baseline, member, profiles, switching, target });
  const verifier = randomBytes(32).toString("hex");
  const challenge = hash(verifier);
  marker.start(challenge, Date.now() + lifetime);
  const active = () => marker.active(challenge);
  const submit = async choice => {
    return submitReview({ active, target, code, original: cfg, project }, choice);
  };
  try {
    const ctx = { target, code, invitation, project, zh, challenge, verifier, active, submit, clear: () => marker.clear(challenge) };
    if (profiles) {
      const { profilesPage } = await import("./profile-review.js");
      await localReview(ctx, profilesPage(ctx, cfg, profiles));
    } else if (member) {
      await memberPage(ctx, cfg, member);
    } else if (switching) {
      const { switchPage } = await import("./join-switch.js");
      await localReview(ctx, switchPage(ctx, cfg, switching));
    } else await remoteReview(ctx, cfg);
  } finally {
    marker.clear(challenge);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--review") {
  review().catch(() => { process.exitCode = 1; });
}
