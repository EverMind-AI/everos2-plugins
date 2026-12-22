import { assistants } from "./plugin-registry.mjs";

// Format instructions at build time. Installation never reads another host.
export function renderSkill(host, name, text) {
  const options = assistants[host];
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
