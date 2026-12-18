// Only the MCP client can answer an elicitation. Tool arguments never authorize
// a local choice. Keep consent responses and late replies out of the /mcp pipe.
import { randomUUID } from "node:crypto";

const prefix = "everos-switch-";

export function switchPrompts(send) {
  let enabled = false;
  let active;

  function finish(answer) {
    if (!active) return;
    const { timer, resolve } = active;
    active = undefined;
    clearTimeout(timer);
    resolve(answer);
  }

  return {
    close() { finish("cancel"); enabled = false; },
    receive(message) {
      if (!message) return false;
      if (message.method === "initialize") {
        finish("cancel");
        const cap = message.params?.capabilities?.elicitation;
        enabled = !!cap && typeof cap === "object" && !Array.isArray(cap) &&
          (Object.keys(cap).length === 0 || !!cap.form && typeof cap.form === "object" && !Array.isArray(cap.form));
      }
      if (message.method === "notifications/cancelled" && active &&
          message.params?.requestId === active.parent) {
        finish("cancel");
        return true;
      }
      if (message.method !== undefined || typeof message.id !== "string" || !message.id.startsWith(prefix)) return false;
      if (active?.id === message.id) {
        const content = message.result?.content;
        const accepted = message.jsonrpc === "2.0" && !message.error &&
          message.result?.action === "accept" && content && Object.keys(content).length === 1;
        if (accepted && active.choices) {
          const index = active.choices.indexOf(content.selection);
          finish(index < 0 ? "cancel" : index);
        } else finish(accepted && content.onlyHere === true ? "here" : message.error?.code === -32601 ? "browser" : "cancel");
      }
      return true;
    },
    ask(parent, { question, label, choices }) {
      if (!enabled) return "browser";
      if (active) return "busy";
      return new Promise(resolve => {
        const id = prefix + randomUUID();
        active = { id, parent, choices, resolve, timer: setTimeout(() => finish("cancel"), 90000) };
        send({ jsonrpc: "2.0", id, method: "elicitation/create", params: {
          message: question, requestedSchema: choices ? {
            type: "object", properties: { selection: { type: "string", title: label, enum: choices } },
            required: ["selection"],
          } : {
            type: "object", properties: { onlyHere: { type: "boolean", title: label } },
            required: ["onlyHere"],
          },
        } });
      });
    },
  };
}
