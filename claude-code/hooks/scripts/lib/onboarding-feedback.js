import { ONBOARDING_TEXT } from "./feedback-text.js";

export const onboardingView = {
  type: "string", enum: ["onboarding"],
  description: "Use onboarding throughout setup and recovery, including preflight. Give only the current message in the chat language. Keep private actions, checks and IDs out of replies. Omit for diagnostics.",
};

const say = (key, zh) => (Object.hasOwn(ONBOARDING_TEXT, key)
  ? ONBOARDING_TEXT[key] : ONBOARDING_TEXT.unverified)[zh ? 1 : 0];

// Only the trusted service binding can supply a console. No invitation, query,
// proof, or user-provided return address belongs in this view.
function recovery(stage, web, zh, confirmation) {
  // Do not expose a restart action alongside the question. A broken link is
  // not evidence that the original request was never submitted.
  if (confirmation === "clicked") return { message: say("unverified", zh) };
  if (confirmation !== "not_clicked") return {
    message: say("confirmation_timeout", zh),
    instruction: "Ask only this question. Wait for their answer before checking status with confirmation. Never repeat the old link.",
  };
  const label = zh ? "EverOS 控制台" : "the EverOS console";
  const clean = typeof web === "string" && /^https?:\/\/[^\s?#@()\[\]\\]+$/i.test(web);
  const fresh = say("fresh", zh).replace(label, clean ? "[" + label + "](" + web + ")" : label);
  return { message: (stage === "confirmation_expired" ? say(stage, zh) + " " : "") + fresh };
}

// Project the completed decision, never run an effect or re-evaluate access.
// Keep setup evidence for tool use, including exact project and subject checks.
export function statusFeedback(result, zh, projectId, confirmation) {
  const { automation, version, requested_project, welcome, personal, setup, progress } = result;
  const loaded = automation?.loaded_version ?? version;
  const output = loaded ? { automation: { loaded_version: loaded, disk_version: automation?.disk_version, installation: automation?.installation } } : {};
  const original = progress?.find(row => row.status !== "joined");
  const state = original ? {connection: original.status} : result.pairing ?? result;
  const { connection = "unverified", stage } = state;
  output.connection = connection;
  if (stage) output.stage = stage;
  if (stage && !Object.hasOwn(ONBOARDING_TEXT, stage)) return {connection:"unverified", message:say("unverified", zh)};
  if (original) return { ...output, message: result.application_notice || say(connection, zh) };
  if (stage === "confirmation_timeout" || stage === "confirmation_expired") {
    return { ...output, ...recovery(stage, state.console_url, zh, confirmation) };
  }
  if (connection !== "verified" || result.pairing) {
    return { ...output, message: say(stage ?? connection, zh) };
  }
  if (projectId && !requested_project && !welcome) return { ...output, message: say("unknown_project", zh) };
  const reply = { ...output, message: result.message || say("verified", zh) };
  if (requested_project) {
    Object.assign(reply, {requested_project, server:result.server, space_id:result.space_id, subject_id:result.subject_id});
    if (requested_project.access === "viewer") reply.message += " " + say("readonly", zh);
  }
  if (welcome) reply.welcome = welcome;
  if (setup) reply.setup = setup;
  if (personal?.excerpts?.length) reply.personal = personal;
  return reply;
}

// Navigation is short lived and scoped to the current invocation. Only the
// local action may be shown in chat. Never copy the private pairing URL.
export function confirmationFeedback({ action, opened, system, check, zh }) {
  const message = say("awaiting_confirmation", zh);
  const link = action ? "[" + say("confirm", zh) + "](" + action + ")" : undefined;
  const unavailable = !opened && !link;
  return JSON.stringify({
    message: unavailable ? say("no_action", zh) : message,
    compare: !unavailable && check ? say("compare", zh) + " " + check : undefined,
    fallback: link,
    action: opened ? "Already requested. Do not open twice."
      : system || unavailable ? "No launch. Do not retry."
      : "Open fallback once in the visible in-app browser. If unavailable try a private default-browser action.",
    then: "Check everos_status with view=onboarding once. Use purpose=continue if opened, otherwise status. If still pending, give the message and comparison. Include the clickable fallback here if opening failed. Never run or log it.",
  });
}

export function joinFeedback(result, args, zh) {
  const {data, welcome, setup, personal, restriction} = result;
  if (result.presentation) return result.presentation;
  if (result.issue) return JSON.stringify(recovery(result.issue, result.console_url, zh));
  if (args.action === "inspect" || args.code === "connections" || result.reviewUrl ||
      data?.status === "choose_target" || result.switchRequired) return result.message;
  if (data?.status === "joined" && result.ok) {
    const message = args.action === "join_only" ? say("joined", zh) :
      [say("verified", zh), data.access === "viewer" && say("readonly", zh), restriction].filter(Boolean).join(" ");
    return JSON.stringify({message, welcome, setup, personal:personal?.excerpts?.length ? personal : undefined,
      project_id:data.project_id, access:data.access, space_id:data.space_id,
      action: args.action !== "join_only" && !welcome ? "Check everos_status with view=onboarding and purpose=continue once for current memory scope before replying." : undefined});
  }
  if (data?.status === "identity_required" && data.server) return result.message;
  if (data?.status === "web_only" && !data.browser_requested) return result.message;
  const outcome = data?.status ?? result.reason;
  if (outcome === "verified" || (!result.ok && outcome === "joined")) return say("unverified", zh);
  return say(outcome, zh);
}
