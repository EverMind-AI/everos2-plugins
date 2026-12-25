// Preloaded only in isolated bridge subprocesses. Observe serialized requests
// and stop before the network. The bridge must decide without a host hook.
import fs from "node:fs";
import net from "node:net";

const attempts = [];
net.Socket.prototype.connect = () => { throw new Error("Sockets disabled"); };
globalThis.fetch = async (url, options) => {
  const headers = new Headers(options.headers);
  attempts.push({
    method: options.method, url, body: JSON.parse(options.body),
    authorized: headers.get("authorization") === "Bearer " + process.env.EVEROS_KEY,
    anchors: headers.has("x-everos-anchors"),
  });
  throw new Error("Offline contract boundary");
};
process.once("exit", () => fs.writeFileSync(process.env.OBSERVATIONS, JSON.stringify(attempts)));
