// Only the shipped adapters and locally configured endpoints participate in
// selection. A link can name a target, never grant it another service's powers.
import { createHash } from "node:crypto";
import { cloudSettings, deploymentSettings, redemptionRoute, siteForTarget } from "./cloud/endpoints.js";
import { configured } from "./cloud/gateway-service.js";
import { instance } from "./self-hosted/instance-service.js";

// Optional independent adapters select their own trusted targets. Cloud and
// legacy self-hosted endpoints retain the same route restrictions as before.
const deployments = [configured];
export function deploymentFor(config, target, env) {
  const { gateway, web, disabledTarget } = siteForTarget(target) ?? deploymentSettings(config, env);
  const options = { config, env, target, gateway, web };
  const matches = deployments.map(select => select(options)).filter(Boolean);
  if (matches.length > 1) throw new Error("Ambiguous EverOS service configuration");
  const selected = matches[0] ?? instance();
  const enabled = target !== disabledTarget && Boolean(redemptionRoute(target, gateway, false));
  return { ...selected, enabled };
}

// Bind a choice to the requested address and its trusted local configuration.
// This snapshot crosses a one-use local prompt. It never contains a credential.
export function selectTarget(config, server, env = process.env) {
  const service = deploymentFor(config, server, env);
  const origin = cloudSettings(config, env);
  return {
    server,
    revision: JSON.stringify([service.id, service.enabled, service.web, service.browserLogin,
      service.receiptScope, service.invitationPrefix, origin.gateway, origin.web]),
  };
}

// Only the compatibility API returns the original selector payload. A host
// compares an opaque revision without learning the deployment configuration.
const fingerprint = revision => createHash("sha256").update(revision).digest("hex");

export function targetSnapshot(config, server, env = process.env) {
  const { revision } = selectTarget(config, server, env);
  return { server, revision: fingerprint(revision) };
}

export function targetUnchanged(config, selection, env = process.env, server = selection?.server) {
  if (!server || selection?.server !== server) return false;
  try {
    const { revision } = selectTarget(config, server, env);
    return selection.revision === revision || selection.revision === fingerprint(revision);
  }
  catch { return false; }
}

// Only the selected service can interpret its private resume fields.
export function requestBinding(config, server, env = process.env, connectionRequest = false) {
  if (!server) return null;
  const service = deploymentFor(config, server, env);
  if (connectionRequest && service.enabled && service.id === "instance") {
    return {server, web:server, provider:service.id};
  }
  if (!service.enabled || !service.claims || !service.web) return null;
  return { server, web: service.web,
    ...(service.legacyPaired === true ? {} : { provider: service.id }) };
}

export function verifyBinding(config, marker, env = process.env) {
  const server = marker?.server ?? marker?.gateway;
  if (typeof server !== "string" || !server || (Object.hasOwn(marker, "gateway") && marker.gateway !== server)) return null;
  siteForTarget(server, marker.web);
  const binding = requestBinding(config, server, env, marker.connectionRequest === true);
  if (!binding || marker.provider !== binding.provider || marker.web !== binding.web) return null;
  return binding;
}

// Keep the previous installed registry API for older callers.
export function claimBinding(config, server, env = process.env) {
  const binding = requestBinding(config, server, env);
  if (!binding) return null;
  const { server: gateway, ...fields } = binding;
  return { gateway, ...fields };
}

export function restoreBinding(config, marker, env = process.env) {
  if (!marker?.gateway) return null;
  return verifyBinding(config, marker, env);
}

export function matchesClaim(config, receipt, env = process.env) {
  return Boolean(receipt?.server && verifyBinding(config, receipt, env));
}
