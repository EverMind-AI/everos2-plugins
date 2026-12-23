// The personal plugin is synchronized between devices. A machine without
// the local installer must neither capture messages nor interrupt the agent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const hook = path.join(os.homedir(), ".local/share/everos2/doubaowork-desktop/hook.mjs");
if (fs.existsSync(hook)) await import(pathToFileURL(hook).href);
