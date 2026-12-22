import { approvalReceipt, storedReceipt } from "./approval-binding.js";
import { readPairing, savePrivate } from "../infra/application-store.js";

// Keep the original on-disk shape for older callers and workers. The host
// only handles the selected server and never has to interpret old aliases.
function requestState(state) {
  if (!state?.verifier || !Object.hasOwn(state, "gateway")) return state;
  const { gateway, ...fields } = state;
  if (Object.hasOwn(fields, "server") && fields.server !== gateway) throw Error("Conflicting request targets");
  return { ...fields, server: gateway };
}

export function loadPairing(file) {
  return approvalReceipt(requestState(readPairing(file)));
}

export function savePairing(file, state) {
  state = storedReceipt(state);
  if (!state.verifier) return savePrivate(file, state);
  const { server, ...fields } = requestState(state);
  if (!server) throw Error("Missing request target");
  savePrivate(file, { ...fields, gateway: server });
}
