// A read-only check of the invited project's own links. This never opens a
// session, searches the disk for other checkouts or selects a destination.
import { isAbsolute } from "node:path";
import { createClient, deadline } from "#everos/memory-client";
import { connectionKey, readStateDetail } from "#everos/session-store";
import { memoryPolicy, verifiedProjects } from "../connection/connection-policy.js";
import { sessionBinding } from "../memory/session-policy.js";
import { classify, linkSnapshot, projectLocations } from "../project/local-links.js";
import { sessionOrigin } from "./pending-join.js";

function conversation(config, sessionId, projectId) {
  if (!sessionOrigin(sessionId)) return "unknown";
  const {ok, state} = readStateDetail(config.dataDir, sessionId);
  if (!ok) return "unknown";
  if (!state.upload || state.targetPaused || state.autoPaused || state.personalCheck === "blocked" ||
      sessionBinding(state, connectionKey(config)) === "pause") return "paused";
  if (state.destination === "personal" || state.personalConfirmed) return "personal";
  const id = state.boundProject?.id ?? state.project?.id ?? state.initialProject;
  if (id) return id === projectId ? "invited_project" : "other_project";
  if (state.awaitingProject) return "unassigned";
  if (state.project === null) return "personal";
  if (id === null) return "unknown";
  return state.wrote || state.hasEngineTurns || state.destination === "project" ? "unknown" : "unassigned";
}

async function inspectLinks(config, me, project, cwd) {
  const client=createClient(config);
  const projects=await projectLocations(client,me.projects,deadline(2000));
  const detail=projects.find(p=>p.id===project.id);
  if (!detail || detail.archived_at) return {};
  const has_git=detail.anchors.some(a=>a.kind==="git_remote");
  const rows=linkSnapshot(client,me).rows;
  const empty=!detail.anchors.length && !rows.some(r=>r.project===project.id);
  const facts=typeof cwd==="string" && isAbsolute(cwd) ? classify(cwd,projects,rows,detail) : {status:"unknown"};
  if (facts.status==="unknown") return {has_git};
  const folder=facts.status==="unlinked" ? (empty ? "no_links" : "not_linked") : facts.status;
  return {folder,has_git, ...(facts.git && facts.status === "unlinked" && {unrelatedRepository:true})};
}

export async function invitationSetup(config, me, scope, projectId, sessionId, cwd) {
  const project = verifiedProjects(me)?.find(p => p.id === projectId && !p.archived_at);
  if (!project || !config.isCurrent?.()) return;
  const before = conversation(config, sessionId, projectId);
  const skip = ["unknown", "personal", "paused"].includes(before);
  const links = skip ? {} : await inspectLinks(config, me, project, cwd).catch(() => ({}));
  if (!config.isCurrent?.() || before !== conversation(config, sessionId, projectId)) return;
  return {
    membership: "joined", assistant: "verified", conversation: before,
    project_mode: memoryPolicy(scope, me, projectId).mode ?? "unknown",
    folder: "unknown", ...links,
  };
}

export function setupMessage(setup, zh, readiness) {
  const say = (en, cn) => zh ? cn : en;
  const chat = {
    paused: say("This chat remains paused.", "当前对话仍暂停记录。"),
    personal: say("This chat keeps its personal destination.", "当前对话仍归个人。"),
    other_project: say("This chat stays with its original project.", "当前对话仍归原项目。"),
    invited_project: say("This chat already belongs to the invited project.", "当前对话已属于受邀项目。"),
    unknown: say("This chat’s destination could not be verified.", "暂时无法核实当前对话归属。"),
    unassigned: say("Joining did not assign this chat.", "加入项目没有绑定当前对话。"),
  }[setup.conversation];
  const folder = {
    candidate: say("This repository supplies project data. Confirm a local link before using it for new chats.", "这个仓库是项目资料来源。确认本机关联后，新对话才会使用项目设置。"),
    local_link: say("This folder is linked on this device for new chats.", "当前目录已在本机关联，新对话使用项目设置。"),
    conflict: say("The location conflicts with an existing assignment. Resolve it before linking.", "当前位置与已有归属冲突，请先核对关联。"),
    linked: say("This folder is linked. Start a new chat here to use the project settings.", "当前目录已关联，可在这里新开对话使用项目设置。"),
    not_linked: say("This folder is not linked to the project. You can link it for future chats.", "当前目录未关联受邀项目。你可以关联此目录，供以后的新对话使用。"),
    no_links: say("No folders are linked. You can ask about the project now or link a folder for future chats.", "项目尚未关联目录。现在可以直接询问项目内容，也可以关联目录供新对话使用。"),
    unknown: say("This folder’s link has not been checked.", "尚未核实当前目录的关联。"),
  }[setup.folder];
  const mode = {
    collab: setup.conversation !== "invited_project" ? "" :
      readiness === "ready" ? say("Automatic saving and recall have both run in this chat.", "已确认自动保存和回忆都在本次对话中运行。") :
      readiness && readiness !== "unverified" ? "" :
      say("Automatic saving and recall are not yet verified together in this chat.", "尚未确认本次对话的自动保存和回忆都已运行。"),
    readonly: say("Project setting: read-only, no automatic saving.", "项目设置为只读，不自动保存。"),
    off: say("Automatic project memory is off.", "项目自动记忆已关闭。"),
    unknown: say("Project memory settings are unverified.", "项目记忆设置尚未核实。"),
  }[setup.project_mode];
  return [chat, folder, mode].filter(Boolean).join(zh ? "" : " ");
}
