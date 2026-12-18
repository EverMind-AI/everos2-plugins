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

export async function requestReview(config, target, code, secret, env) {
  return startReview({ code, invitation: hash(secret), target, independent: config.independent,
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

function present(base, challenge, legacyTarget, zh) {
  const match = challenge.slice(0, 8).toUpperCase();
  const url = base + page + "#pair=" + AGENT_NAME + "." + challenge;
  process.stdout.end(JSON.stringify({ ok: true, pending: true,
    message: zh && !legacyTarget
      ? "EverOS \u5df2\u8bc6\u522b\u9080\u8bf7\u3002\u6253\u5f00\u4e0b\u65b9\u94fe\u63a5\uff0c\u6838\u5bf9\u8eab\u4efd\u540e\u786e\u8ba4\u52a0\u5165\uff1a\n" + url +
        "\n\u6838\u5bf9\u7801 " + match.slice(0, 4) + " " + match.slice(4) + "\u3002\u94fe\u63a5 10 \u5206\u949f\u5185\u6709\u6548\uff0c\u8bf7\u52ff\u8f6c\u53d1\u3002"
      : "EverOS: open this private link to review your invitation:\n" + url +
      "\nCheck that your browser shows " + match.slice(0, 4) + " " + match.slice(4) +
      ". Only you can confirm. Do not forward this link. " +
      (legacyTarget ? "This plugin opened a one-time confirmation page on a random local port. Your EverOS service is still " +
        legacyTarget + ". Open this private link on the assistant's computer within 10 minutes. " + manual :
        "Personal memory outside projects is optional and off by default. The link expires in 10 minutes.") }));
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
async function localReview(ctx, { page, present, info, valid, accept, unchanged }) {
  const html = readFileSync(new URL("../../../join.html", import.meta.url));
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
      if (req.method === "GET" && req.url === page) {
        return res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(html);
      }
      if (req.method !== "POST" || req.headers.origin !== origin || req.headers["sec-fetch-site"] !== "same-origin" ||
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
  const { target, code, invitation, independent, baseline, switching, profiles, zh } = JSON.parse(raw);
  const cfg = loadConfig(process.env, { independent });
  const marker = reviewMarker(cfg);
  if (marker.baseline !== baseline || cfg.profileError || (!profiles && (cfg.key || cfg.needsApproval))) throw Error();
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
