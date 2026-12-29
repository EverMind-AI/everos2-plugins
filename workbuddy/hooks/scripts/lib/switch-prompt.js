// Only the MCP client can answer an elicitation. Tool arguments never authorize
// a local choice. Keep consent responses and late replies out of the /mcp pipe.
import { randomUUID } from "node:crypto";

const prefix = "everos-switch-";

// Validate the RPC envelope before interpreting a form value or host decline.
// A dismissed form never grants consent.
function answerFor({ jsonrpc, result, error }, choices) {
  if (jsonrpc !== "2.0") return "unanswered";
  if (error !== undefined) return result === undefined && error?.code === -32601 ? "browser" : "unanswered";
  if (result?.action === "decline") return "cancel";
  const content = result?.content;
  if (result?.action !== "accept" || !content || typeof content !== "object" ||
      Array.isArray(content) || Object.keys(content).length !== 1) return "unanswered";
  if (choices) {
    const index = choices.indexOf(content.selection);
    return index < 0 ? "unanswered" : index;
  }
  return content.onlyHere === true ? "here" : content.onlyHere === false ? "cancel" : "unanswered";
}

export function switchPrompts(send) {
  let enabled = false;
  let active;

  function finish(answer) {
    if (!active) return;
    const { timer, resolve, controller } = active;
    active = undefined;
    controller?.abort();
    clearTimeout(timer);
    resolve(answer);
  }

  function openPrivate(pending, review) {
    // Keep cancellation and the original deadline while the local page is open.
    pending.controller = new AbortController();
    const done = value => { if (active === pending) finish(value); };
    try {
      Promise.resolve(review(pending.prompt, pending.controller.signal))
        .then(done, () => done("unanswered"));
    } catch { done("unanswered"); }
  }

  return {
    close() { finish("unanswered"); enabled = false; },
    receive(message) {
      if (!message) return false;
      if (message.method === "initialize") {
        finish("unanswered");
        const cap = message.params?.capabilities?.elicitation;
        enabled = !!cap && typeof cap === "object" && !Array.isArray(cap) &&
          (Object.keys(cap).length === 0 || !!cap.form && typeof cap.form === "object" && !Array.isArray(cap.form));
      }
      if (message.method === "notifications/cancelled" && active &&
          message.params?.requestId === active.parent) {
        finish("unanswered");
        return true;
      }
      if (message.method !== undefined || typeof message.id !== "string" || !message.id.startsWith(prefix)) return false;
      const pending = active;
      if (pending?.id !== message.id || pending.controller) return true;
      const answer = answerFor(message, pending.choices);
      if (answer === "cancel" && message.result?.action === "decline" && pending.onDecline) {
        openPrivate(pending, (prompt, signal) => pending.onDecline(message.result, prompt, signal));
      } else finish(answer);
      return true;
    },
    ask(parent, prompt, onDecline, reviewFirst) {
      const { question, label, choices } = prompt;
      if (!enabled && !reviewFirst) return "browser";
      if (active) return "busy";
      return new Promise(resolve => {
        const id = prefix + randomUUID();
        active = { id, parent, choices, prompt, onDecline, resolve, timer: setTimeout(() => finish("timed_out"), 90000) };
        if (reviewFirst) return openPrivate(active, reviewFirst);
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
