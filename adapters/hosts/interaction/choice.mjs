/** Trusted host interaction. Never interpret a model argument or piped stdin as a person's choice. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { useChinese } from "../../../core/connection/connection-summary.js";

const run = promisify(execFile);

// Only fixed programs are executed. Project names and counts are plain data,
// never executable source. No credentials are inherited by the dialog.
export async function nativeChoice({ question, choices }) {
  const [accept, cancel] = choices;
  const options = { timeout: 90000, windowsHide: true, env: Object.fromEntries(
    ["HOME", "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
      "SystemRoot", "TEMP", "TMP", "LANG"].filter(k => process.env[k]).map(k => [k, process.env[k]])) };
  try {
    if (process.platform === "darwin") {
      const program = [
        "on run argv",
        "set response to display dialog (item 1 of argv) with title \"EverOS\" buttons {item 3 of argv, item 2 of argv} default button 1 giving up after 80",
        "if (gave up of response) then return \"timed_out\"",
        "if (button returned of response) is (item 2 of argv) then return \"accept\"",
        "return \"cancel\"",
        "end run",
      ].join("\n");
      const { stdout } = await run("/usr/bin/osascript", ["-e", program, question, accept, cancel], options);
      const reply = stdout.trim();
      return reply === "accept" ? 0 : ["timed_out", "cancel"].includes(reply) ? reply : "unanswered";
    }
    if (process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      await run("/usr/bin/zenity", ["--question", "--title=EverOS", "--no-markup", "--default-cancel", "--timeout=80",
        "--ok-label=" + accept, "--cancel-label=" + cancel, "--text=" + question], options);
      return 0;
    }
    if (process.platform === "win32" && process.env.SystemRoot) {
      const prompt = "Add-Type -AssemblyName System.Windows.Forms\n" +
        "[System.Windows.Forms.MessageBox]::Show($env:EVEROS_QUESTION,'EverOS','YesNo','Question','Button2')";
      options.env.EVEROS_QUESTION = question;
      const { stdout } = await run(process.env.SystemRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", prompt], options);
      return stdout.trim() === "Yes" ? 0 : stdout.trim() === "No" ? "cancel" : "unanswered";
    }
  } catch (error) {
    if (error.killed || (process.platform === "linux" && error.code === 5)) return "timed_out";
    if (error.code === 1) return "unanswered";
  }
  return "unavailable";
}

export async function askPerson(ask, prompt) {
  let choice = ask ? await ask(prompt) : "browser";
  if (choice === "browser") choice = await nativeChoice(prompt);
  if (choice === "busy") throw new Error("Another choice is open. Finish that choice before continuing.");
  if (choice === "timed_out") throw new Error("The time to choose expired. No change was made.");
  if (choice === "unavailable") throw new Error("A private confirmation is unavailable here. Skip history for now or try from your local assistant.");
  if (choice === "unanswered") throw new Error("No choice was confirmed. Nothing changed.");
  return choice === 0;
}

export function reviewQuestion(context, info, days) {
  const zh = useChinese(context.config);
  const name = info.name;
  return zh ? {
    question: `要为「${name}」找回最近 ${days} 天的项目对话吗？\n本机先通过各编程助手最近 30 天的会话索引、日志头和时间找目录，不扫全盘。助手可能看到候选目录简称和数量。筛选时模型可能在云端处理项目简介、README 摘要、标题和过滤后的短片段。上传需要单独确认。`,
    label:"筛选历史对话", choices:["筛选历史对话","暂时不用"],
  } : {
    question: `Pick up earlier work on ${name} from the last ${days} days?\nUse 30 days of local coding assistant indexes, log headers and timestamps to find folders. No disk crawl. The assistant may see folder labels and counts. Its model may process project context, README summaries, titles and short filtered excerpts off device. Import requires separate confirmation.`,
    label:"Review recent conversations", choices:["Find conversations","Skip for now"],
  };
}

// Include every selected row. Compact consecutive numbers without hiding gaps.
function selectedRows(prepared, selected) {
  const keys = new Set(selected.map(item => item.source_key));
  const ranges = new Map();
  prepared.entries.forEach(({ host, source_key }, index) => {
    if (!keys.has(source_key)) return;
    if (!ranges.has(host)) ranges.set(host, []);
    const rows = ranges.get(host);
    if (rows.at(-1)?.end === index) rows.at(-1).end++;
    else rows.push({ start: index + 1, end: index + 1 });
  });
  return [...ranges].map(([host, rows]) => host + " " +
    rows.map(({ start, end }) => start === end ? "#" + start : "#" + start + "-" + end).join(", ")).join("\n");
}

export function importQuestion(context, prepared, selected) {
  const zh = useChinese(context.config);
  const count = selected.length;
  const roots=prepared.invitation.roots;
  const summary = selectedRows(prepared, selected)+(roots ? "\n"+roots
    .filter((_,i)=>selected.some(e=>e.root_numbers.includes(i+1))).map(r=>r.dir).join("\n") : "");
  const project = [prepared.invitation.space, prepared.invitation.name].filter(Boolean).join(" / ");
  const messages = selected.reduce((sum, item) => sum + item.messages_total, 0);
  return zh ? {
    question: `\u5c06\u9009\u4e2d\u7684 ${count} \u6bb5\u5bf9\u8bdd\uff08\u5171 ${messages} \u6761\u6d88\u606f\uff09\u5bfc\u5165\u300c${project}\u300d\u5417\uff1f\n${summary}\n\u4f1a\u4e0a\u4f20\u9884\u89c8\u65f6\u7684\u5b8c\u6574\u5bf9\u8bdd\uff0c\u53ef\u80fd\u5305\u542b\u66f4\u65e9\u7684\u6d88\u606f\u548c\u5bf9\u8bdd\u4e2d\u7684\u672c\u673a\u8def\u5f84\u3002\u9879\u76ee\u6210\u5458\u4e0d\u80fd\u4ec5\u51ed\u6210\u5458\u8eab\u4efd\u67e5\u770b\u5bf9\u8bdd\u539f\u6587\uff0c\u7b26\u5408\u5171\u4eab\u6761\u4ef6\u7684\u5185\u5bb9\u53ef\u80fd\u7528\u4e8e\u9879\u76ee\u534f\u4f5c\u3002`,
    label: "\u5bfc\u5165\u5386\u53f2\u5bf9\u8bdd", choices: [`\u786e\u8ba4\u5bfc\u5165\u8fd9 ${count} \u6bb5`, "\u6682\u65f6\u4e0d\u7528"],
  } : {
    question: `Import ${count} selected conversations (${messages} messages) into ${project}?\n${summary}\nThis uploads whole conversations as previewed, including earlier messages and any paths in the text. Membership alone does not grant access to transcripts. Eligible knowledge may be shared with the project.`,
    label: "Import history", choices: ["Confirm import", "Skip for now"],
  };
}
