import { deploymentFor } from "./registry.js";
import { isLoopback, normalizeUrl } from "#everos/configuration";
import { serviceFailure } from "./service-errors.js";

// A service can offer a website alone or a command challenge. An unknown
// deployment must not inherit another deployment's approval endpoint.
export function browserAccess(config, assistant, env = process.env) {
  const server = normalizeUrl(config.url);
  if (!server) return { kind: "unavailable" };
  if (!server.startsWith("https://") && !isLoopback(server)) return { kind: "insecure" };
  const service = deploymentFor(config, server, env);
  if (service.browserLogin) return { kind: "website", url: service.web };
  if (!service.browserChallenge) return { kind: "unavailable" };
  const challenge = service.browserChallenge(server, assistant);
  return {
    kind: "challenge", url: challenge.url, local: isLoopback(server),
    async approve(code) {
      if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) return "invalid";
      try {
        const result = await challenge.approve({ ...config, url: server }, code);
        return result?.approved === true ? "approved" : "unverified";
      } catch (error) {
        return serviceFailure(error) ?? "unverified";
      }
    },
  };
}

function reviewFor(config, target) {
  const service = deploymentFor(config, target, process.env);
  if (!service.enabled || !service.review) throw Error("Review unavailable for this service.");
  return service.review;
}

export function openHostedReview(ctx, assistant, config) {
  const service = reviewFor(config, ctx.target);
  if (!ctx.target.startsWith("https://") && !isLoopback(ctx.target)) return { legacy: true };
  return service.openHostedReview(ctx, assistant);
}

export function preview(config, target, code, signal) {
  if (!config.key || config.url !== target) throw Error("Review target changed.");
  return reviewFor(config, target).preview(config, target, code, undefined, signal);
}

export function transportWarning(config) {
  if (!isLoopback(config.url) && !config.url.startsWith("https:")) {
    return (`EverOS at ${config.url} is not on this machine and not HTTPS: the key and this session's transcript cross the network unencrypted.`);
  }
  return null;
}
