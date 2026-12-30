/** A local review is single-use, same-origin and confined to loopback. */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { sendHttp } from "./http.js";

// Only redirect to a fixed, validated page. Visiting never approves anything.
// A preview must not consume the user's opportunity to open the page.
export async function serveNavigation(destination, isActive) {
  if (!isActive()) return null;
  const path = "/everos/confirm/" + randomBytes(24).toString("hex");
  let host, expired = false;
  const active = () => {
    try { expired ||= !isActive(); } catch { expired = true; }
    return !expired;
  };
  const server = createServer({ requestTimeout:5000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Connection", "close");
    if (req.headers.host !== host || req.url !== path) return res.writeHead(404).end();
    if (!active()) return res.writeHead(410).end();
    if (req.method === "HEAD") return res.writeHead(204).end();
    if (req.method !== "GET") return res.writeHead(405).end();
    if (req.headers["sec-fetch-mode"] && req.headers["sec-fetch-mode"] !== "navigate") {
      return res.writeHead(403).end();
    }
    res.writeHead(302, { location:destination }).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      host = "127.0.0.1:" + server.address().port;
      const timer = setInterval(() => {
        if (active()) return;
        clearInterval(timer);
        server.close();
        server.closeAllConnections();
      }, 1000);
      timer.unref();
      server.unref();
      resolve("http://" + host + path);
    });
  });
}

export async function postConfirmation(port, body, timeout) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid review port");
  const response = await sendHttp("http://127.0.0.1:" + port + "/agent/confirm", {
    method: "POST", signal: AbortSignal.timeout(timeout),
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return response.ok && body.accept ? (await response.json())?.data : null;
}

export async function serveReview({ page, html, present, info, challenge, isActive, clear, valid, submit, background = false }) {
  let origin, used = false;
  // Once an open page sees a different target, restoring the old config
  // cannot revive that consent. A malformed request alone does not cancel it.
  const active = () => {
    if (used) return false;
    if (isActive()) return true;
    used = true;
    // Release our own marker before a keep-alive connection delays close.
    clear();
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
      if (req.method !== "POST" || (req.headers.origin !== origin || req.headers["sec-fetch-site"] !== "same-origin") ||
          req.headers["content-type"] !== "application/json" || ![page + "/review", page + "/confirm"].includes(req.url)) return refuse();
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        if (raw.length + part.length > 2048) return refuse();
        raw += part;
      }
      const body = JSON.parse(raw);
      if (body.challenge !== challenge || !active()) return refuse();
      const reply = data => res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ data }));
      if (req.url === page + "/review") return reply(info);
      if (!valid(body)) return refuse();
      used = true;
      try {
        const result = await submit(body);
        clear();
        reply(result);
      } finally {
        server.close();
        // Chrome may preconnect without sending an HTTP request. After this
        // single-use reply flushes, no other socket can serve a valid request.
        if (res.closed) server.closeAllConnections();
        else res.once("close", () => server.closeAllConnections());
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
      if (background) { server.unref(); timer.unref(); }
      server.once("close", () => clearInterval(timer));
    });
  });
}
