import { Worker } from "node:worker_threads";

// OpenCode 1.18 applies the TUI JSX loader to every import, including CJS
// profile storage. Keep verification in a worker using the ordinary loader.
// Only the receipt IDs and the fixed instruction cross the UI boundary.
function verify(source, before, id, reserve = false) {
  return new Promise(resolve => {
    const worker = new Worker(new URL("./tui-verify.js", import.meta.url), { workerData: {
      source: { id: source.id, directory: source.directory }, before, id, reserve,
    } });
    const timer = setTimeout(() => done(null), 6500);
    function done(value) {
      clearTimeout(timer);
      resolve(value);
      worker.terminate();
    }
    worker.once("message", done);
    worker.once("error", () => done(null));
    worker.once("exit", () => { clearTimeout(timer); resolve(null); });
  });
}

// The server's tui.selectSession broadcasts to other clients. Only a local
// TUI can confirm which session is visible before submitting the first turn.
async function tui(api) {
  const current = () => api.route.current.name === "session" ? api.route.current.params?.sessionID : null;
  const warn = message => api.ui.toast({ title: "EverOS", message, variant: "warning", duration: 20000 });
  const active = id => !api.lifecycle?.signal?.aborted && current() === id;
  let busy = false;

  async function open(source, before, id) {
    if (busy || !active(source.id)) return;
    busy = true;
    let fallback = "请重新核对当前项目和待接手任务，原会话未领取。";
    try {
      const { directory, projectID, workspaceID } = source;
      const session = api.client?.session;
      const supported = !!(session?.create && session.promptAsync && api.route.navigate);
      const text = await verify(source, before, id, supported);
      if (!active(source.id)) return;
      if (!text) return warn(fallback);
      fallback = `无法确认已创建会话。请检查会话列表，必要时在同目录用 /new 后粘贴：\n${text}`;
      if (!supported) return warn(fallback);
      const scope = { directory, ...(workspaceID ? { workspace: workspaceID } : {}) };
      const created = await session.create({ ...scope, workspaceID, title: "EverOS · task:" + id },
        { signal: AbortSignal.timeout(5000) });
      const dest = created?.data;
      if (created?.error || !/^ses_[A-Za-z0-9_-]+$/.test(dest?.id) || dest.id === source.id || dest.parentID ||
          dest.projectID !== projectID || dest.directory !== directory || dest.workspaceID !== workspaceID) {
        return warn(fallback);
      }
      if (!active(source.id)) return;
      fallback = `请打开新会话 ${dest.id}，确认尚未发送后再粘贴：\n${text}`;
      api.route.navigate("session", { sessionID: dest.id });
      if (!active(dest.id)) return warn(fallback);
      const checked = await verify(source, before, id);
      if (!active(dest.id)) return;
      if (checked !== text) {
        return warn("交接或连接已变化，未向新会话发送消息。");
      }
      const sent = await session.promptAsync({ ...scope, sessionID: dest.id, parts: [{ type: "text", text }] },
        { signal: AbortSignal.timeout(5000) });
      if (sent?.error || !sent?.response?.ok) warn(fallback);
    } catch {
      warn(fallback);
    } finally {
      busy = false;
    }
  }

  async function choose(requested) {
    if (busy) return;
    const sid = current();
    const source = sid && { ...api.state.session.get(sid) };
    if (!source || source.id !== sid || source.parentID || !source.projectID ||
        !source.directory || source.directory !== api.state.path.directory) {
      return warn("请在当前项目的主会话中选择交接。");
    }
    const before = await verify(source).catch(() => null);
    if (!active(sid) || source.directory !== api.state.path.directory) return;
    const ids = (before?.ids ?? []).filter(id => !requested || id === requested);
    if (!ids.length) return warn("请先在本项目查看本人待接手的任务。");
    let closed = false;
    api.ui.dialog.replace(() => api.ui.DialogSelect({
      title: "新会话接手 · " + before.project,
      options: ids.map(value => ({ value, title: "task:" + value })),
      onSelect({ value }) {
        if (closed || !ids.includes(value)) return;
        closed = true;
        api.ui.dialog.clear();
        return open(source, before, value);
      },
    }), () => { closed = true; });
  }

  api.keymap?.registerLayer({
    commands: [{
      name: "everos.handoff.new", namespace: "palette", category: "EverOS",
      title: "EverOS · 新会话接手", slashName: "everos-handoff-new", run: () => choose(),
    }],
  });
  // A toast can request a chooser, never consent. Check the local receipt
  // independently, and require a real selection even for a single match.
  api.event?.on("tui.toast.show", ({ properties }) => {
    if (!current() || properties.title !== `EverOS · ${current()}` || api.ui.dialog.open) return;
    return choose(properties.message.match(/task:([A-Za-z0-9_-]{1,64})/)?.[1]);
  });
}

export default { id: "everos.handoff", tui };
