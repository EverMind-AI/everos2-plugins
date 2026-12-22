/**
 * One send per call. Protocol adapters supply method, payload and cancellation.
 * A legacy transport may be injected by the installation or history importer.
 * Expose redirects for protocols that inspect them. Never follow with a key.
 */
export function sendHttp(url, options, transport = globalThis.fetch) {
  const redirect = options.redirect === "manual" ? "manual" : "error";
  return transport(url, { ...options, redirect });
}
