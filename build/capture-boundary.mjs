import path from "node:path";

// The application owns authorization and the write lifecycle. Even aliases,
// dynamic imports and namespace imports must not expose internal operations.
const internal = new Map([
  ["core/memory/session.js", ["writeTurn", "addMessages", "seal", "sealDetail", "lockPersonal"]],
  ["core/history/sync-history.js", ["syncHistory"]],
  ["core/history/import/replay.mjs", ["replayHistory", "bindHistory"]],
  ["compat/history-commands.mjs", ["adapters", "lockPersonal", "syncHistory", "seal"]],
  ["core/memory/consolidate.js", ["maybeConsolidate", "scheduleIdleConsolidation"]],
  ["core/project/activity.js", ["reportActivity", "endActivity"]],
  ["core/memory/generic-capture.js", ["writeCapturedTurn", "writeCapturedTurns"]],
]);

const entries = new Map([
  ["core/memory/recording.js", ["recordLive", "finishRecording"]],
  ["core/memory/capture-turn.js", ["captureTurn"]],
]);

function key(node) {
  const prop = node.key ?? node.property;
  if (!node.computed) return prop?.name ?? prop?.value;
  if (prop?.type === "TemplateLiteral" && !prop.expressions.length) return prop.quasis[0].value.cooked;
  return prop?.value;
}

function supplied(node) {
  return node && !["Literal", "UnaryExpression", "ObjectExpression", "ArrayExpression"].includes(node.type) &&
    node.name !== "undefined";
}

// Reject constant dead branches without mistaking a real runtime choice for
// unreachable code. Installed-package tests also exercise the actual events.
function unreachable(node, parents) {
  for (let child = node, p = parents.get(child); p; child = p, p = parents.get(p)) {
    if ((p.type === "IfStatement" || p.type === "ConditionalExpression") && p.test.type === "Literal" &&
        (p.test.value ? p.alternate : p.consequent) === child) return true;
    if (p.type === "LogicalExpression" && p.right === child && p.left.type === "Literal" &&
        ((p.operator === "&&" && !p.left.value) || (p.operator === "||" && p.left.value))) return true;
    if (p.type === "BlockStatement" && p.body.some(s => s.end <= child.start &&
        ["ReturnStatement", "ThrowStatement"].includes(s.type))) return true;
  }
  return false;
}

export function captureBoundary(file) {
  const writers = new Map();
  const helpers = new Map();
  const parents = new WeakMap();
  const sets = new Set();
  const members = [], calls = [];
  const reject = reason => { throw Error("Host must use shared capture: " + file + " " + reason); };
  return {
    dependency(node, edge) {
      const { target, operations: names } = edge;
      if ((target === "#everos/memory-client" && names.includes("createClient")) ||
          (target === "#everos/history-api" && names.includes("importClient"))) {
        reject("cannot construct a recording client");
      }
      if (!target.startsWith(".")) return;
      const resolved = path.posix.join(path.posix.dirname(file), target);
      if (resolved.startsWith("adapters/hosts/") && node.type === "ImportDeclaration") {
        for (const spec of node.specifiers) helpers.set(spec.local.name, edge);
      }
      const restricted = internal.get(resolved);
      if (restricted && (!names.length || names.some(name => !name || restricted.includes(name)))) {
        reject("imports " + target);
      }
      const allowed = entries.get(resolved);
      if (!allowed) return;
      if (node.type !== "ImportDeclaration" || !names.length || names.some(name => !allowed.includes(name))) {
        reject("needs a named recording entry");
      }
      for (const spec of node.specifiers) writers.set(spec.local.name, { entry: spec.imported.name, used: false });
    },
    inspect(node, parent) {
      if (parent) parents.set(node, parent);
      if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
        const init = node.init ?? node.right;
        const value = init?.operator === "??" ? init.right : init;
        if (value?.type === "NewExpression" && ["Set", "WeakSet"].includes(value.callee.name)) {
          const receiver = node.id ?? node.left;
          if (receiver.type === "Identifier") sets.add(receiver.name);
        }
      }
      if (node.type === "ObjectPattern") members.push(...node.properties);
      if (node.type === "MemberExpression") members.push(node);
      if (node.type === "CallExpression" && node.callee.type === "Identifier") calls.push(node);
    },
    verify() {
      for (const member of members) {
        const method = key(member);
        if (method === "add" && !sets.has(member.object?.name)) reject("accesses add directly");
        if (["reportActivity", "endActivity"].includes(method)) reject("manages activity directly");
      }
      for (const call of calls) {
        const helper = helpers.get(call.callee.name);
        if (helper && !unreachable(call, parents)) helper.invoked = true;
        const writer = writers.get(call.callee.name);
        if (!writer) continue;
        if (unreachable(call, parents)) reject("unreachable " + writer.entry);
        writer.used = true;
        const [options, read, reader] = call.arguments;
        if (writer.entry === "captureTurn") {
          if (!options || !read || reader?.type !== "ObjectExpression") reject("needs a transcript reader");
          continue;
        }
        if (options?.type !== "ObjectExpression" ||
            options.properties.some(p => !key(p) || ["guard", "sessionOpened", "permission", "client"].includes(key(p)))) {
          reject("cannot supply session decisions");
        }
        const fields = new Map(options.properties.map(p => [key(p), p.value]));
        if (!supplied(fields.get("config")) || !supplied(fields.get("hostSessionId"))) reject("missing recording context");
        if (writer.entry === "recordLive" && (!supplied(read) ||
            !["Identifier", "FunctionExpression", "ArrowFunctionExpression"].includes(read.type))) {
          reject("needs a deferred reader");
        }
      }
      for (const [name, writer] of writers) {
        if (!writer.used) reject("imports " + name + " without calling it");
      }
    },
  };
}

// Start at the installed event, not every module that happens to ship with
// the package. A close-only entry cannot satisfy the live recording check.
export function verifyRecordingRoutes(host, files, automation, graph) {
  const source = automation.entry ?? "hooks/scripts/" + (automation.commands?.Stop ?? "capture.js");
  const closure = automation.entry ?? "hooks/scripts/flush.js";
  function check(start, accept, operation) {
    const seen = new Set();
    function reaches(file) {
      if (!file || seen.has(file)) return false;
      seen.add(file);
      for (const { target, operations, invoked } of graph.get(file) ?? []) {
        if (!target.startsWith(".")) continue;
        const next = path.posix.join(path.posix.dirname(file), target);
        if (entries.has(next) && operations.some(name => accept.includes(name))) return true;
        // A helper import alone cannot connect the event to the writer.
        if (invoked && next.startsWith("adapters/hosts/") && reaches(next)) return true;
      }
      return false;
    }
    if (!reaches(files.get(start))) throw Error(host + ": " + start + " bypasses shared " + operation);
  }
  check(source, ["recordLive", "captureTurn"], "capture");
  if (files.has(closure) || automation.commands?.SessionEnd) {
    check(closure, ["finishRecording"], "session closure");
  }
}
