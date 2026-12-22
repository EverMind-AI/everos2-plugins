import { records as read, saveRecords as save, savePrivate as write } from "../infra/application-store.js";
import { approvalReceipt, storedReceipt } from "./approval-binding.js";

export { discardApplications, pairingPath, removePairing } from "../infra/application-store.js";

export function records(config) {
  return read(config).map(approvalReceipt);
}

export function saveRecords(config, rows) {
  save(config, rows.map(storedReceipt));
}

export function savePrivate(file, state) {
  write(file, Array.isArray(state) ? state.map(storedReceipt) : storedReceipt(state));
}
