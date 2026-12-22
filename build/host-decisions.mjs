// Deny registered host IDs in core code, regardless of aliases and lookup
// syntax. Comparing two runtime identities remains a valid receipt check.
import { assistants } from "./plugin-registry.mjs";

function staticText(node) {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticText(node.left);
    const right = staticText(node.right);
    if (left != null && right != null) return left + right;
  }
}

function switchesOnHost(node) {
  if (node.type !== "SwitchStatement") return false;
  const field = node.discriminant;
  const id = field.type === "MemberExpression"
    ? (field.computed ? staticText(field.property) : field.property.name)
    : field.name;
  return ["AGENT_NAME", "host", "hostId", "assistant", "agentName"].includes(id);
}

export function checkHostDecision(file, node) {
  const id = node.type === "Property" && !node.computed && !node.shorthand ? node.key.name : staticText(node);
  if (switchesOnHost(node) || (typeof id === "string" && Object.hasOwn(assistants, id))) {
    throw Error("Host-specific decision in " + file + ": use a capability or the host adapter");
  }
}
