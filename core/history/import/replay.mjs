// A registered source supplies format and identity facts. It never receives
// the client or chooses the destination, replay or closure policy.
import { engineSessionIdFor } from "#everos/session-store";
import { readControl, writeControl } from "#everos/history-fields";
import { lockPersonal } from "../../memory/session.js";
import { syncHistory } from "../sync-history.js";

export function bindHistory(source, client, id, config, signal, generation) {
  const retained = source.preserveEngineSession
    ? config.engineSessionId ?? engineSessionIdFor(config.dataDir, id) : undefined;
  return lockPersonal(client, id, config, signal, generation, null, retained);
}

export function replayHistory(source, client, id, input, options, signal, generation, lastSequence) {
  const { sourceHost, commandPrefix, sessionControls } = source;
  let { transcript } = source;
  let retainedPersonalId = options.retainedPersonalId;
  if (source.preserveEngineSession) {
    // Retain the original message IDs across session rotation and upgrades.
    const engineSessionId = engineSessionIdFor(options.config.dataDir, id);
    if (lastSequence === null) retainedPersonalId = engineSessionId;
    const { aliases } = readControl(options);
    transcript = {
      scanToTaggedMessages: (scan, fields) => source.transcript.scanToTaggedMessages(scan, {
        ...fields, engineSessionId, ...writeControl({ aliases }),
      }),
    };
  }
  return syncHistory(client, id, input, {
    ...options, sourceHost, transcript, commandPrefix, sessionControls, retainedPersonalId,
  }, signal, generation, lastSequence);
}
