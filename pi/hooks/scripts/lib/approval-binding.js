// The core copies a receipt while checking progress. Only the protocol and
// storage adapters should see or interpret its version-specific fields.
// A binding lives for one read/update. The original fields, never the token,
// are persisted for other assistants and old installations.
const markers = ["paired", "deployment", "provider"];
const bindings = new WeakMap();

export function approvalReceipt(record) {
  if (!record) return record;
  if (Object.hasOwn(record, "approvalBinding")) throw Error("Invalid saved approval binding.");
  const fields = markers.filter(key => Object.hasOwn(record, key));
  if (!fields.length) return record;
  const copy = { ...record };
  const token = Object.freeze(Object.create(null));
  bindings.set(token, Object.fromEntries(fields.map(key => [key, record[key]])));
  for (const key of fields) delete copy[key];
  return { ...copy, approvalBinding: token };
}

export function storedReceipt(record) {
  if (!record || !Object.hasOwn(record, "approvalBinding")) return record;
  const { approvalBinding, ...rest } = record;
  const fields = bindings.get(approvalBinding);
  if (!fields || markers.some(key => Object.hasOwn(rest, key))) throw Error("Conflicting approval binding.");
  return { ...rest, ...fields };
}
