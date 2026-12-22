// Existing devices persist these keys in approved manifests. Keep their wire
// format stable across upgrades and rollbacks. Other readers omit both.
export function readControl(record) {
  return { controlStamp: record.hermesControlStamp, aliases: record.hermesAliases };
}

export function writeControl({ controlStamp, aliases }) {
  return {
    ...(controlStamp != null ? { hermesControlStamp: controlStamp } : {}),
    ...(aliases ? { hermesAliases: aliases } : {}),
  };
}
