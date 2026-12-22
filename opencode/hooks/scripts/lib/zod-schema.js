/**
 * Recursive JSON Schema -> Zod schema converter for OpenCode's native `tool.<name>.args`
 * loader. Kept in its own host-local module (never exported from `opencode/index.js`),
 * because OpenCode treats every exported function on a plugin entrypoint as a plugin
 * factory and invokes it with `(pluginInput)`.
 */
export function jsonSchemaToZod(z, spec, { includeDescription = true } = {}) {
  if (!spec || typeof spec !== "object") {
    return typeof z.any === "function" ? z.any() : z.string();
  }
  const branches = Array.isArray(spec.anyOf)
    ? spec.anyOf
    : Array.isArray(spec.oneOf)
      ? spec.oneOf
      : null;
  let field;
  if (branches) {
    let nullable = false;
    const nonNull = [];
    for (const branch of branches) {
      if (branch && typeof branch === "object" && branch.type === "null") {
        nullable = true;
      } else {
        nonNull.push(jsonSchemaToZod(z, branch));
      }
    }
    if (nonNull.length === 0) field = typeof z.any === "function" ? z.any() : z.string();
    else if (nonNull.length === 1) field = nonNull[0];
    else field = typeof z.union === "function" ? z.union(nonNull) : nonNull[0];
    if (nullable && typeof field.nullable === "function") field = field.nullable();
  } else if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    const allStrings = spec.enum.every((v) => typeof v === "string");
    if (allStrings && typeof z.enum === "function") {
      field = z.enum(spec.enum);
    } else if (typeof z.literal === "function" && typeof z.union === "function" && spec.enum.length >= 2) {
      field = z.union(spec.enum.map((v) => z.literal(v)));
    } else if (typeof z.literal === "function" && spec.enum.length === 1) {
      field = z.literal(spec.enum[0]);
    } else {
      field = z.string();
    }
  } else if (spec.type === "integer") {
    field = z.number().int();
    if (typeof spec.minimum === "number" && typeof field.min === "function") field = field.min(spec.minimum);
    if (typeof spec.maximum === "number" && typeof field.max === "function") field = field.max(spec.maximum);
  } else if (spec.type === "number") {
    field = z.number();
    if (typeof spec.minimum === "number" && typeof field.min === "function") field = field.min(spec.minimum);
    if (typeof spec.maximum === "number" && typeof field.max === "function") field = field.max(spec.maximum);
  } else if (spec.type === "boolean") {
    field = z.boolean();
  } else if (spec.type === "array") {
    const itemSchema = jsonSchemaToZod(z, spec.items);
    field = typeof z.array === "function"
      ? z.array(itemSchema)
      : (typeof z.any === "function" ? z.any() : z.string());
    if (typeof spec.maxItems === "number" && typeof field.max === "function") field = field.max(spec.maxItems);
  } else if (spec.type === "object") {
    const hasProps = spec.properties && Object.keys(spec.properties).length > 0;
    if (hasProps && typeof z.object === "function") {
      field = z.object(buildZodArgs(z, spec));
      if (spec.additionalProperties === true && typeof field.passthrough === "function") {
        field = field.passthrough();
      } else if (spec.additionalProperties === false && typeof field.strict === "function") {
        field = field.strict();
      }
    } else if (typeof z.record === "function") {
      const valSchema = typeof z.any === "function" ? z.any() : z.string();
      field = z.record(z.string(), valSchema);
    } else if (typeof z.any === "function") {
      field = z.any();
    } else {
      field = z.string();
    }
  } else {
    field = z.string();
  }
  if (includeDescription && spec.description && typeof field.describe === "function") {
    field = field.describe(spec.description);
  }
  return field;
}

export function buildZodArgs(z, parameters) {
  const required = new Set(Array.isArray(parameters?.required) ? parameters.required : []);
  const props = parameters?.properties ?? {};
  const args = {};
  for (const [key, spec] of Object.entries(props)) {
    let field = jsonSchemaToZod(z, spec, { includeDescription: false });
    if (!required.has(key) && typeof field.optional === "function") field = field.optional();
    if (spec?.description && typeof field.describe === "function") field = field.describe(spec.description);
    args[key] = field;
  }
  return args;
}
