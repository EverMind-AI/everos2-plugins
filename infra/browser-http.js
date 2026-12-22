// Browser requests never send cookies or follow redirects to another server.
function sendBrowserHttp(path, options) {
  return fetch(path, { ...options, redirect:"error", credentials:"omit", cache:"no-store" });
}
