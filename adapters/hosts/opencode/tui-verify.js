import { parentPort, workerData } from "node:worker_threads";
import { loadConfig } from "#everos/configuration";
import { mutateState, readStateDetail } from "#everos/session-store";
import { handoffSessionActive, handoffPrompt, handoffSelection, verifiedHandoff } from "../../../core/tools/notice.js";

async function verify({ source, before, id, reserve }) {
  const config = loadConfig(process.env, { readOnly: true });
  const detail = readStateDetail(config.dataDir, source.id);
  const receipt = detail.state?.handoffReceipt;
  if (!detail.ok || !receipt || !handoffSessionActive(detail.state, config, receipt.project)) return null;
  if (!before) return receipt;
  if (!handoffSelection(before, receipt, id)) return null;
  const target = await verifiedHandoff({ session_id: source.id, cwd: source.directory }, config, before, id);
  if (!target) return null;
  if (reserve) {
    // Two terminals may be showing the same source session.
    const at = Date.now();
    const reservation = mutateState(config.dataDir, source.id, state => {
      const current = state.handoffReceipt;
      if (!handoffSessionActive(state, config, target.project) ||
          !handoffSelection(before, current, id) ||
          (current.launch?.task === id && at - current.launch.at < 90000)) return null;
      return { ...state, handoffReceipt: { ...current, launch: { task: id, at } } };
    });
    if (!reservation.written || config.isCurrent?.() === false) return null;
  }
  return handoffPrompt(target);
}

if (parentPort && workerData) {
  verify(workerData).then(value => parentPort.postMessage(value), () => parentPort.postMessage(null));
}
