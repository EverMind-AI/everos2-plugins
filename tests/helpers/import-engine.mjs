import http from "node:http";
import { startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

export async function createFakeImportEngine(t, options = {}) {
  const upstream = await startFakeEngine(options);
  const imports = new Map();
  const reports = [];
  const proxy = http.createServer((req, res) => {
    const [pathname] = req.url.split("?");
    if (pathname === "/api/v3/imports" || pathname.startsWith("/api/v3/imports/")) {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : null;
        if (body) reports.push(body);
        const reply = (status, data) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ request_id: "r", data }));
        };
        if (pathname === "/api/v3/imports" && req.method === "GET") {
          const items = [...imports.values()];
          return reply(200, { items, total: items.length });
        }
        if (pathname === "/api/v3/imports" && req.method === "POST") {
          if (options.rejectRegister?.(body)) return reply(422, null);
          const id = `batch-${imports.size + 1}`;
          const batch = {
            id,
            request_id: body.request_id,
            workspace_name: body.workspace_name,
            days: body.days,
            generation: 0,
            revision: 0,
            state: "uploading",
            sessions: body.sessions.map(s => ({
              ...s,
              upload_state: "pending",
              extraction_state: "not_applicable",
              messages_confirmed: 0,
            })),
          };
          imports.set(id, batch);
          return reply(201, { ...batch, created: true });
        }
        const id = decodeURIComponent(pathname.slice("/api/v3/imports/".length));
        const batch = imports.get(id);
        if (!batch) {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end(JSON.stringify({ request_id: "r", error: { code: "not_found", message: "missing" } }));
        }
        if (options.rejectImport?.(req.method, body, batch)) return reply(503, null);
        if (req.method === "GET") return reply(200, batch);
        if (req.method === "POST") {
          if (body.action === "claim") {
            batch.generation += 1;
            batch.revision = 0;
          } else {
            batch.revision = body.revision;
          }
          if (body.action === "confirm") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) s.messages_confirmed += body.message_ids.length;
          } else if (body.action === "seal") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) s.upload_state = "uploaded";
          } else if (body.action === "fail") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) { s.upload_state = "failed"; s.error = body.error; }
          }
          return reply(200, {
            ...batch,
            ack: { report_id: body.report_id, generation: batch.generation, revision: batch.revision },
          });
        }
        res.writeHead(405); res.end();
      });
      return;
    }
    const target = new URL(req.url, upstream.url);
    const out = http.request(target, { method: req.method, headers: req.headers }, up => {
      if (options.spaceId) up.headers["x-everos-space-id"] = options.spaceId;
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    req.pipe(out);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await upstream.close();
  });
  return { url, imports, reports, sessions: upstream.sessions, requests: upstream.requests };
}
