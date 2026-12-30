import { validReviewLink } from "#everos/input-format";
/** User commands only. A link is never a credential or an approval. */
import { execFile, spawn } from "node:child_process";
import { isLoopback } from "#everos/configuration";
import { AGENT_NAME, BUILTIN_BROWSER } from "../../../ports/constants.js";

export function openWebsite(url) {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
  const app = process.platform === "darwin" ? "/usr/bin/open" :
    process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? "/usr/bin/xdg-open" : null;
  // Sandboxed and remote hosts may have no browser. Always include the address.
  if (app) execFile(app, [url], { timeout: 2500 }, () => {});
}

// Only a URL constructed by the local review/pairing code can reach this
// path. Do not parse messages for links. A pasted invitation stays private
// even when the host intercepts it before the model can request navigation.
export function openReview(result, env = process.env, localPrompt = false, systemFallback = false) {
  const url = result?.reviewUrl;
  if (!result?.ok || !result.pending || !url || (BUILTIN_BROWSER && !localPrompt && !systemFallback) ||
      env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.CI || env.CODESPACES ||
      env.CLAUDE_CODE_REMOTE || env.NODE_TEST_CONTEXT ||
      env.EVEROS_NO_BROWSER === "1") return false;
  let dest;
  try { dest = new URL(url); } catch { return false; }
  // A blocked host form cannot deliver a link to an in-app browser.
  if (localPrompt && (!isLoopback(url) || dest.pathname !== "/plugins/workspace")) return false;
  if (dest.username || dest.password || dest.search || (dest.protocol !== "https:" && !isLoopback(url)) ||
      !/^https?:$/.test(dest.protocol)) return false;
  if (!validReviewLink(dest, result.data?.status === "web_only", AGENT_NAME, isLoopback(url))) return false;

  // Send the private URL over stdin to a fixed local OS API. Never put
  // pairing data in shell text, process arguments or a temporary file.
  let app, args;
  if (process.platform === "darwin" && env.USER) {
    app = "/usr/bin/osascript";
    args = ["-l", "JavaScript", "-e",
      'ObjC.import("AppKit"); const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;' +
      'const address = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);' +
      'if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(address))) throw Error();'];
  } else if (process.platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    app = "/usr/bin/python3";
    args = ["-I", "-c", "import sys\nfrom gi.repository import Gio\nGio.AppInfo.launch_default_for_uri(sys.stdin.read(), None)"];
  } else if (process.platform === "win32" && env.SystemRoot && env.SESSIONNAME === "Console") {
    app = env.SystemRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd())"];
  } else return false;
  return new Promise(resolve => {
    try {
      const child = spawn(app, args, { stdio: ["pipe", "ignore", "ignore"], timeout: 2500, windowsHide: true });
      child.on("error", () => resolve(false));
      child.stdin.on("error", () => resolve(false));
      child.on("close", code => resolve(code === 0));
      child.stdin.end(url);
    } catch { resolve(false); }
  });
}

// Historical entry point for callers loading web-login.js directly.
export async function webLogin(...args) {
  const useCase = await import("../../../core/onboarding/browser-login.js");
  return useCase.webLogin(...args);
}
