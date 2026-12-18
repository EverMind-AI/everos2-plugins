// An invitation never goes into a browser link, process arguments or a file.
// A short-lived worker holds it in memory. Only a confirmed review may redeem it.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { AGENT_NAME } from "./constants.js";
import { isLoopback, loadConfig } from "./config.js";
import { redeemInvite, decodeInviteEngine } from "./join.js";
import { reviewMarker } from "./pairing.js";
import { displayName, useChinese } from "./connection-summary.js";
import { credentialStatus } from "./service.js";
import { includesCredential } from "./credentials.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const page = "/plugins/join";
const lifetime = 600000;
const manual = "If this computer is remote, open EverOS yourself and paste the original invitation in Join. Use a personal connection code to connect this assistant.";
const failure = { ok: false, message: "EverOS: could not open the invitation. Check the service and request a new invitation if it expired. " + manual };
const startErrors = {
  403: "This service refused the review. Ask its administrator to check authentication and browser access.",
  410: "The invitation is no longer available. If you already joined, use a personal connection code. Otherwise ask for a new invitation.",
  422: "This service could not read the invitation request. Check the invitation and that your plugin is up to date.",
  429: "Too many requests. Wait a minute before opening the invitation again.",
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function requestReview(config, target, code, secret, env, member) {
  return startReview({ code, invitation: hash(secret), target, member, independent: config.independent,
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

function present(base, challenge, legacyTarget, zh, path = page) {
  const match = challenge.slice(0, 8).toUpperCase();
  const url = base + path + "#pair=" + AGENT_NAME + "." + challenge;
  const check = match.slice(0, 4) + " " + match.slice(4);
  const fallback = legacyTarget ? " Your service is " + legacyTarget + ". " + manual : "";
  if (path === "/plugins/accept") {
    const message = (zh
      ? "EverOS：请核对工作区、项目和身份，由你本人决定是否加入。页面未打开时，请点下方私密链接。"
      : "EverOS: review the workspace, project and account. Only you can confirm. If the page did not open, use this private link.") + "\n" + url;
    process.stdout.end(JSON.stringify({ ok: true, pending: true, reviewUrl: url, message }));
    return;
  }
  const message = zh
    ? "EverOS：请在浏览器中核对身份和项目，仅由你本人确认。核对码 " + check +
      "。页面未打开时，请点下方私密链接（10 分钟内有效，请勿转发）。\n" + url +
      (legacyTarget ? "\n目标服务：" + legacyTarget + "。远程设备无法打开时，请在该服务网页上加入。" : "")
    : "EverOS: check " + check + " and your identity before joining. Only you can confirm. " +
      "If the page did not open, use this private link within 10 minutes. Do not forward it.\n" + url +
      (fallback ? "\n" + fallback : "");
  process.stdout.end(JSON.stringify({ ok: true, pending: true, reviewUrl: url, message }));
}

// Only server-provided labels, never an invitation caption, can describe
// the decision. A preview is read-only, including for repeated submissions.
const unavailable = { ok: false, message: "EverOS: could not verify this invitation. Nothing was submitted." };
const unsupported = { ok: false, message: "EverOS: this host cannot confirm project access. Paste the original invitation directly into a supported assistant. Nothing was submitted." };

async function preview(config, target, code, fetchImpl, signal) {
  const res = await fetchImpl(target + "/api/v3/collab/invites/preview", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: "Bearer " + config.key, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (res.status === 404 || res.status === 405) return { legacy: true };
  const data = (await res.json())?.data;
  if (!res.ok || typeof data?.require_approval !== "boolean" ||
      (data.project_name != null && typeof data.project_name !== "string")) throw Error();
  return data;
}

function receipt(status) {
  switch (status) {
    case "available": return null;
    case "joined": return { ok: true, message: "EverOS: you have already joined. Your connection is unchanged." };
    case "pending_approval": return { ok: true, pending: true, message: "EverOS: waiting for administrator approval. No new request was sent." };
    case "rejected": return { ok: false, message: "EverOS: your previous request was declined. Nothing was submitted." };
    default: return unavailable;
  }
}

// Recheck immediately before redemption. A switch, newly pending request,
// renamed project or changed approval requirement invalidates this choice.
async function joinProject(cfg, target, code, project, active, fetchImpl = fetch, env = process.env) {
  const signal = AbortSignal.timeout(12000);
  let me;
  const auth = await credentialStatus(cfg, target, fetchImpl, signal, id => { me = id; });
  if (auth !== "verified" || me.subject.id !== project.subject || !active()) return unavailable;
  const data = await preview(cfg, target, code, fetchImpl, signal);
  const previous = receipt(data.status);
  if (previous) return previous;
  if (!active() || project.name !== data.project_name || project.id !== data.project_id ||
      project.approval !== data.require_approval) return unavailable;
  return redeemInvite({ config: cfg, rawCode: code, url: target, decision: {}, fetchImpl, signal, env });
}

export async function reviewMembership({ config, target, code, member, env, fetchImpl,
    switchPrompt, promptSession, signal }) {
  try {
    if (config.url !== target || !config.isCurrent()) return unavailable;
    const data = await preview(config, target, code, fetchImpl, signal);
    if (!data.legacy && data.status !== undefined) {
      const previous = receipt(data.status);
      if (previous) return previous;
    }
    // Older services without previews and workspace invitations retain
    // their previous explicit review. They cannot claim a project choice.
    if (data.project_name == null && !data.project_id) {
      return requestReview(config, target, code, code, env, member);
    }
    const name = displayName({ name: data.project_name }, config.key);
    const zh = useChinese(config, env);
    const account = displayName({ name: member.name }, config.key) || (zh ? "当前账号" : "Current account");
    if (!name || data.status !== "available" || includesCredential(target) || signal.aborted) return unavailable;
    const question = zh ? "工作区：" + target + " · 项目：" + name + " · 身份：" + account :
      "Workspace: " + target + " · Project: " + name + " · Account: " + account;
    const label = data.require_approval ? (zh ? "提交申请" : "Request access") : (zh ? "确认加入" : "Confirm join");
    const project = { subject: member.id, id: data.project_id, name, approval: data.require_approval };
    if (promptSession) {
      return startReview({ code, target, independent: config.independent, baseline: reviewMarker(config).baseline,
        member: { id: member.id }, project, question, session: hash(promptSession), label, zh }, env);
    }
    if (!switchPrompt) return unsupported;
    const expires = Date.now() + 90000;
    const answer = await switchPrompt({ question, label, project: true });
    if (answer === "browser") return unsupported;
    if (answer !== "here") return { ok: false, message: zh ? "已取消，未提交。" : "Cancelled. Nothing was submitted." };
    return await joinProject(config, target, code, project, () => Date.now() < expires && config.isCurrent(), fetchImpl, env);
  } catch { return unavailable; }
}

async function memberPage(ctx, cfg, member) {
  const path = "/plugins/accept";
  const data = await preview(cfg, ctx.target, ctx.code, fetch, AbortSignal.timeout(8000));
  if (data.project_name != null || data.project_id || !ctx.active()) throw Error();
  if (!data.legacy && data.status !== undefined && data.status !== "available") {
    process.stdout.end(JSON.stringify(receipt(data.status)));
    return;
  }
  return localReview(ctx, {
    page: path, present: origin => present(origin, ctx.challenge, false, ctx.zh, path),
    info: { status: "waiting", assistant: AGENT_NAME, server: ctx.target,
      account: displayName(member, cfg.key) || "Current account",
      approval: data.require_approval === true, legacy: data.legacy === true },
    valid: body => Object.keys(body).length === 2,
    accept: async () => ({ status: await ctx.submit({}) }),
  });
}

async function hosted(ctx) {
  const post = async (action, body) => {
    const res = await fetch(ctx.target + page + "/" + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", "X-EverOS-Review": "2" }, body: JSON.stringify(body),
    });
    if (action === "start" && [404, 405].includes(res.status)) return null;
    if (!res.ok) throw Object.assign(Error(), { status: res.status });
    const result = (await res.json())?.data;
    if (!result?.status) throw Error();
    return result;
  };
  const { challenge, invitation, verifier } = ctx;
  let start;
  try {
    start = await post("start", { challenge, invitation, assistant: AGENT_NAME });
  } catch (error) {
    const reason = startErrors[error.status] ??
      "Could not reach the review service. Check the address and your network or VPN, then try again.";
    process.stdout.end(JSON.stringify({ ok: false, message: "EverOS: " + reason }));
    return;
  }
  if (!start) return legacyPage(ctx);
  if (start.status !== "waiting") throw Error();
  present(ctx.target, challenge, false, ctx.zh);

  // Only retry polling and the receipt. A successful anonymous redemption
  // can issue a key, so a lost response must never trigger a second one.
  const transient = error => !error.status || [408, 429].includes(error.status) || error.status >= 500;
  const finish = async status => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await post("finish", { verifier, status });
        return;
      } catch (error) {
        if (!transient(error) || attempt === 2) return;
        await wait(1500 * (attempt + 1));
      }
    }
  };
  let delay = 1500;
  while (ctx.active()) {
    await wait(delay);
    if (!ctx.active()) return;
    let choice;
    try {
      choice = await post("claim", { verifier });
    } catch (error) {
      // A previous poll may have consumed the decision before its reply
      // was lost. This worker has not redeemed anything. Close the review.
      if (error.status === 409) return finish("failed");
      if (!transient(error)) return;
      delay = Math.min(delay * 2, 12000);
      continue;
    }
    delay = 1500;
    if (choice.status === "waiting") continue;
    if (choice.status === "cancelled") return;
    if (choice.status !== "submitting" || (typeof choice.outside_projects !== "boolean" &&
        !(typeof choice.device_code === "string" && typeof choice.apply_invitation === "boolean"))) return finish("failed");
    const status = await ctx.submit(choice).catch(() => "failed");
    return finish(status);
  }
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
async function localReview(ctx, { page, present, info, valid, accept, unchanged, agentOnly = false }) {
  const html = !agentOnly && readFileSync(new URL("../../../join.html", import.meta.url));
  let origin, used = false;
  // Once an open page sees a different target, restoring the old config
  // cannot revive that consent. A malformed request alone does not cancel it.
  const active = () => {
    if (used) return false;
    if (ctx.active() && (!unchanged || unchanged())) return true;
    used = true;
    // Release our own marker before a keep-alive connection delays close.
    ctx.clear();
    server.close();
    return false;
  };
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    const refuse = () => res.writeHead(403, { connection: "close" }).end();
    try {
      if ("http://" + req.headers.host !== origin || !active()) return refuse();
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      if (agentOnly && (req.url !== page + "/confirm" || req.method !== "POST" ||
          req.headers.origin || req.headers["sec-fetch-site"])) return refuse();
      if (!agentOnly && req.method === "GET" && req.url === page) {
        return res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(html);
      }
      if (req.method !== "POST" || (!agentOnly && (req.headers.origin !== origin || req.headers["sec-fetch-site"] !== "same-origin")) ||
          req.headers["content-type"] !== "application/json" || ![page + "/review", page + "/confirm"].includes(req.url)) return refuse();
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        if (raw.length + part.length > 2048) return refuse();
        raw += part;
      }
      const body = JSON.parse(raw);
      if (body.challenge !== ctx.challenge || !active()) return refuse();
      const reply = data => res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ data }));
      if (req.url === page + "/review") return reply(info);
      if (typeof body.accept !== "boolean" || !valid(body)) return refuse();
      used = true;
      try {
        const result = body.accept ? await accept(body) : { status: "cancelled" };
        ctx.clear();
        reply(result);
      } finally {
        server.close();
      }
    } catch { refuse(); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("close", resolve);
    server.listen(0, "127.0.0.1", () => {
      origin = "http://127.0.0.1:" + server.address().port;
      present(origin);
      const timer = setInterval(active, 1000);
      server.once("close", () => clearInterval(timer));
    });
  });
}

async function review() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) raw += part;
  const { target, code, invitation, independent, baseline, switching, profiles, member, project, session, label, question, zh } = JSON.parse(raw);
  const cfg = loadConfig(process.env, { independent });
  const marker = reviewMarker(cfg);
  if (marker.baseline !== baseline || cfg.profileError || (!profiles && cfg.needsApproval)) throw Error();
  if (!profiles && Boolean(cfg.key) !== Boolean(member)) throw Error();
  if (member && (switching || target !== cfg.url || !member.id || member.id === "default" ||
      (cfg.subject && cfg.subject !== member.id))) throw Error();
  const verifier = randomBytes(32).toString("hex");
  const challenge = hash(verifier);
  marker.start(challenge, Date.now() + lifetime);
  const active = () => marker.active(challenge);
  const submit = async choice => {
    if (!active()) return "failed";
    let config = cfg;
    if (choice.device_code) {
      // An already signed-in browser approved this assistant. Exchange the
      // one-use grant only with that exact service, never the browser key.
      if (decodeInviteEngine(choice.device_code) !== target) return "failed";
      const device = await redeemInvite({ rawCode: choice.device_code, url: target, config: cfg,
        decision: { outside_projects: choice.outside_projects === true } });
      if (!device.ok || device.data?.kind !== "device") return "failed";
      if (!choice.apply_invitation) return "joined";
      config = loadConfig(process.env, { independent: false });
      if (!config.key || config.url !== target || config.subject !== device.data.subject_id) return "failed";
    }
    const result = await redeemInvite({ rawCode: code, url: target, config, decision: choice });
    return result.ok ? result.data?.status ?? "joined" : "failed";
  };
  try {
    const ctx = { target, code, invitation, zh, challenge, verifier, active, submit, clear: () => marker.clear(challenge) };
    if (profiles) {
      const { profilesPage } = await import("./profile-choice.js");
      await localReview(ctx, profilesPage(ctx, cfg, profiles));
    } else if (member && project) {
      // The invitation never leaves the worker. A host hook can answer the
      // one-time request from the very next user message in this session.
      await localReview(ctx, {
        page: "/agent", agentOnly: true,
        present(origin) {
          if (!active()) return;
          marker.start(challenge, Date.now() + 90000, { session, port: Number(new URL(origin).port), label });
          const message = question + (zh ? "\n请直接回复「" + label + "」或「取消」。" :
            "\nReply “" + label + "” or “Cancel”.");
          process.stdout.end(JSON.stringify({ ok: true, pending: true, message }));
        },
        valid: body => Object.keys(body).length === 2,
        accept: () => joinProject(cfg, target, code, project, active),
      });
    } else if (member) {
      await memberPage(ctx, cfg, member);
    } else if (switching) {
      const { switchPage } = await import("./join-switch.js");
      await localReview(ctx, switchPage(ctx, cfg, switching));
    } else if (!target.startsWith("https://") && !isLoopback(target)) await legacyPage(ctx);
    else await hosted(ctx);
  } finally {
    marker.clear(challenge);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--review") {
  review().catch(() => { process.exitCode = 1; });
}
