// Only callers of the historical installed entry receive the old parser.
// New hosts use the worker directly. Preserve the previous --resume command.
import { runPairingWorker } from "../adapters/hosts/interaction/pairing-worker.js";
export { cancelPairing, pairingStatus, presentPairing, projectReply, resumePairing, reviewMarker }
  from "../adapters/hosts/interaction/pairing-worker.js";
export { cloudInvite } from "../adapters/services/cloud/endpoints.js";
export { resumeApplications, claimTargetMatches } from "../core/onboarding/claim-credential.js";

// Retain the installed pairing.js API without a static cycle through the host.
export async function startPairing(...args) {
  const useCase = await import("../core/onboarding/start-pairing.js");
  return useCase.startPairing(...args);
}

runPairingWorker(import.meta.url);
