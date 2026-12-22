import { sendHttp } from "#everos/http";
// Browser-assisted compatibility for deployments without the current preview.
const startErrors = {
  403: "This service refused the review. Ask its administrator to check authentication and browser access.",
  410: "The invitation is no longer available. If you already joined, use a personal connection code. Otherwise ask for a new invitation.",
  422: "This service could not read the invitation request. Check the invitation and that your plugin is up to date.",
  429: "Too many requests. Wait a minute before opening the invitation again.",
};

export async function preview(config, target, code, fetchImpl, signal) {
  const res = await sendHttp(target + "/api/v3/collab/invites/preview", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: "Bearer " + config.key, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  }, fetchImpl);
  if (res.status === 404 || res.status === 405) return { legacy: true };
  const data = (await res.json())?.data;
  if (!res.ok || typeof data?.require_approval !== "boolean" ||
      (data.project_name != null && typeof data.project_name !== "string")) throw Error();
  return data;
}

function hostedReview(target) {
  return async (action, body) => {
    const res = await sendHttp(target + "/plugins/join" + "/" + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", "X-EverOS-Review": "2" }, body: JSON.stringify(body),
    });
    if (action === "start" && [404, 405].includes(res.status)) return null;
    if (!res.ok) throw Object.assign(Error(), { status: res.status });
    const result = (await res.json())?.data;
    if (!result?.status) throw Error();
    return result;
  };
}

const reviewConsumed = error => error.status === 409;
const retryableReview = error => !error.status || [408, 429].includes(error.status) || error.status >= 500;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Keep the proof in the transport closure. This exchange covers only the
// active personal confirmation page, never a pending administrator decision.
export async function openHostedReview({ target, invitation, challenge, verifier }, assistant) {
  const post = hostedReview(target);
  let start;
  try {
    start = await post("start", { challenge, invitation, assistant });
  } catch (error) {
    return { failure: startErrors[error.status] ??
      "Could not reach the review service. Check the address and your network or VPN, then try again." };
  }
  if (!start) return { legacy: true };
  if (start.status !== "waiting") throw Error();

  async function finish(status) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await post("finish", { verifier, status });
        return;
      } catch (error) {
        if (!retryableReview(error) || attempt === 2) return;
        await wait(1500 * (attempt + 1));
      }
    }
  }

  async function readDecision(active) {
    let delay = 1500;
    while (active()) {
      await wait(delay);
      if (!active()) return;
      let choice;
      try {
        choice = await post("claim", { verifier });
      } catch (error) {
        if (reviewConsumed(error)) return finish("failed");
        if (!retryableReview(error)) return;
        delay = Math.min(delay * 2, 12000);
        continue;
      }
      delay = 1500;
      if (choice.status === "waiting") continue;
      if (choice.status === "cancelled") return;
      if (choice.status !== "submitting" || (typeof choice.outside_projects !== "boolean" &&
          !(typeof choice.device_code === "string" && typeof choice.apply_invitation === "boolean"))) return finish("failed");
      return choice;
    }
  }

  return { url: target + "/plugins/join#pair=" + assistant + "." + challenge, readDecision, finish };
}
