# EverOS 2.0 plugins for Codex and other coding agents

**Connect EverOS Cloud to Codex** · [Official step-by-step guide for agents](CONNECT.md)

**Personal setup.** On a new machine, paste this into Codex. The link
helps Codex find the 2.0 plugin even when search suggests an older integration.

```text
Connect me to EverOS2.0 https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md
```

You can also copy the setup prompt from your Memory Space. Confirm installation
if prompted, then sign in, choose your space and approve the matching request.
You do not need to paste an API key.

**Joining a team or project?** Paste the private invitation prompt into
Codex instead. If you received only a team link, open it in your browser
and choose **Copy invite prompt** if available, or ask the sender for the
prompt. Keep your invitation out of search queries.

**For agents.** Follow [CONNECT.md](CONNECT.md). Check `everos_status`,
install `everos@everos2` with permission if missing and verify the intended
space after approval. Pass invitations intact to `everos_join`. Only use
`{"code":"cloud"}` for an unconfigured Cloud connection without an invite.
Existing team members can select their team during browser approval.

This is the early-access **EverOS 2.0** marketplace from EverMind.
Use [the Cloud setup guide](CONNECT.md) for a first connection or
[the invitation and OSS instructions](CONNECT.md#invitations-and-self-hosted-everos)
for an existing link or self-hosted server. Keep existing profiles intact.

## Agent Onboarding (Install + Single-Session Bind)

Pick the installer for your host. If the tools are not visible after
installation, see [the Codex same-session fallback](CONNECT.md#same-session-fallback).
The plugin handles credentials locally. Never ask for a raw API key or
send a private invitation to a search engine.

If the user already provided an invitation, use the original input with
`everos_join` in this session. Do not ask them to paste it twice. If the
tool is missing after installation, use the installed adapter locally
(`node hooks/scripts/lib/join.js --stdin` for JavaScript adapters or
`python3 client.py --stdin` for Hermes). Keep secrets out of shell arguments.

| Agent | Directory | Install from GitHub (`EverMind-AI/everos2-plugins`) | Notes |
|---|---|---|---|
| **Claude Code** | `claude-code` | `claude plugin marketplace add EverMind-AI/everos2-plugins`<br>`claude plugin install everos@everos2 --scope user` | Intranet fallback: `claude plugin marketplace add https://<engine>/plugins/marketplace.json` |
| **Codex** | `codex` | `codex plugin marketplace add https://github.com/EverMind-AI/everos2-plugins`<br>`codex plugin add everos@everos2` | [Connect to Cloud](CONNECT.md) with browser approval. Review automatic capture separately in `/hooks`. |
| **Cursor** | `cursor` | Cursor IDE: `/add-plugin` with `https://github.com/EverMind-AI/everos2-plugins` (uses `.cursor-plugin/marketplace.json`)<br>`cursor-agent` interactive CLI: use the project installation below; native `--plugin-dir` has a hook limitation on the verified version | Uses `.cursor-plugin/marketplace.json` + `.cursor-plugin/plugin.json` + `hooks/hooks.json` (v1) + `mcp.json`. |
| **Antigravity** | `antigravity` | `agy plugin install https://github.com/EverMind-AI/everos2-plugins/tree/main/antigravity` | Uses `plugin.json` + `hooks.json` (`SessionStart`, deduplicated `PreInvocation`, `PreToolUse`, `Stop`) + `mcp_config.json`. Validated with `agy plugin validate --strict`. |
| **OpenCode** | `opencode` | `git clone --depth 1 https://github.com/EverMind-AI/everos2-plugins ~/.everos2/plugins-repo`<br>Add `"plugin": ["file://{env:HOME}/.everos2/plugins-repo"]` to `opencode.json` | Native ESM plugin (`chat.message`, `experimental.chat.system.transform`, `tool.execute.before`, `session.idle`/`session.deleted`) + `everos_*` tools. (OpenCode treats non-`file://` plugin specs as npm packages, so use a local git clone + `file://` without npm.) |
| **Pi** | `pi` | `pi install https://github.com/EverMind-AI/everos2-plugins` | Native Pi extension (`before_agent_start`, `tool_call`, `agent_end`, `session_shutdown`, `/everos` command, `registerTool`). |
| **DSH** | `dsh` | `dsh plugin --profile web add https://github.com/EverMind-AI/everos2-plugins` (or local `dsh` path) | Native Cordis bundle (`dsh.bundle` + `cordis.patch.yml`, `agent/created`, `agent/pre-step`, `tools/pre-execute`, `session/event`, `session/flush`, `agent/disposed`, `ctx.tools.register`). |
| **Hermes** | `hermes` | `hermes plugins install EverMind-AI/everos2-plugins/hermes --enable` | Zero-dependency Python `MemoryProvider` (`prefetch`, `sync_turn`, `on_pre_compress`, `on_session_end`, `shutdown`, plus the full consolidated `everos_*` native toolset). |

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

> **Private / intranet fallback (Claude Code HTTPS only)**: a running engine also serves `/plugins/marketplace.json` (native HTTPS Claude Code marketplace) directly from this directory.

Each gives its host memory backed by an EverOS 2.0 engine:

| When | What the plugin does | Engine call |
|---|---|---|
| Session start | reports the upload switch, destination, configured memory mode/language, and engine AgentMemory strategy readiness. Project sessions receive team guidance when enabled (`all` mode). | `GET /api/v3/me`, `GET /api/v3/status`, `GET /sessions/{id}`, `GET /projects/{id}` |
| Every prompt | searches with the configured tier and track (by default `medium` and `work`), sending a structured context envelope with `before`, `cwd`, `compactions`, and `at` when AgentMemory is active, and injects relevant items in `<everos_memory>`. All 8 adapters render and deduplicate structured AgentMemory XML items across turns (cleared on compaction). In default `all` mode, personal and team items share the 6,000-token budget, and the profile is fetched on the first prompt and every tenth thereafter. Team activity uses a separate `<everos_live_work>` block. | `POST /memories/search`, `GET /memories?type=profile_item` |
| Every finished turn | opens the session (agent `claude-code` / `codex`, anchors from the repository) and saves the turn with its tool calls; then, for a session in a project, reports what it works on: its branch, the files changed since the branch left its upstream (untracked included), and its first request; the engine answers with the live sessions changing the same files and, while the session holds no board task, the tasks it looks like | `POST /sessions`, `POST /memories/add`, `POST /collab/projects/{id}/activity` |
| Session end, before a compaction | ends the session so it is extracted now, and, at session end, its live activity | `POST /memories/add {messages: [], end_of_session: true}`, `POST /collab/projects/{id}/activity/end` |
| A command (below) | switches upload, reports status, or explicitly syncs full local history; answered by the hook, never by the model | none (on/status), `POST /memories/add {end_of_session: true}` (off); `GET /me`, `GET /sessions/{id}`, `POST /sessions`, `POST /memories/add` (sync) |
| Any time, by the agent | the engine's consolidated MCP tools (`memory_search`, `memory_audit`, `read`, `memory_correct`, `memory_purge`, `memory_rule`), but not `session_open` and `session_append`: they are for hosts without hooks, and here the hooks save the conversation already; `mcp.js` leaves them out of `tools/list` and answers a call of either with an error saying so (OpenCode, Pi, DSH, and Hermes expose the matching `everos_*` native tools directly) | `POST /mcp` through `mcp.js` (or native tool calls) |
| Any time, by the agent, in a collab project with the tools on | the collab tools (below) | `POST /mcp` through `mcp.js`, with the project directory's anchors |

- **Who and where.** A new connection normally uses an assistant-specific
  `~/.config/everos2/assistants/<assistant>/client.json`. Existing shared
  `~/.config/everos2/client.json` profiles remain supported. The plugin reads
  the selected connection on every hook, so connecting needs no
  restart. `EVEROS_AUTH__CLIENT_CONFIG` names another file; `EVEROS_URL` /
  `EVEROS_KEY` override it. Identity is the key's subject. No key is ever written
  into the host's own config: the MCP server is `sh hooks/node.sh ../../mcp.js`, a stdio pipe to
  `<url>/mcp` that reads the same file.
- **Which project.** Each session is opened with the anchors
  `git_remote=<host>/<path>` (origin, normalised: no scheme, user, port or
  `.git`) and `path=<repository top level>`. The engine puts it in the one
  project of the caller's that holds a matching anchor, else in none (private).
  If the two anchors hit two projects (422), the remote alone decides. The
  engine normalises anchors too; the plugin normalises the remote first so that
  credentials in an https remote never leave the machine.
- **Repeats are harmless.** Every message carries a `message_id` from its
  transcript entry, so a hook that fires twice stores nothing twice.
- **One host session, one engine session.** The engine session id is the
  host's session id. Ending it (session end, compaction) queues its extraction;
  the host goes on after a compaction or a resume, and the next turn reopens the
  same session, to be extracted at the next end or when it goes quiet.
- **What the team sees of a session.** In a project, the session's branch,
  changed file names and first request (up to 300 characters) are shown to its
  members as live work for thirty minutes after its last turn; its transcript
  went to the project already. Nothing is locked: another session on the same
  files or task is told, not stopped. Switching upload off stops the reports too.
- **Recall deadlines.** If the engine runs out of time, the plugin reports a
  timeout even when the search returns HTTP 200. It still delivers available
  results and marks them as potentially incomplete. A completed search with no
  matches stays silent by default. Hermes exposes the outcome in `recall_status()`.
- **Fail-open.** Every hook exits 0 and stays silent on error, except one
  warning line per session: "memory is off" when the session starts without
  the engine, or "this prompt goes without memories" when a prompt's recall
  fails (the next prompt tries again).

## Upload, per session

Each session says at its start whether it is uploaded and where to: into the
project of its repository when one of the person's projects lists it,
otherwise uploaded into no project. Claude Code shows the line when the session
opens; Codex shows it with the first prompt (whose recall has then already been
sent).

For a new Cloud connection, an existing invitation or a self-hosted
server, follow the [agent connection guide](CONNECT.md).

### Import recent sessions with your agent

After connecting, ask your agent to import the last five days of sessions
from this workspace. You can choose any whole number of days from 1 to 7.
Joining alone never starts an import. Review each session's destination
before confirming. Existing bindings stay in place. A project invitation
does not determine where other sessions go.

The import-history skill uses a bundled Node.js script. All eight adapters
can start the workflow. Local history can come from Claude Code, Codex,
Antigravity, Pi, OpenCode, DSH, Hermes and Cursor CLI (Cursor IDE desktop
`state.vscdb` and Cursor CLI tool results are not included). Use Node.js 24 or
later for compressed Codex/DSH logs and SQLite indexes (Antigravity, OpenCode,
Hermes). The selected sessions are uploaded in full, including earlier messages.

Ask your agent for progress or open **Me → Sessions → Import history** in
a compatible web or desktop app. Resume an interrupted upload on the
original device. If the engine lacks the import API, upgrade it first.

### Sync a workspace from the terminal

Run `everos sync --list` in a workspace to preview local sessions. Use
`everos sync` for interactive selection, `everos sync --all` for every
eligible session, or repeat `--session ID`. The standalone equivalent is
`node scripts/history/index.mjs` with the same options.
Review the selected sessions and destination before confirming; press Enter to
cancel. `--dry-run` previews a selection offline. For automation, use `--yes`
with `--all` or explicit session IDs. The workspace CLI binds accepted sessions
to your personal space and skips known project sessions, disabled uploads and
private intervals. Close active sessions before uploading. Repeating a failed
run appends missing messages without duplicating those already stored.

Discovery uses the recorded working directory under the selected root.
It reads Claude Code project logs under `CLAUDE_CONFIG_DIR` (default
`~/.claude`), Codex rollouts including archived `.jsonl.zst` files under
`CODEX_HOME` (default `~/.codex`), Antigravity CLI workspace URIs from its
local conversation index (including AMUX profiles), Pi session JSONL under
`PI_CODING_AGENT_DIR` (default `~/.pi/agent`), OpenCode SQLite (`opencode.db`)
under `XDG_DATA_HOME` (default `~/.local/share/opencode`), DSH plain and
multi-frame `.jsonl.zstd` logs under `DSH_HOME` (default `~/.dsh`), Hermes
SQLite (`state.db`) segments under `HERMES_HOME` (default `~/.hermes`), and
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
from the colon-prefixed hosts. The seven JavaScript adapters also retain the
plain-text `everos off` / `on` / `personal` / `status` / `sync` aliases.

| Claude Code | Codex (a skill, picked with `$`) | Text alias | What it does |
|---|---|---|---|
| `/everos:off` | `$everos:off` | `everos off` | Nothing of this session is sent from now on: no recall (the prompt would be the query), no saving, no seal, no artifact, and the agent's calls of the plugin's MCP tools are refused (a `PreToolUse` hook). What was sent before stays; the session is ended at once, so that it is extracted as usual. |
| `/everos:on` | `$everos:on` | `everos on` | Sent again from the next message, into the same session (it reopens). What was said while it was off is not sent. |
| `/everos:personal` | `$everos:personal` | `everos personal` | Locks this session to personal space without backfilling history and disables project/collab tools for this session. |
| `/everos:status` | `$everos:status` | `everos status` | The line the session started with, as it is now. |
| `/everos:sync [project]` | `$everos:sync [project]` | `everos sync [project]` | Explicitly upload the full local history, including messages from before installation or while off, and enable subsequent uploads. Optionally bind this session to a project. Repeating sync is idempotent. |

Use `sync` without an argument to backfill the current session in its existing
destination. To choose a project, pass its exact id or case-insensitive name,
for example `/everos:sync "Project B"` or `$everos:sync 'Project B'`.
Read-only projects are refused; ambiguous names require an id. The explicit
binding persists for subsequent turns and resumed sessions, even in a directory
whose anchors point elsewhere.

A session already stored in another project or in personal space cannot move
in place. Forget the session in the EverOS Console first, then run
`sync <target project>` to reopen it there and re-upload its local history.
`on` only resumes future uploads and never backfills; only `sync` grants that
permission. Sync excludes the plugin's control commands from uploaded history.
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

Not here: a default for every session (each session starts uploaded), and
"remember nothing, but recall" (off turns both off). The MCP bridge sends the
directory's anchors with every tool call whatever the session's project: a
collab tool called without a `project_id` in a session opened outside the project
still defaults to that directory's project.

## Collab tools

For a self-contained question, skip memory search. For personal history or
preferences use `memory_search(query=...)`. A repository alone does not imply
that team information is needed.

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
and say whether to preview, continue or transfer it. A transfer shares the
task brief. Push the relevant branch separately so a teammate can check out
the same code. See [在 Codex 里交接编程任务](handoff.zh-CN.md).

## Plugin configuration (`plugin.json`, shared by all 8 hosts)

All 8 host plugins (Claude Code, Codex, Cursor, Antigravity, OpenCode, Pi, DSH,
and Hermes) share one user config file at `~/.config/everos2/plugin.json` (read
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
| `lang` | `"auto"`, `"zh"`, `"en"` | `"auto"` | Template language for AgentMemory XML headings/dates. `"auto"` detects Chinese vs English from AgentMemory items (falling back to the current prompt). |
| `consolidate_auto` | `true`, `false` | `true` | Automatically triggers `POST /api/v3/memories/consolidate` when the caller's newly extracted leaf memories (`state`, `experience`, `constraint` — excluding container nodes and consolidation outputs) reach `consolidate_count` (default `200`), or reach `consolidate_idle_count` (default `30`) after strictly more than `consolidate_idle_ms` (default 4 hours) with no recorded activity across hosts (`~/.config/everos2/consolidate-state.json`). |

All eight hosts use the same search defaults. Set `EVEROS_PLUGIN_TIER` or `EVEROS_PLUGIN_TRACK` to override the file. Invalid settings fall back to the built-in defaults. A manual call can override either value for one search, for example `memory_search(query="release plan", tier="heavy", track="work", project_id="current")`. Use `everos_memory_search` on native hosts. Omit `project_id` for personal results only. Invalid manual choices are rejected.

The memory block has a 6,000 estimated-token budget. The zero-dependency estimator is calibrated on complete blocks with `o200k_base` and `cl100k_base`. Actual counts can differ on specialized text, including rare Traditional Chinese terms. The separate live-work block has its own budget.

Knobs (environment overrides):
- The seven JavaScript adapters allow up to 160 estimated tokens per project document excerpt by default. Set `EVEROS_PLUGIN_LONG_DOCUMENTS=0` to restore the 80-token limit. The limits for personal memories, team Items and the whole block stay the same.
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

One script installs, updates, removes or checks the Claude Code and Codex plugins. Node 20 or later,
no dependencies. To finish setup, [connect with your browser or an invitation](CONNECT.md).

```bash
node scripts/install.mjs install                  # from this checkout
node scripts/install.mjs install --source "$REPO"  # from the git repository
node scripts/install.mjs check
node scripts/install.mjs update
node scripts/install.mjs uninstall
```

```
node install.mjs <install|update|uninstall|check> [--hosts claude-code,codex]
                 [--source <directory | git URL | owner/repo>] [--ref <branch or tag>]
                 [--timeout <seconds>] [--quiet]
```

| Option | Meaning | Default |
|---|---|---|
| `--hosts` | which hosts, comma-separated: `claude-code`, `codex` | each whose CLI (`claude`, `codex`) is on `PATH`; a named host that is not there fails the run |
| `--source` | a directory holding the marketplace manifests (this directory, or the repository root), or the repository's git URL (`https://...`, `ssh://...`, `git@host:path`) or GitHub `owner/repo` | the directory above the script: this one in a checkout, the copy the desktop app ships |
| `--ref` | branch or tag of a git source | the remote's default branch |
| `--timeout` | limit for each host command, after which it is killed with what it started | 120 |
| `--quiet` | no progress lines on stderr | progress on |

| Command | Claude Code | Codex |
|---|---|---|
| `install` | add marketplace `everos2` (removed and added again when it points at another source), install `everos@everos2` at user scope, enable it | add the marketplace (Codex replaces one of another source itself), install and enable the plugin, trust its hooks |
| `update` | `install`, then refresh a git marketplace and install the plugin again (keeping its data directory) | `install`, then `marketplace upgrade` of a git marketplace, copy the plugin again, trust the hooks again |
| `uninstall` | remove the plugin and the marketplace | the same; the hook trust entries stay in `config.toml` |
| `check` | writes nothing | writes nothing; also checks the hooks are trusted |

The plugin's version string does not change between commits, so a host's own
`update` keeps the copy it has; `update` therefore installs it again.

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

### From the public Git repository

```bash
REPO=https://github.com/EverMind-AI/everos2-plugins
claude plugin marketplace add "$REPO" --sparse .claude-plugin claude-code
claude plugin install everos@everos2 --scope user
codex plugin marketplace add "$REPO" --sparse .agents --sparse codex
codex plugin add everos@everos2
```

A branch or tag: `"$REPO#<ref>"` for Claude Code, `--ref <ref>` for Codex.
Trust the Codex hooks after installation or updates as described below.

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

Installed from a local directory, the plugin loads in place from
`$MP/claude-code`: edits take effect at the next session start (or
`/reload-plugins`), nothing to update.

```bash
codex plugin marketplace add "$MP"            # again: exit 0, "already added"
codex plugin add everos@everos2               # again: re-copies the plugin
node "$MP/scripts/codex-trust-hooks.mjs"      # trust the six hooks (see below)
# status
codex --disable remote_plugin plugin list --marketplace everos2 --json   # "installed": [{"pluginId": "everos@everos2", "enabled": true, ...}]
node "$MP/scripts/codex-trust-hooks.mjs" --check   # exit 0: all six trusted; 1: not
# update after the plugin changed
codex plugin add everos@everos2 && node "$MP/scripts/codex-trust-hooks.mjs"
# uninstall
codex plugin remove everos@everos2
codex plugin marketplace remove everos2       # a second run exits 1, "not configured"
```

**Hook trust.** Codex installs plugin hooks untrusted and does not run them; the
plugin then looks installed and remembers nothing. Since 0.167 the trust is
pinned to each hook's hash and the plugin's content hash, so every update makes
them `modified` until trusted again. `install.mjs` (and `codex-trust-hooks.mjs`,
the same step on its own) does what `/hooks` does, through `codex app-server`
(no model call): `hooks/list`, then `config/batchWrite` of
`hooks.state."<key>".trusted_hash`. Codex writes the entries into `config.toml`
itself; they stay there after an uninstall. Trusting is the user's decision:
run it as part of an install the user asked for.

The MCP server needs nothing more: Codex starts it with only the variables named
in `env_vars` (`EVEROS_AUTH__CLIENT_CONFIG`, `EVEROS_URL`, `EVEROS_KEY`,
`EVEROS_PROFILE`, `EVEROS_PLUGIN_CONFIG`, `EVEROS_PLUGIN_TIER`, `EVEROS_PLUGIN_TRACK`, `EVEROS_CLOUD_URL`, `EVEROS_CLOUD_WEB_URL`, `CODEX_HOME`) plus its defaults.

## Verification

The behavior suites and engine integration checks live in the source repository
and are excluded from this distribution. Check shared runtime files and the
Antigravity package from this checkout with:

```bash
node scripts/sync-shared.mjs --check
agy plugin validate antigravity --strict
```

## Maintaining the plugins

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
Marketplace installs also use the marketplace metadata at the repository root.
The workspace history CLI and sync script stay in the checkout.

### Change a shared file

Edit the file in any participating agent directory. From the repository root,
name the source host and the files you edited, then check all copies.

```bash
# After editing codex/hooks/scripts/lib/agent-query.js
node scripts/sync-shared.mjs --from codex agent-query.js
# After editing antigravity/hooks/scripts/lib/generic-capture.js
node scripts/sync-shared.mjs --from antigravity generic-capture.js
node scripts/sync-shared.mjs --check
```

The default command and `--check` are read-only. The script checks the selected
files before writing and stops if destination copies disagree. Resolve those
edits first, then commit all affected folders together. Register new modules
in the appropriate group in `scripts/sync-shared.mjs`. Remove obsolete copies
explicitly when renaming a module.

| Responsibility | Location inside a Node adapter |
|---|---|
| Context, search and delivery | `hooks/scripts/lib/agent-query.js`, `recall.js` |
| Token budget, XML and combined output | `hooks/scripts/lib/tokens.js`, `agent-memory.js`, `render.js` |
| State and locking | `hooks/scripts/lib/state-data.js`, `state.js` |
| Upload, confirmed positions, compaction and sync | `hooks/scripts/lib/session.js`, `progress.js`, `compaction.js`, `sync-history.js` |
| Cursor, Antigravity, OpenCode, Pi and DSH only | `hooks/scripts/lib/generic-*.js`, `native-tools.js`, `tool-guard-core.js` |
| Host-specific events and transcripts | Local entry points, `hook-io.js`, `transcript.js` and Codex's `native-memory.js` |
| Identity and command prefix | Host fields in `hooks/scripts/lib/constants.js` are preserved during sync |
| Other shared files | `skills/everos-manage/SKILL.md`, `skills/handoff/SKILL.md`, and `skills/project-memory/SKILL.md` sync separately for native tools (OpenCode, Pi, DSH, plus Hermes copy) and MCP (Claude Code, Codex, Cursor, Antigravity). All except Pi share `mcp.js` and `hooks/node.sh` |

Hermes maintains its Python implementation in `hermes/`.

This repository distributes the plugins maintained in the source project.
Public releases are synchronized manually.
