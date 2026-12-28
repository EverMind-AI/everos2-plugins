// Personal choices travel through a host control or a one-use loopback page.
// A page can apply only its closed-over plan. It cannot submit tool arguments.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { serveReview } from "#everos/loopback";
import { AGENT_NAME } from "../../../ports/constants.js";
import { openReview } from "../common/web-login.js";

const page = "/plugins/workspace";
const effects = {
  discover_local: ["Find repositories in this folder without linking them", "只查找该目录下的仓库，不建立关联"],
  link_local: ["Link selected locations for new chats on this device", "仅在本机关联所选位置，新对话按项目设置使用记忆"],
  unlink_local: ["Remove selected local links only", "仅解除本机关联，保留团队设置和已有对话"],
  init: ["Set up the project, location, tools and memory sources", "设置项目、目录、工具与记忆来源"],
  create: ["Create a paused source", "创建暂停的来源"],
  pause: ["Pause this source", "暂停此来源"],
  select: ["Add this selection", "添加此范围"],
  preview: ["Read the external source without importing it", "读取外部来源，不导入"],
  sync: ["Import this source for project members", "将此来源导入项目供成员使用"],
};

function question({ target, action, plan, zh }) {
  const label = effects[action][zh ? 1 : 0];
  const summary = JSON.stringify(plan, null, 2);
  return {
    label,
    question: [label, target, summary].join("\n"),
    choices: zh ? ["确认执行", "取消"] : ["Apply this change", "Cancel"],
  };
}

export async function askWorkspace(ask, details) {
  if (!ask) return "unavailable";
  const choice = await ask(question(details));
  if (choice === "browser") return "unavailable";
  if (choice === 0) return "accept";
  if (choice === 1 || choice === "cancel") return "cancel";
  return ["busy", "timed_out"].includes(choice) ? choice : "unanswered";
}

const activePages = new Map();

export async function reviewWorkspace(details, current, apply, env) {
  const failure = {
    ok: false,
    text: JSON.stringify({
      status: "unavailable",
      message: "Private confirmation unavailable. Nothing changed.",
    }),
  };
  if (!current()) return failure;
  const challenge = randomBytes(32).toString("hex");
  const info = question(details);
  const id = info.question;
  const deadline = Date.now() + 120000;
  let html;
  try {
    html = readFileSync(new URL("../../../workspace.html", import.meta.url));
  } catch {
    return failure;
  }
  activePages.set(id, challenge);
  const clear = () => {
    if (activePages.get(id) === challenge) activePages.delete(id);
  };
  const isActive = () => {
    try {
      return activePages.get(id) === challenge && Date.now() < deadline && current();
    } catch {
      return false;
    }
  };
  return new Promise((resolve) => {
    serveReview({
      page,
      info,
      html,
      challenge,
      isActive,
      clear,
      background: true,
      valid: (body) => Object.keys(body).length === 2 && typeof body.accept === "boolean",
      present(origin) {
        if (!isActive()) return resolve(failure);
        const url = origin + page + "#pair=" + AGENT_NAME + "." + challenge;
        void Promise.resolve(openReview({ ok: true, pending: true, reviewUrl: url }, env)).catch(() => {});
        resolve({
          ok: true,
          text: JSON.stringify({
            status: "awaiting_confirmation",
            submitted: false,
            message:
              "Only the person can apply this plan. Open the private link once if necessary. Do not repeat it, click Apply, retry, or claim success. It expires in two minutes.",
            review_url: url,
          }),
        });
      },
      async submit(body) {
        if (!body.accept) return { status: "cancelled" };
        if (!isActive()) return { status: "changed" };
        try {
          return { status: (await apply()).ok ? "applied" : "unverified" };
        } catch {
          return { status: "unverified" };
        }
      },
    }).catch(() => {
      clear();
      resolve(failure);
    });
  });
}

// Keep the MCP call pending for a single private choice. The caller still
// owns identity, preview and permission checks after the person answers.
export async function reviewProjectChoice({ question, label, choices }, signal, open = openReview) {
  if (signal.aborted || choices?.length !== 2) return "unanswered";
  const challenge = randomBytes(32).toString("hex");
  let answer;
  try {
    await serveReview({
      page, info: { question, label, choices }, challenge,
      html: readFileSync(new URL("../../../workspace.html", import.meta.url)),
      isActive: () => !signal.aborted && answer === undefined,
      clear() {},
      valid: body => Object.keys(body).length === 2 && typeof body.accept === "boolean",
      async present(origin) {
        const reviewUrl = origin + page + "#pair=" + AGENT_NAME + "." + challenge;
        try {
          if (!await open({ ok: true, pending: true, reviewUrl }, process.env, true)) {
            // No browser was launched. The existing workspace link or native
            // history dialog is still available. Never retry a dismissal.
            answer ??= "browser";
          }
        } catch { answer ??= "unanswered"; }
      },
      async submit({ accept }) {
        answer = accept ? 0 : 1;
        return { status: accept ? "applied" : "cancelled" };
      },
    });
  } catch { return "unanswered"; }
  return signal.aborted ? "unanswered" : answer ?? "unanswered";
}
