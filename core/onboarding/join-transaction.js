// Only the exchange and local writes are serialized. Bind each write to
// the same connection, target revision and review that authorized it.
import { loadConfig } from "#everos/configuration";
import { withJoinLock, withSubmission } from "#everos/profiles";
import { selectTarget, targetUnchanged } from "#everos/target";
import { connectionDecision } from "../connection/connection-policy.js";
import { digest } from "./pending-join.js";

// A local refusal is not a transport failure. A delivery refusal cannot undo
// the exchange that already happened on the service.
export class JoinBlockedError extends Error {
  constructor(reason, { submitted = false } = {}) {
    super("Join blocked");
    this.reason = reason;
    this.submitted = submitted;
  }
}

export function connectionCheck(config, env, target) {
  const selected = selectTarget(config, target, env);
  return () => {
    const now = loadConfig(env, { assistant: config.assistant, independent: config.independent,
      useDefault: config.useDefault, readOnly: true });
    return !now.needsApproval && !now.profileError && now.clientConfig === config.clientConfig &&
      now.globalFile === config.globalFile && now.profileSnapshot === config.profileSnapshot &&
      now.key === config.key && now.url === config.url && now.profile === config.profile &&
      now.subject === config.subject && now.spaceId === config.spaceId &&
      targetUnchanged(now, selected, env, target);
  };
}

export function joinTransaction(config, env, signal, facts) {
  const file = config.globalFile ?? config.clientConfig;
  const target = facts.target;
  const current = connectionCheck(config, env, target);
  const commit = (reviewed, run, options) => withJoinLock(file, signal, () => {
    const plan = connectionDecision({ ...facts, reviewed, current: current() });
    if (plan.action !== "COMMIT" || plan.target !== target) {
      throw new JoinBlockedError(plan.target !== target ? "changed" : plan.reason, options);
    }
    return run();
  });
  // Unidentified submissions to the same service can create two people.
  // Known identities need only deduplicate the identical grant.
  const once = (code, run) => withSubmission(file,
    digest(facts.target + "\n" + (config.key ? code : "")), run);
  return { current, commit, once };
}
