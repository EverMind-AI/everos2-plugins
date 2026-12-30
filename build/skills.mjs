import fs from "node:fs";
import { assistants } from "./plugin-registry.mjs";

// Format instructions at build time. Installation never reads another host.
export function renderSkill(host, name, text) {
  const options = assistants[host];
  if (name === "project-memory") {
    if (text.match(/^\{\{memory_use\}\}$/gm)?.length !== 1) throw Error("Missing or duplicate memory attribution instructions");
    // Installed skill files are static. Locale selection belongs to the running host.
    text = text.replace("{{memory_use}}",
      "Follow the memory feedback guidance from this session or the memory read tool. " +
      "If past context helps, mention EverOS once beside the affected step and show what it helped you do. Respect the user's language and format.");
  }
  if (name === "everos-manage") {
    if (text.match(/^\{\{onboarding\}\}$/gm)?.length !== 1) throw Error("Missing or duplicate onboarding instructions");
    const guide = new URL("../adapters/hosts/common/onboarding.md", import.meta.url);
    text = text.replace("{{onboarding}}", () => fs.readFileSync(guide, "utf8").trimEnd());
  }
  if (options.managed && name === "everos-manage") {
    text = text.replace(/^  - Host entry syntax: .*$/m, "  - Host entry syntax: `everos <cmd>` (for example, `everos status`).");
  }
  if (name === "import-history") {
    text = text.replaceAll("{{host}}", host).replace("{{upload}}", options.foregroundHistory
      ? "Run start and resume in the foreground. Report upload counts and extraction separately. " +
        "If the command times out, check status. Resume only when asked, using the same batch ID."
      : "Report the selected session count. Upload continues in a local background worker; " +
        "check status on request. Do not claim that extraction is complete.");
  }
  if (options.personalZip) {
    const title = {
      "everos-manage": "Manage EverOS", "project-memory": "EverOS project memory",
      handoff: "EverOS handoff", "import-history": "Import supported history",
    }[name];
    text = text.replace(/^description: (.+)$/m, (_, description) => [
      "description: " + JSON.stringify(description), "metadata:", "  display_name: " + title,
      "  display_description: " + JSON.stringify(description.slice(0, 900)),
    ].join("\n"));
    if (name === "project-memory") text += "\nUse a verified EverOS project ID, never a Doubao project number. For original wording, use memory_search with the confirmed project_id, track=work, types=[\"message\"] and a short distinctive identifier. Verify the original via read.\n";
    if (name === "everos-manage") text = text.replace(/^  - `sync .*$/m, "")
      .replace("pause or resume automatic recall and capture", "pause or resume automatic capture")
      .replace("disable project/team tools", "avoid project/team tools");
  }
  if (options.bilingualSkills) {
    const [title, hint] = {
      "everos-manage": ["Manage EverOS", "Check my connection and explain the recording scope."],
      handoff: ["EverOS handoff", "Show my incoming handoffs without claiming a task."],
      "project-memory": ["EverOS project memory", "Summarize the project decisions and cite the sources."],
      "import-history": ["Review EverOS history", "Preview supported sessions from the past two days without uploading."],
    }[name];
    text = text.replace(/^description: (.*)$/m, (_, description) => [
      "name_en: " + title, "description: " + JSON.stringify(description),
      "description_en: " + JSON.stringify(description), "argument-hint: " + hint,
      "argument-hint-en: " + hint, "user-invocable: true",
    ].join("\n"));
  }
  return text;
}
