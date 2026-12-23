// Only callers of the historical installed entry receive the old parser.
// New hosts use the worker directly. Preserve the previous --resume command.
import { runPairingWorker } from "./pairing-worker.js";
export { cancelPairing, pairingStatus, presentPairing, projectReply, resumePairing, reviewMarker }
  from "./pairing-worker.js";
export { cloudInvite } from "./endpoints.js";
export { resumeApplications, claimTargetMatches } from "./claim-credential.js";

// Retain the installed pairing.js API without a static cycle through the host.
export async function startPairing(...args) {
  const useCase = await import("./start-pairing.js");
  return useCase.startPairing(...args);
}

runPairingWorker(import.meta.url);
