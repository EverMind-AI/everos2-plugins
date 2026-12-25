import { EverosError } from "./everos.js";

// Existing clients also throw plain errors with a numeric status.
const failures = new Map([
  [401, "unauthenticated"], [403, "forbidden"], [404, "missing"],
  [409, "conflict"], [410, "gone"], [422, "invalid"], [429, "limited"],
]);
const reasons = new Map([
  ["pending_approval", "pending_approval"], ["CONNECTION_CHANGED", "changed"],
  ["DESTINATION_CHANGED", "destination_changed"], ["REPLACED_SESSION", "replaced"],
]);
export const serviceFailure = error => reasons.get(error?.code) ?? failures.get(error?.status);

// Only a structured service rejection or a switch before transmission
// confirms that a write failed. A proxy timeout may follow a successful write.
export function writeRejected(error) {
  const status = error?.status;
  const rejected = Number.isInteger(status) && status >= 400 &&
    status !== 502 && status !== 504 && Boolean(error?.code);
  return rejected || (error?.code === "CONNECTION_CHANGED" && !error?.afterSend);
}

// Keep the old numeric field for clients that display it. Only this adapter
// translates wire errors; core callers branch on the normalized outcome.
export function workspaceFailure(error) {
  const reason = serviceFailure(error);
  const waiting = reason === "pending_approval";
  return {
    connection: waiting ? "pending_approval" : reason === "unauthenticated" ? "rejected" : "unverified",
    fields: {
      ...(Number.isInteger(error?.status) && { status: error.status }),
      message: waiting ? "Waiting for administrator approval. Check status later." : errorHint(error?.status),
    },
  };
}

// Preserve the exceptions seen by older hosts without making the core name
// protocol codes. Unknown inputs retain their original public code.
const publicCodes = new Map([...reasons].map(([code, reason]) => [reason, code]));
publicCodes.set("automatic_memory_off", "AUTOMATIC_MEMORY_OFF");
export const sessionConflict = (reason, message) => new EverosError(409, publicCodes.get(reason) ?? reason, message);
export const recordingDenied = (reason, message) => new EverosError(403, publicCodes.get(reason) ?? reason, message);

export function errorHint(status) {
  switch (status) {
    case 401: return "The saved credential was rejected. Verify the target and reconnect. No credentials were replaced.";
    case 403: return "Access denied. Check project and anchor permissions with the administrator.";
    case 404: return "Target unavailable. Check this connection, permissions and server version.";
    case 409: return "Conflict. Read the current state again before retrying.";
    case 429: return "Rate or usage limit reached. Review limits before retrying.";
    default: return status ? "Request failed. Check project settings and source authorization." : "Unable to verify. Check the service connection.";
  }
}
