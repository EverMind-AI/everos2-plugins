# EverOS 2.0 plugins for Codex and other coding agents

**[Connect to EverOS 2.0](CONNECT.md)** · [中文译稿](CONNECT.zh-CN.md) · [Join by invitation](CONNECT.md#connect) · [Verify access](CONNECT.md#verify)

Send the original invitation to the coding assistant you want to use.
To join only in a browser, open the invitation yourself. If you have no
invitation, ask your assistant to connect to EverOS and choose a sign-in
or give it your service address. Keep permanent keys out of chat.

If an older plugin blocks the invitation before the assistant can read it,
send “Update the EverOS plugin for this assistant” separately. Once the
current tools are available, resend the invitation once only if the original
was lost and you know no application was submitted. For an existing or
uncertain application, ask the assistant to check its progress.

[EverMind-AI/everos2-plugins](https://github.com/EverMind-AI/everos2-plugins)
is the source and installation repository for all supported assistants.
Contributors can start with the [architecture](ARCHITECTURE.md),
[local checks](#verification) and [release checklist](RELEASING.md).

## Set up your assistant

Find your assistant in the [installation guide index](CONNECT.md#prepare).

Follow the [shared guide](CONNECT.md) and the current assistant's installation
instructions. Install or update only the requested assistant. Preserve a working
identity and the person's recording settings. Inspect the target before joining.
When approval is required, keep the original request. Check again on session
start, a progress request or use of that project. Do not poll for approval.
Verify the identity, membership and recording behavior separately. Joining never
authorizes a history scan or upload.

| Agent | Directory | Install from GitHub (`EverMind-AI/everos2-plugins`) | Notes |
|---|---|---|---|
| **Claude Code** | `claude-code` | `claude plugin marketplace add EverMind-AI/everos2-plugins`<br>`claude plugin install everos@everos2 --scope user` | Intranet fallback: `claude plugin marketplace add https://<engine>/plugins/marketplace.json` |
| **Codex** | `codex` | [Install the EverOS 2.0 plugin](CONNECT.md#prepare) from the official marketplace or a trusted local package. | Review automatic memory separately in [Codex desktop or CLI](codex/INSTALL.md). |
| **Doubao Work (macOS)** | `doubaowork` | [Install or update Doubao Work](doubaowork/INSTALL.md) | Upload the personal plugin ZIP and configure the stdio connector. Use MCP for lookups. |
| **WorkBuddy AI Desktop (macOS)** | `workbuddy` | [Install or update WorkBuddy](workbuddy/INSTALL.md) from a local plugin bundle. | Restart Desktop after installing MCP and command hooks. |
| **QwenWork Desktop (macOS)** | `qwenwork` | [Install or update QwenWork](qwenwork/INSTALL.md) from a local plugin bundle. | Restart Desktop for automatic recall and capture. To expose explicit tools, import the generated MCP JSON through the custom connector UI. |
| **Cursor** | `cursor` | Cursor IDE: `/add-plugin` with `https://github.com/EverMind-AI/everos2-plugins` (uses `.cursor-plugin/marketplace.json`)<br>`cursor-agent` interactive CLI: use the project installation below; native `--plugin-dir` has a hook limitation on the verified version | Uses `.cursor-plugin/marketplace.json` + `.cursor-plugin/plugin.json` + `hooks/hooks.json` (v1) + `mcp.json`. |
| **Antigravity** | `antigravity` | `agy plugin install https://github.com/EverMind-AI/everos2-plugins/tree/main/antigravity` | Uses `plugin.json` + `hooks.json` (`SessionStart`, deduplicated `PreInvocation`, `PreToolUse`, `Stop`) + `mcp_config.json`. Validated with `agy plugin validate --strict`. |
| **OpenCode** | `opencode` | `git clone --depth 1 https://github.com/EverMind-AI/everos2-plugins ~/.everos2/plugins-repo`<br>Add `"plugin": ["file://{env:HOME}/.everos2/plugins-repo"]` to `opencode.json` | Native ESM plugin (`chat.message`, `experimental.chat.system.transform`, `tool.execute.before`, `session.idle`/`session.deleted`) + `everos_*` tools. (OpenCode treats non-`file://` plugin specs as npm packages, so use a local git clone + `file://` without npm.) |
| **Pi** | `pi` | `pi install https://github.com/EverMind-AI/everos2-plugins` | Native Pi extension (`before_agent_start`, `tool_call`, `agent_end`, `session_shutdown`, `/everos` command, `registerTool`). |
| **DSH** | `dsh` | `dsh plugin --profile web add https://github.com/EverMind-AI/everos2-plugins` (or local `dsh` path) | Native Cordis bundle (`dsh.bundle` + `cordis.patch.yml`, `agent/created`, `agent/pre-step`, `tools/pre-execute`, `session/event`, `session/flush`, `agent/disposed`, `ctx.tools.register`). |
| **Hermes** | `hermes` | `hermes plugins install EverMind-AI/everos2-plugins/hermes --enable` | Zero-dependency Python `MemoryProvider` (`prefetch`, `sync_turn`, `on_pre_compress`, `on_session_end`, `shutdown`, plus the full consolidated `everos_*` native toolset). |

**WorkBuddy and QwenWork skills:** The installer adds `everos-manage`,
`handoff`, `project-memory` and `import-history` to the desktop profile.
Both desktops can start a review of eleven sources, including WorkBuddy
project logs and QwenWork Flash Desktop history. Review the
session list and destinations before sharing.
The installer refuses to overwrite a conflicting skill. Uninstall preserves
modified folders and lists them in `preserved`.

**Cursor interactive CLI project installation:** Copy the complete
`cursor/` directory into the project's `.cursor/`, merging with
existing project configuration. Install its `hooks/hooks.json` at
`.cursor/hooks.json`; the CLI reads project hooks from this root file, not the
nested plugin hook file. Keep `mcp.json`, `mcp.js`, `hooks/`, `commands/`, and
`skills/`. Resolve the EverOS MCP launcher's first argument to the absolute
`.cursor/hooks/node.sh` path and launch `agent` with `CURSOR_PLUGIN_ROOT` set to
the absolute project `.cursor` directory. Use the plain `everos off`, `everos on`,
`everos personal`, `everos status`, and `everos sync` inputs. This complete project
installation passed ordinary conversation, automatic capture, fresh-session
recall, and all five controls on CLI `2026.12.10-bbb5732`.

**Cursor native-plugin limitation:** On that CLI version, the `--plugin-dir`
route in both print mode and the interactive TUI completed model replies but
failed to run the prompt/capture hooks. Controls reached the model and automatic
capture did not save turns. The project installation above is a different,
verified loading route; it does not fix the native-plugin route. Cursor IDE
`/add-plugin` is also a separate path and was not exercised in that CLI check.

> **Private / intranet fallback (Claude Code HTTPS only)**: an engine may serve a separately packaged `/plugins/marketplace.json`. Verify the version there independently.

The table describes Claude Code and Codex. Other assistants use the same
recording rules through the events they support. For example,
[Doubao Work](doubaowork/INSTALL.md) records eligible turns and supports
explicit lookups. Its prompt hook cannot inject search results.

| When | What the plugin does | Engine call |
|---|---|---|
| Session start | verifies identity, automatic memory settings, destination, and engine AgentMemory strategy readiness. Project sessions receive team guidance and overview when enabled (`all` mode). | `GET /api/v3/me?include=assistant_scope,anchors,session&session_id=...` (falls back to `/me/assistant-scope`, `/sessions/{id}`, `/projects/{id}` on older engines), `GET /api/v3/status`, `GET /collab/projects/{id}/navigation` |
| Every prompt | verifies live settings and destination, opens the session on the first turn or recovery (skipped in steady state once `/me` confirms it), searches with the configured tier and track (by default `medium` and `work`), sends a structured context envelope with `before`, `cwd`, `compactions`, and `at` when AgentMemory is active, and injects relevant items in `<everos_memory>`. The adapters render and deduplicate structured AgentMemory XML items across turns (cleared on compaction). In default `all` mode, personal and team items share the 6,000-token budget, and the profile is fetched on the first prompt and every tenth thereafter. Team activity uses a separate `<everos_live_work>` block. | `GET /api/v3/me?include=assistant_scope,session&session_id=...` (adds `,anchors` on the first unresolved turn), `POST /me/recording-check` (first non-project turn before engine confirmation), `POST /sessions` (first turn or recovery only), `POST /memories/search`, `GET /memories?type=profile_item` |
| Finished turn | verifies live settings and destination, records eligible messages and tool calls (passing `project_id` on project sessions so revoked access fails closed without falling back to personal memory), checks whether automatic consolidation is due after a successful write, and in `all` mode reports project activity. | `GET /api/v3/me?include=assistant_scope,session&session_id=...` (activity reporting in `all` mode adds `,anchors`), `POST /sessions` (first turn or recovery only), `POST /memories/add`, `POST /memories/consolidate`, `POST /collab/projects/{id}/activity` |
| Session end, before a compaction | ends the session so it is extracted now (passing `project_id` on project sessions), and, at session end, retires its live activity | `POST /memories/add {messages: [], end_of_session: true}`, `POST /collab/projects/{id}/activity/end` |
| A command (below) | switches upload, reports status, or explicitly syncs local history for the current connection; answered by the hook, never by the model | none (`on`, or `status` when paused/subagent); `GET /api/v3/me`, `GET /api/v3/status`, `GET /me/assistant-scope`, `GET /sessions/{id}` (`status` when active; Hermes merges `assistant_scope` into `/me`); `POST /memories/add {end_of_session: true}` (`off`, with `project_id` for project sessions); `GET /me`, `GET /sessions/{id}`, `POST /sessions`, `POST /memories/add` (`sync`) |
| Any time, by the agent | the engine's consolidated MCP tools (`memory_search`, `memory_audit`, `read`, `memory_correct`, `memory_purge`, `memory_rule`), but not `session_open` and `session_append`: they are for hosts without hooks, and here the hooks save the conversation already; `mcp.js` leaves them out of `tools/list` and answers a call of either with an error saying so (OpenCode, Pi, DSH, and Hermes expose the matching `everos_*` native tools directly) | `POST /mcp` through `mcp.js` (or native tool calls) |
| Any time, by the agent, in a collab project with the tools on | the collab tools (below) | `POST /mcp` through `mcp.js`, with the project directory's anchors |

- **Who and where.** The plugins share the connection list in
  `~/.config/everos2/client.json`. A pinned assistant keeps its selection.
  An unchanged existing default is reused on upgrade. A single older
  per-assistant connection is imported with its original binding.
  `EVEROS_AUTH__CLIENT_CONFIG` selects a different file. `EVEROS_PROFILE`
  selects a saved connection and `EVEROS_KEY` overrides saved credentials.
  [Connection controls](CONNECT.md#connect)
  let the user choose another identity. Shared keys also share memory
  preferences. When switching targets, old conversations with a destination pause automatically. Return to the original target to resume without backfilling the gap.
- **Which project.** Each session is opened with the anchors
  `git_remote=<host>/<path>` (origin, normalised: no scheme, user, port or
  `.git`) and `path=<repository top level>`. The engine puts it in the one
  project of the caller's that holds a matching anchor, else in none (private).
  If the two anchors hit two projects (422), the remote alone decides. The
  engine normalises anchors too; the plugin normalises the remote first so that
  credentials in an https remote never leave the machine.
- **Repeated events.** The plugin uses stable message IDs to avoid duplicate
  writes. If the same transcript still matches a saved checkpoint, a retry
  resumes after the last committed batch.
- **Session lifetime.** The plugin maps a host session to an engine session.
  Some hosts namespace the ID. A session end or compaction can queue extraction.
  A later turn can reopen the session. Pending raw messages require an explicit
  search with `types=["message"]`. Automatic recall omits them.
- **Subagent and ephemeral sessions are skipped.** Automatic notices, recall,
  capture, sealing, and live activity apply only to persisted primary user
  sessions. Subagent runs, non-persisted Pi `--no-session` runs, and ephemeral
  or internal Codex background threads (including Codex App threads with no
  rollout transcript or structured internal sources) are ignored so intermediate
  or internal traffic never opens empty engine sessions or uploads turns;
  summaries returned to the parent session are still captured there. In
  subagent sessions, EverOS restricts tools to a read-only whitelist
  (`memory_search`, `read`, `board`, `current`) and denies write, delete,
  governance, collaboration-write, navigation, history-import, status, and
  account/project setup tools; mutating `/everos` controls (such as `sync`,
  `on`, `personal`, `profile`) are likewise restricted to primary sessions,
  while `/everos:status` stays strictly local and read-only.
  When a host exposes the parent session ID, subagent read tools also inherit
  the parent session's scope isolation (`/everos:personal`, project binding,
  and identity switch); automatic recording switches (`/everos:off`) govern
  hooks only and do not block explicit tool calls.
  For MCP-bridge hosts, subagent tool restrictions are enforced by the host's
  `PreToolUse` hook rather than by the standalone MCP bridge process.
- **What project activity shares.** Members can see the assistant, branch,
  changed paths (including untracked files) and relevant task information.
  The activity report excludes prompt text. Recording the conversation is a
  separate write. Overlaps are advisory. Reporting stops when upload is off.
  Activity ends on session end or after thirty minutes without a report.
- **Recall deadlines.** If the engine runs out of time, the plugin reports a
  timeout even when the search returns HTTP 200. It still delivers available
  results and marks them as potentially incomplete. A completed search with no
  matches stays silent by default. Hermes exposes the outcome in `recall_status()`.
- **How EverOS helped.** A recall notice tells you what the assistant
  received. When a past detail helps, the assistant should mention EverOS
  once per task, usually in the final reply. It should connect the detail
  to a practical benefit, such as skipping a repeated question, resuming
  work or preventing a known problem. For example, “I'll use dashed and
  solid lines because **EverOS notes that you print these charts in black
  and white**.” If an assumption needs checking before an action, the
  assistant should raise it then. It should leave attribution out of
  strict formats and text for others, and omit private details, internal
  IDs, routine style preferences and unused or overridden records.
  The assistant explains its choice. The plugin cannot verify which
  memories it used.
- **Fail-open.** Every hook exits 0 and stays silent on error, except one
  warning line per session: "memory is off" when the session starts without
  the engine, or "this prompt goes without memories" when a prompt's recall
  fails (the next prompt tries again).

## Upload, per session

Automatic recall and capture follow the selected connection's permissions.
With the current rule, start a conversation in a linked repository or
folder to record it in the corresponding project. This applies to projects
you can edit now or later. A read-only or unresolved project pauses automatic
memory, even if personal memory is on. The personal setting applies only
outside projects. A running session keeps its original destination.

Older connections may have a narrower list. They keep that limit unless
you accept the new rule in connection settings. This affects all assistants
using the same credential. It never changes the personal setting or imports
past conversations. Ask your assistant to check your connection if unsure.

After a verified invitation, the assistant can check whether the current
folder is linked to the invited project. Joining keeps the current chat in
place. Members can link or unlink a local folder for new chats on this
device, including a folder without Git. A team source is a suggestion until
confirmed. Ask the assistant to find repositories under a chosen parent,
then select the roots to link. Nested repositories stay separate. Conflicting
assignments pause automatic routing. Shared locations remain in Project details. You can ask about a project you have access
to even without a local checkout. The invitation check does not import
conversations, change recording settings or look for other repositories.

For a new connection or invitation, follow the [agent guide](CONNECT.md).

### Review recent sessions with your agent

After joining a project you can choose to review recent conversations for that
specific project. You need write access. The assistant first gets the project
name, repository hints and short filtered profile and Wiki excerpts. These
may be processed by the host model in the cloud. After you agree, the plugin finds recent folders from
30 days of supported assistants' session metadata and timestamps. The
assistant compares short folder labels with the project background and explains
likely matches separately from verified Git matches. It can also see activity
counts. Choose several repositories
or plain folders for a one-time review of the last five days. Each conversation
that depends on a folder choice instead of a verified team Git remote needs
your individual selection before the final batch confirmation. The plugin verifies the target and each candidate
again before import. Your current conversation stays where it is. A rules-only preview
keeps message excerpts out of the agent's context. With your permission, the
current agent can also review titles, available previews and up to four short
user questions per candidate (300 characters combined), plus a short project
summary supplemented by README excerpts from the chosen folders. The host model may run in the cloud.

The agent proposes a single batch. Short questions, research and unfinished
work can qualify. Ask to see skipped items or change the selection by number.
Review does not import history. Confirm the destination and selection before
uploading. Time filtering uses the last activity date. The import includes
whole sessions at scan time, including earlier messages and original paths.
Separate server-side model review is optional and requires its own consent.

### Sync a workspace from the terminal

Run `everos sync --list` in a workspace to preview local sessions. Use
`everos sync` for interactive selection, `everos sync --all` for every
eligible session, or repeat `--session ID`. The standalone equivalent is
`node scripts/history/index.mjs` with the same options.
For a failed extraction after upload, use `everos sync --retry-extraction`
to select closed personal sessions and retry without sending their messages again.

Discovery uses the recorded working directory under the selected root.
It reads Claude Code project logs under `CLAUDE_CONFIG_DIR` (default
`~/.claude`), Codex rollouts including archived `.jsonl.zst` files under
`CODEX_HOME` (default `~/.codex`), Antigravity CLI workspace URIs from its
local conversation index (including AMUX profiles), Pi session JSONL under
`PI_CODING_AGENT_DIR` (default `~/.pi/agent`), OpenCode SQLite (`opencode.db`)
under `XDG_DATA_HOME` (default `~/.local/share/opencode`), DSH plain and
multi-frame `.jsonl.zstd` logs under `DSH_HOME` (default `~/.dsh`), Hermes
SQLite (`state.db`) segments under `HERMES_HOME` (default `~/.hermes`),
WorkBuddy project JSONL under `WORKBUDDY_CONFIG_DIR` (default `~/.workbuddy-ai`),
QwenWork Flash SQLite under `~/.qwenworkcn/.harness/flash-cli/qwenwork/`,
[Doubao Work local records](doubaowork/INSTALL.md), and
Cursor CLI sessions (`meta.json` + `agent-transcripts/*.jsonl`) under
`~/.cursor` (CLI only; Cursor IDE desktop `state.vscdb` and Cursor CLI tool
results are not included). Only sessions with a local transcript and an
identifiable workspace are eligible. Subagents are excluded. Use Node.js 24+
for compressed Codex/DSH logs and SQLite indexes (Antigravity, OpenCode,
Hermes). With Node.js 20, ordinary JSONL files work and unsupported formats
produce a warning.

### Commands inside a session

Five controls apply to the current session. Use the host's native entry below;
the plugin handles the command before model inference.

| Host | Native entry (replace `off` with `on`, `personal`, `status`, or `sync`) |
|---|---|
| Claude Code | `/everos:off` |
| Codex | `$everos:off`, selected from skills |
| Cursor | Type `everos off` in the prompt; the prompt hook handles it |
| Antigravity | `/everos-off`, selected from plugin skills |
| OpenCode | `/everos:off`, selected from the command menu |
| Pi | `/everos off` |
| DSH | `/everos-off`, selected from the command menu |
| Hermes | `/everos:off`, registered by the enabled memory provider |

Antigravity and DSH use hyphens because their native command names differ
from the colon-prefixed hosts. The JavaScript adapters listed above also retain the
plain-text `everos off` / `on` / `personal` / `status` / `sync` aliases.

| Claude Code | Codex (a skill, picked with `$`) | Text alias | What it does |
|---|---|---|---|
| `/everos:off` | `$everos:off` | `everos off` | Stops automatic recall, saving, sealing, and artifact capture for this session (explicit MCP/native tools remain available within session scope). What was sent before stays; the session is ended at once, so that it is extracted as usual. |
| `/everos:on` | `$everos:on` | `everos on` | Sent again from the next message, into the same session (it reopens). What was said while it was off is not sent. |
| `/everos:personal` | `$everos:personal` | `everos personal` | Locks this session to personal memory without backfilling history and disables project/collab tools for this session. |
| `/everos:status` | `$everos:status` | `everos status` | The line the session started with, as it is now. |
| `/everos:sync [project]` | `$everos:sync [project]` | `everos sync [project]` | With a project argument, choose assignment for future turns, a separate history review, or cancel. Nothing is uploaded by opening this menu. |

When you ask to assign this conversation to a project, only an unsaved
conversation without a destination can be assigned. Recording settings stay
unchanged. A conversation already saved or assigned keeps its destination.
Start a new conversation in the other project to work there.

The legacy `sync` command without a project explicitly requests a backfill to
the existing destination. Use `on` to resume from now on. Never run a backfill
or delete a previous session to change projects.
Prompt-hook hosts have a 25-second sync budget inside their 30-second hook
timeout. If only part of a long transcript is synced, repeat the command to
retry safely. OpenCode, DSH, Pi and Hermes read the host's stored conversation,
including messages from before plugin activation; they refuse sync if that
history is unavailable.

The UserPromptSubmit hook answers a command and stops the prompt there
(`continue: false`): no model sees it, and the host shows the answer as
"Operation stopped by hook: EverOS: ..." (Claude Code) or "Hook stopped"
(Codex). Codex has no plugin slash commands (an unknown `/x` is refused before
any hook runs), hence the skills; their text only tells the model the hook did
not run. Antigravity's PreInvocation hook terminates the invocation. DSH and
Hermes return the result from their command handlers. OpenCode 1.19.5 displays
the EverOS result in a TUI toast and stops before model execution. This version
has no successful "consume command" hook return, so its HTTP command endpoint
still returns a generic 500 error after the control operation; the native TUI
shows the explicit EverOS receipt.

The switches are kept in the session's state file in the host's
plugin data directory (`plugins/data/everos-everos2/state/<session>.json` under
`~/.claude` or `~/.codex`), on this machine only: what is not to leave the
machine is never sent. A switched session's file outlives the 30-day sweep.

You can request a read from another accessible project without moving the
current conversation. Such reads must name the target explicitly. Project
writes still follow the conversation's existing destination.

## Collab tools

For a self-contained question, skip memory search. For personal conversations,
preferences or previously shared facts, use `memory_search(query=..., track="chat")`
and omit `project_id`, even in a repository. If a personal lookup on the default
work track misses, check chat once. Respect the user's requested track and scope.
Looking up a fact leaves the session mode unchanged.

For project history, decisions, rules or incidents use
`memory_search(project_id=id, track="work", top_k=5, query=...)`, where `id`
is the intended team's actual ID. This can also return personal results.
For original document text add `types=["chunk"]`. Check the hit's `scope.id`,
`meta.truncated`, `meta.degraded` and any replacements or disputes.
Use `read(project_id=id, ref="wiki:index.md")` for the home page and
`read(project_id=id, ref="chunk:<id>")` for a source passage. For an item,
open its `entity:<name>` or check the settled value with `current`.

Only `memory_search` understands `project_id="current"` as a shortcut.
The MCP bridge sends the host directory's Git and path anchors. A manually
bound session can point elsewhere, and a plugin directory may have no match.
Pass the actual ID to every team tool that accepts it. If the intended team
is unavailable, stop and explain. Never silently substitute another project.

A member of a project with Collab MCP enabled
(`PUT /api/v3/collab/projects/{id}/mcp` with `{"on": true}`) also sees
these tools. Check `tools/list` for the current input schemas.

| Tool | What it does |
|---|---|
| `current` | Check the settled value of an entity attribute and its history |
| `board` | Inspect tasks, disputes or inbox entries |
| `decide` | Act on a card or inbox entry upon explicit request |
| `push` | Submit or retract a team item |
| `wiki_create` | Request or reuse a detailed Wiki article on an explicit topic |
| `task` | Create (`action="create"`) or update/claim (`action="update"`) a task after checking the task ID on the intended board |
| `task_handoff` | Record a checkpoint, release a session where supported, or transfer a task to a named member |
| `task_deliver` | Submit work for review |

For coding handoffs in Codex, use `$everos:handoff` with the task ID or name
and say whether to preview, continue or transfer it. A named transfer sends
the first 200 characters of the summary to the recipient's next project
session. The adapters ask the agent to explain the impact, decisions,
verified results and remaining risks described in the notice. The agent
waits for the user before investigating or claiming work. Hermes
checks at the first eligible primary prefetch with time left. Opening the
notice on one client consumes it for that account. No IM forwarding is needed.
Push the relevant branch separately so a teammate can check out
the same code. See [在 Codex 里交接编程任务](handoff.zh-CN.md).

When a member asks for a detailed topic, call `wiki_create` with the project's
ID, topic and optional aliases and focus. The server compiles the page from
existing team sources, including Git messages synced by its connectors.
Share the returned Wiki reference and check `auto_update` for ongoing
maintenance. Use `read` with the project ID and reference for the article,
or add `query` for a cited excerpt.

## Shared plugin configuration (`plugin.json`)

The plugins share one user config file at `~/.config/everos2/plugin.json` (read
on every hook/turn, no restart needed; override its path with `EVEROS_PLUGIN_CONFIG`):

```json
{
  "memory": "all",
  "tier": "medium",
  "track": "work",
  "lang": "auto"
}
```

| Field | Values | Default | Effect |
|---|---|---|---|
| `memory` | `"all"`, `"agent_memory"` | `"all"` | Both modes recall with `top_k: 100` and a default 15 s recall deadline. `all` includes profiles and team records. `agent_memory` opens new sessions with `mode: "work"`, requests only its five memory types on the Work track, and omits profiles, team guidance, git activity and live work. Both preserve project attribution and explicit sync. |
| `tier` | `"light"`, `"medium"`, `"heavy"` | `"medium"` | Retrieval tier for automatic recall and manual search. |
| `track` | `"chat"`, `"work"` | `"work"` | Search track, independent of personal or project scope. |
| `lang` | `"auto"`, `"zh"`, `"en"` | `"auto"` | Language for memory feedback instructions and AgentMemory XML headings and dates. See below for how `"auto"` works. |
| `consolidate_auto` | `true`, `false` | `true` | On engines advertising `consolidation_trigger`, the plugin sends a conditional check to `POST /api/v3/memories/consolidate`. The engine counts visible, valid leaves after its committed cursor. On older engines the plugin counts by paging through the caller’s memories. A review starts when the caller's newly extracted leaf memories (`state`, `experience`, `constraint` — excluding container nodes and consolidation outputs) reach `consolidate_count` (default `200`), or reach `consolidate_idle_count` (default `30`) after strictly more than `consolidate_idle_ms` (default 4 hours) with no recorded activity across hosts (`~/.config/everos2/consolidate-state.json`). |

For feedback instructions, `EVEROS_PLUGIN_LANG` overrides `lang`. In `auto`
mode the plugin uses a supported interface locale supplied by the host,
then the plugin process locale (`LC_ALL`, `LC_MESSAGES`, `LANG`, or the runtime
default), falling back to English. Remote processes may see the server’s
locale. Set `lang` to `zh` or `en` to select the desired instructions there.
Session guidance, the short recall reminder and memory tool descriptions
select one language when they are created. Reopen the session or reload
tools if the host caches them. Static skills refer to the runtime guidance.
The assistant should reply in the language you request or otherwise match
your message, regardless of the instruction language.

For AgentMemory XML headings and dates, `auto` still checks the recalled
AgentMemory text first and falls back to the current prompt.

The plugins share search defaults. Set `EVEROS_PLUGIN_TIER` or `EVEROS_PLUGIN_TRACK` to override the file. Invalid settings fall back to the built-in defaults. A manual call can override either value for one search, for example `memory_search(query="release plan", tier="heavy", track="work", project_id="current")`. Use `everos_memory_search` on native hosts. Omit `project_id` for personal results only. Invalid manual choices are rejected.

The memory block has a 6,000 estimated-token budget, including up to 1,000 tokens for original passages. The live-work block has its own budget.

The `<states>`, `<constraints>` and `<experiences>` groups mark a nonempty description with `<background>...</background>` before the entries. The description and its tags count toward the same block budget. Progress groups include the task background on first delivery. Each constraint or experience group includes the background once when at least one entry fits. Entries without a matching context retain their own text alone.

The plugins share a local display estimate. It charges more for uppercase runs and unusual letter pairs in ASCII words. For non-ASCII characters in the Basic Multilingual Plane, it uses the larger isolated character count from `o200k_base` and `cl100k_base`. The compressed table ships inside each plugin. The estimate can differ from the host tokenizer, especially for opaque identifiers. Search history uses its own unchanged estimate, so adjusting display costs leaves follow-up queries intact.

Automatic Work recall uses the shared token budget without a three-result cap. With a decision model configured, the server reuses SAG2 passage scores and scores remaining project evidence in a batch. It drops scored results below 0.5. If a shared passage and a team Item have the same origin and full text, it keeps the attributed Item. Unscored records retain their fallback order when scoring degrades. Strong task matches keep their existing admission rule. Manual searches are unchanged.

Knobs (environment overrides):
- The JavaScript adapters initially allow up to 160 estimated tokens per project document excerpt. If the highest-ranked team result is a document, its excerpt can use spare budget up to 320 estimated tokens total. This preserves all selected personal and team entries. Set `EVEROS_PLUGIN_LONG_DOCUMENTS=0` to restore the 80-token limit. The limits for personal memories, team Items and the whole block stay the same.
- `EVEROS_PLUGIN_CONFIG`: alternate path to `plugin.json`
- `EVEROS_PLUGIN_MEMORY`: overrides `memory` (`all` or `agent_memory`)
- `EVEROS_PLUGIN_LANG`: overrides `lang` (`auto`, `zh`, or `en`)
- `EVEROS_PLUGIN_CONSOLIDATE_AUTO`, `EVEROS_PLUGIN_CONSOLIDATE_COUNT` (default `200`), `EVEROS_PLUGIN_CONSOLIDATE_IDLE_COUNT` (default `30`), `EVEROS_PLUGIN_CONSOLIDATE_IDLE_MS` (default `14400000` = 4 h), `EVEROS_PLUGIN_CONSOLIDATE_CHECK_INTERVAL_MS` (default `300000` = 5 min)
- `EVEROS_PLUGIN_RECALL_TIMEOUT_MS` overrides the 15,000 ms recall deadline in both modes (range 500–25,000 ms). The plugin computes the server's `budget.max_ms` from the remaining hook time.
- `EVEROS_PLUGIN_VERBOSE=1`, `EVEROS_PLUGIN_DEBUG=1` (writes `debug.log` in the host's plugin data directory)

If a session's local state file becomes corrupt or unreadable, hooks and MCP
tools fail closed (pause uploading and recall for safety) until you run
`/everos:off` or `/everos:on` (Codex: `$everos:off` / `$everos:on`) to reset
it.

**Node.js 20 or later.** Every hook runs `sh hooks/node.sh <script>`, which
runs the script with the `node` on the host's `PATH`, unchecked. A host started
from a desktop app or an IDE often has a `PATH` without the node a version
manager adds in the shell's rc file; then `node.sh` looks where fnm, volta, nvm,
mise, asdf and Homebrew keep one (on Windows under Git Bash: `NVM_SYMLINK`,
`Program Files\nodejs`, Volta, Scoop) and runs the first of version 20 or later.
The MCP bridge is started through `hooks/node.sh` too, so it finds the same Node
20+ runtime as the hooks. With no Node 20+ anywhere, the session start says
memory is off and the hooks exit 0.

## Installing

### Guided setup from a local package

For a public install, use the [agent guide](CONNECT.md#prepare).
If you have a trusted local package, start in its directory
(the root of this repository). Node.js 20 or later is required.
Replace `codex` with `claude-code` for Claude Code.

```sh
node scripts/install.mjs check --hosts codex
# For a requested setup with a verified source and no installed plugin
node scripts/install.mjs prepare --hosts codex
```

`prepare` targets exactly one named host. It keeps an existing plugin
and stops on a disabled plugin or a different marketplace source.
It never grants Codex hook trust or signs anyone in. After setup, follow
[the connection steps](CONNECT.md#connect).

| Host state | Next action |
|---|---|
| `missing` | Run `prepare` for the requested assistant, subject to host permissions. |
| `disabled` | Let the user decide whether to enable it. |
| `source_conflict` | Review the registered source with the user. Keep it unchanged. |
| `revision_mismatch` | Keep the installed files. Verify the source and follow the [Claude Code](claude-code/INSTALL.md) or [Codex](codex/INSTALL.md) guide to update an older official copy in place. |
| `review_hooks` | For automatic memory, review **EverOS 2.0 Memory** in desktop **Settings → Hooks** or use `/hooks` in the CLI. |
| `hooks_unknown` | Hook readiness is unknown. [Check the relevant interface](codex/INSTALL.md) before relying on capture. |
| `enabled` | Check identity and memory access with `everos_status`. |
| `cli_missing` or `check_failed` | Resolve the host issue before attempting installation. |

For `prepare`, success means installed and enabled. When the host reports
a path, `revision` compares the local package and installed scripts. An
`unknown` result means the comparison was unavailable. Neither this check
nor `installedVersion` tells you which version the current chat loaded.
Use `everos_status` inside that chat for `automation.loaded_version`.
For `check`, exit code
1 can also mean that the plugin is installed and the hooks need review.
Inspect the host state before deciding what to do.

### Manual installation and maintenance

Use these commands only when the user has explicitly requested their
effects. The original `install` and `update` commands can replace a
marketplace, enable a disabled plugin and trust hooks automatically.
Use the guided setup above for an assistant helping a new user.

```bash
node scripts/install.mjs install                  # from this checkout
node scripts/install.mjs install --source https://github.com/EverMind-AI/everos2-plugins
node scripts/install.mjs check
node scripts/install.mjs update
node scripts/install.mjs uninstall
```

```
node install.mjs <prepare|install|update|uninstall|check> [--hosts claude-code,codex]
                 [--source <directory | git URL | owner/repo>] [--ref <branch or tag>]
                 [--timeout <seconds>] [--quiet]
```

| Option | Meaning | Default |
|---|---|---|
| `--hosts` | `claude-code`, `codex` or both. `prepare` requires exactly one host. | Other commands default to each available CLI. A named host that is missing fails the run. |
| `--source` | A plugin package directory or a distribution repository (Git URL or GitHub `owner/repo`) with the manifests and agent directories at its root. `prepare` accepts a reviewed local package only. | The directory above the script. |
| `--ref` | branch or tag of a git source | the remote's default branch |
| `--timeout` | limit for each host command, after which it is killed with what it started | 120 |
| `--quiet` | no progress lines on stderr | progress on |

| Command | Claude Code | Codex |
|---|---|---|
| `prepare` | add a missing plugin from the reviewed local package | same, check hook status without granting trust |
| `install` | add marketplace `everos2` (removed and added again when it points at another source), install `everos@everos2` at user scope, enable it | add the marketplace (Codex replaces one of another source itself), install and enable the plugin, trust its hooks |
| `update` | `install`, then refresh a git marketplace and install the plugin again (keeping its data directory) | `install`, then `marketplace upgrade` of a git marketplace, copy the plugin again, trust the hooks again |
| `uninstall` | remove the plugin and the marketplace | the same; the hook trust entries stay in `config.toml` |
| `check` | writes nothing | writes nothing; also checks the hooks are trusted |

Each new public plugin release has a distinct version. Older releases
shared `2.0.0-dev.0`. Compare the enabled files with the reviewed source
if the revision is ambiguous. An installation report cannot prove that
the current conversation loaded that code. Follow the selected host’s
[installation guide](CONNECT.md#prepare) before repairing an older copy.

**Output.** stdout carries exactly one JSON line; progress goes to stderr:

```json
{"command": "install", "ok": true,
 "source": {"kind": "git", "value": "https://...", "ref": null},
 "hosts": {
   "claude-code": {"ok": true, "installed": true, "enabled": true,
                   "marketplace": {"source": "git", "value": "https://...", "ref": null},
                   "steps": [{"command": "claude plugin marketplace add ...", "ok": true}]},
   "codex": {"ok": true, "installed": true, "enabled": true, "hooksTrusted": true,
             "marketplace": {"source": "git", "value": "https://..."}, "steps": [...]}}}
```

A failed host has `"ok": false` and `"error"` (the command and the last lines it
printed, or that it timed out); a host not on `PATH` has `"skipped": "not on
PATH"`. `source` is `null` for `check` and `uninstall` without `--source`.

**Exit status.** 0: done (for `check`: every host installed, enabled and, for
Codex, its hooks trusted). 1: a host failed, a named host is not on `PATH`, no
host was found, or (for `check`) something is not in place. 2: bad usage; stdout
is then `{"ok": false, "error": "..."}`.

**Repeating is safe**: each command first reads what is there and changes only
what differs. **It does not hang**: host commands run with stdin closed, git with
`GIT_TERMINAL_PROMPT=0` and `ssh -o BatchMode=yes` (a private repository needs a
key or credential helper that asks nothing), and every command is killed after
`--timeout`. Codex commands run with the `remote_plugin` feature off for that
call (nothing is written): with it on, `codex plugin list` of a signed-in
account also fetches the remote plugin catalogue, and was measured still
waiting on it after 25 seconds, with no time limit of its own. `codex plugin list
--marketplace everos2` does not fetch it either.

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` point it at another host configuration
(that is how it was tested).

### Choosing a marketplace

Use [EverMind-AI/everos2-plugins](https://github.com/EverMind-AI/everos2-plugins)
for public installs and updates. If you previously registered the engine
repository, switch to the plugin repository before updating. For local
development, point the marketplace at the absolute path to the repository root.
An isolated network can use the [engine-hosted bundle](CONNECT.md#prepare).

### By hand, from a local directory

`MP` is the absolute path of this directory. Every command exits 0 on success.

```bash
claude plugin marketplace add "$MP"                     # again: exit 0, "already on disk"
claude plugin install everos@everos2 --scope user --json  # again: exit 0, "already installed"
# status
claude plugin list --json        # an entry with "id": "everos@everos2", "enabled": true
claude mcp list                  # optional, starts the server: "plugin:everos:everos ... ✔ Connected"
# uninstall (a second run exits 1 with "not found")
claude plugin uninstall everos@everos2 --scope user
claude plugin marketplace remove everos2
```

For a local source, compare the enabled copy with `$MP/claude-code`.
[Claude Code’s active interface](claude-code/INSTALL.md) determines whether
a refresh can load changed tools or a new session is required.

```bash
codex plugin marketplace add "$MP"            # again: exit 0, "already added"
codex plugin add everos@everos2               # again: re-copies the plugin
# Review pending hooks in Codex when prompted.
# status
codex --disable remote_plugin plugin list --marketplace everos2 --json   # "installed": [{"pluginId": "everos@everos2", "enabled": true, ...}]
node "$MP/scripts/codex-trust-hooks.mjs" --check   # exit 0: all six trusted; 1: not
# update after the plugin changed
codex plugin add everos@everos2
# uninstall
codex plugin remove everos@everos2
codex plugin marketplace remove everos2       # a second run exits 1, "not configured"
```

**Hook trust.** New or changed hooks may need [review](codex/INSTALL.md).
A working connection does not prove automatic memory is running. Guided setup
leaves this decision to the user. The separate maintenance commands
`install.mjs install`, `install.mjs update` and `codex-trust-hooks.mjs`
can request trust through `codex app-server`
(no model call): `hooks/list`, then `config/batchWrite` of
`hooks.state."<key>".trusted_hash`. Codex retains these entries in `config.toml`
after an uninstall. Leave manual trust decisions to the user.

The MCP server needs nothing more: Codex starts it with only the variables named
in `env_vars` (`EVEROS_AUTH__CLIENT_CONFIG`, `EVEROS_URL`, `EVEROS_KEY`,
`EVEROS_PROFILE`, `EVEROS_PLUGIN_CONFIG`, `EVEROS_PLUGIN_TIER`, `EVEROS_PLUGIN_TRACK`, `EVEROS_CLOUD_URL`, `EVEROS_CLOUD_WEB_URL`, `CODEX_HOME`, `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`) plus its defaults.
An explicit desktop or CLI hint selects the instructions to show. Ambiguous
or missing hints show both paths. The hint never authorizes a hook.

## Verification

For development, use Node.js 24, Python 3.12 and Git. From a clean checkout,
run the following commands in a POSIX shell. These are test dependencies.
Users installing a plugin can follow [Connect](CONNECT.md) directly.

~~~sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r tests/requirements.txt
npm ci --ignore-scripts --prefix scripts
npm test
~~~

[GitHub Actions](.github/workflows/plugins.yml) runs the same checks on pull
requests and pushes to `main`. `npm run check` verifies generated packages.
`npm run test:js` covers architecture and JavaScript hosts. `npm run test:python`
covers Hermes and shared behavior contracts. Fixtures exercise the protocol
locally. A passing suite does not establish compatibility with a particular
running server or prove that a live assistant invoked a hook.

After editing shared sources, run `npm run build` and inspect the generated
changes before testing. [Source ownership](ARCHITECTURE.md#where-to-make-a-change)
and [publishing](RELEASING.md) describe what belongs in a release.

### Distribute one agent

Each agent directory contains its runtime files. Copy the entire directory,
including hidden manifests, or export a clean copy from a commit. From the repository root, choose the directory name in the table above.

```bash
host=codex
out=$(mktemp -d)
git archive --format=tar HEAD "$host" ":(exclude)$host/tests" | tar -xf - -C "$out"
echo "$out/$host"
```

The exported directory needs its host runtime and an EverOS connection.
For managed desktop hosts, include `scripts/install.mjs` alongside the
exported directory for setup. The installed runtime is self-contained.
Marketplace installs also need the hidden marketplace manifests from the repository root alongside the agent directories.
The workspace history CLI, developer tests and sync script stay in the checkout.
