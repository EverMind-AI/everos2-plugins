// Pure selection and write rules, also usable by the synchronous desktop
// configuration reader. No filesystem, environment lookup or key delivery.
function selectedProfile({ independent, explicit, override, bound, defaultName }) {
  if (independent) return null;
  return explicit || (!override && bound) || defaultName || "default";
}

function writePlan({ previous, url, key, subject, spaceId, assistant, explicit,
  recover, legacy, independent, defaultName }) {
  const changed = previous && (previous.key !== key || previous.url !== url ||
    (previous.subject && subject && subject !== previous.subject) ||
    (previous.space_id && spaceId && previous.space_id !== spaceId));
  const replacing = recover && !legacy && !independent && previous && previous.url.replace(/\/+$/, "") === url &&
    subject && previous.subject === subject && (previous.space_id ?? null) === (spaceId ?? null);
  // Never replace a shared identity on incomplete proof. Save it inactive
  // until its owner explicitly selects it.
  if (recover && !replacing && previous && changed) return { action: "inactive" };
  if (changed && explicit && !replacing && assistant) {
    throw new Error("EVEROS_PROFILE pins a different identity. Keep it or unset it before selecting another connection.");
  }
  if (legacy || independent || (assistant && changed && !replacing)) {
    if (!assistant) throw new Error("Missing assistant.");
    return { action: "assistant", changed, replacing };
  }
  const promote = (!previous && !defaultName) || (!explicit && !assistant && !replacing);
  return { action: promote ? "default" : "update", changed, replacing };
}

module.exports = { selectedProfile, writePlan };
