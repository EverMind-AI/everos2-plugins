// One parse supplies the dependency checks, cycle tests and package rewrites.
// Comments, strings and the whitespace around "from" cannot change the graph.
import { createRequire } from "node:module";
import { captureBoundary } from "./capture-boundary.mjs";
import { checkHostDecision } from "./host-decisions.mjs";

const { parse } = createRequire(new URL("../scripts/package.json", import.meta.url))("acorn");

function operations(node, parent, grandparent) {
  if (node.type === "ImportExpression" && parent.type === "AwaitExpression" &&
      grandparent.type === "VariableDeclarator" && grandparent.id.type === "ObjectPattern") {
    return grandparent.id.properties.map(p => !p.computed && p.key?.name);
  }
  return (node.specifiers ?? []).map(s => s.type === "ExportSpecifier" ? s.local.name : s.imported?.name);
}

export function moduleImports(file, source) {
  const core = file.startsWith("core/");
  const capture = file.startsWith("adapters/hosts/")
    ? captureBoundary(file) : null;
  const tree = parse(source, { ecmaVersion: "latest", sourceType: file.endsWith(".cjs") ? "script" : "module" });
  const imports = [];
  function visit(node, parent, grandparent) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent, grandparent);
      return;
    }
    if (core) checkHostDecision(file, node);
    capture?.inspect(node, parent);
    const requireCall = node.type === "CallExpression" && node.callee.name === "require";
    const dynamic = node.type === "ImportExpression";
    const specifier = requireCall ? node.arguments[0] : node.source;
    if (core && (requireCall || node.type === "MetaProperty" && node.meta.name === "import")) {
      throw Error("Core dependency must use a port: " + file);
    }
    // Only host SDKs have a path supplied at runtime. An arbitrary computed
    // import would bypass both the layer check and the package rewrite.
    const externalSDK = dynamic && file.startsWith("adapters/hosts/") &&
      specifier.type === "MemberExpression" && specifier.property.name === "href" &&
      specifier.object.type === "CallExpression" && specifier.object.callee.name === "pathToFileURL" &&
      specifier.object.arguments[0]?.type === "Identifier";
    const target = specifier?.type === "TemplateLiteral" && !specifier.expressions.length
      ? specifier.quasis[0].value.cooked : specifier?.value;
    if ((dynamic || requireCall) && typeof target !== "string" && !externalSDK) {
      throw Error("Dynamic dependency must use a port: " + file);
    }
    if (typeof target === "string") {
      const names = operations(node, parent, grandparent);
      const edge = { target, start: specifier.start, end: specifier.end, dynamic, operations: names };
      capture?.dependency(node, edge);
      imports.push(edge);
    }
    for (const child of Object.values(node)) visit(child, node, parent);
  }
  visit(tree);
  capture?.verify();
  return imports;
}
