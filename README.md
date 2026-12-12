# EverOS 2.0 Plugins (`EverMind-AI/everos2-plugins`)

> **Early-Access Plugins Repository** — zero-dependency plugins for **all 8 supported coding agents** in one GitHub repository (no npm/PyPI publishing required).

## Quick Install (All 8 Coding Agents)

After installing the plugin for your agent, open a new session and paste your EverOS invite code (`evr-inv-...`) — the agent will call `everos_join` to save your credentials to `~/.config/everos2/client.json` (`0600`) without exposing the issued key to the model.

| Agent | Directory | Install from GitHub (`EverMind-AI/everos2-plugins`) | Notes |
|---|---|---|---|
| **Claude Code** | `claude-code/` | `claude plugin marketplace add EverMind-AI/everos2-plugins`<br>`claude plugin install everos@everos2 --scope user` | Or directly from your HTTPS engine: `claude plugin marketplace add https://<engine>/plugins/marketplace.json` |
| **Codex** | `codex/` | `codex plugin marketplace add https://github.com/EverMind-AI/everos2-plugins`<br>`codex plugin add everos@everos2` | **Important**: Codex installs hooks untrusted — run `/hooks` in Codex and trust EverOS hooks (or run `node scripts/codex-trust-hooks.mjs`). Re-trust after plugin updates. |
| **Cursor** | `cursor/` | Cursor IDE: `/add-plugin` with `https://github.com/EverMind-AI/everos2-plugins` (uses `.cursor-plugin/marketplace.json`)<br>`cursor-agent` CLI: copy `cursor/` (including `mcp.json`, `mcp.js`, `hooks/`) into `.cursor/` and set `CURSOR_PLUGIN_ROOT` or absolute paths | Uses `.cursor-plugin/marketplace.json` + `.cursor-plugin/plugin.json` + `hooks/hooks.json` (v1) + `mcp.json`. |
| **Antigravity** | `antigravity/` | `agy plugin install https://github.com/EverMind-AI/everos2-plugins/tree/main/antigravity` | Uses `plugin.json` + `hooks.json` (`SessionStart`, deduplicated `PreInvocation`, `PreToolUse`, `Stop`) + `mcp_config.json`. Validated with `agy plugin validate --strict`. |
| **OpenCode** | `opencode/` | `git clone --depth 1 https://github.com/EverMind-AI/everos2-plugins ~/.everos2/plugins-repo`<br>Add `"plugin": ["file://{env:HOME}/.everos2/plugins-repo"]` (expand `$HOME`) to `opencode.json` | Native ESM plugin (`chat.message`, `experimental.chat.system.transform`, `tool.execute.before`, `session.idle`/`session.deleted`) + `everos_*` tools. (OpenCode treats non-`file://` plugin specs as npm packages, so use a local git clone + `file://` without npm.) |
| **Pi** | `pi/` | `pi install https://github.com/EverMind-AI/everos2-plugins` | Native Pi extension (`before_agent_start`, `tool_call`, `agent_end`, `session_shutdown`, `/everos` command, `registerTool`). |
| **DSH** | `dsh/` | `dsh plugin --profile tui add https://github.com/EverMind-AI/everos2-plugins` | Native Cordis bundle (`dsh.bundle` + `cordis.root.patch.yml`, `agent/created`, `agent/pre-step`, `tools/pre-execute`, `session/event`, `session/flush`, `agent/disposed`, `ctx.tools.register`). |
| **Hermes** | `hermes/` | `hermes plugins install EverMind-AI/everos2-plugins/hermes --enable` | Zero-dependency Python `MemoryProvider` (`prefetch`, `sync_turn`, `on_pre_compress`, `on_session_end`, `shutdown`, plus `everos_join`, `everos_status`, `everos_memory_search`, `everos_project_context`). |

Each gives its host memory backed by an EverOS 2.0 engine:

| When | What the plugin does | Engine call |
|---|---|---|
| Session start | one line: whether the session is uploaded and into which project, or, once, that memory is off (not connected, engine down, key refused, a managing key); in a project, the agent is told how to work beside the team (`<everos_team_rules>`: look for who is on it, take a board task with its session id, hand off, deliver) | `GET /api/v3/me`, `GET /sessions/{id}`, `GET /projects/{id}` |
| Every prompt | searches the memories the key may see and injects the best as context, with what the key's projects hold in collab (items, document passages, and the tasks on the board as who has them, whose agent is on them now or maybe, and their latest progress); what the last turn's activity report found (below) once per change, as `<everos_live_work>`; each gets at most half of the block, and what one leaves the other may take; the profile on the first prompt and every tenth, on the same search | `POST /memories/search` (`include_profile: true` for the profile) |
| Every finished turn | opens the session (agent `claude-code` / `codex`, anchors from the repository) and saves the turn with its tool calls; then, for a session in a project, reports what it works on: its branch, the files changed since the branch left its upstream (untracked included), and its first request; the engine answers with the live sessions changing the same files and, while the session holds no board task, the tasks it looks like | `POST /sessions`, `POST /memories/add`, `POST /collab/projects/{id}/activity` |
| Session end, before a compaction | ends the session so it is extracted now, and, at session end, its live activity | `POST /memories/add {messages: [], end_of_session: true}`, `POST /collab/projects/{id}/activity/end` |
| A command (below) | switches upload, reports status, or explicitly syncs full local history; answered by the hook, never by the model | none (on/status), `POST /memories/add {end_of_session: true}` (off); `GET /me`, `GET /sessions/{id}`, `POST /sessions`, `POST /memories/add` (sync) |
| Any time, by the agent | the engine's MCP tools (`memory_search`, `memory_get`, `memory_correct`, `memory_rules`, `raw_read`), but not `session_open` and `session_append`: they are for hosts without hooks, and here the hooks save the conversation already; `mcp.js` leaves them out of `tools/list` and answers a call of either with an error saying so | `POST /mcp` through `mcp.js` |
| Any time, by the agent, in a collab project with the tools on | the collab tools (below) | `POST /mcp` through `mcp.js`, with the project directory's anchors |

- **Who and where.** The engine address and key come from
  `~/.config/everos2/client.json` (the profile `EVEROS_PROFILE` names, else the
  file's `current` one, each `{"url", "key", "subject"}`; the earlier flat form
  is the profile `default`. Written by the `everos_join` tool or the desktop app), read
  on every hook, so connecting needs no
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

To connect a machine with an invite code (`evr-inv-...`) or join another project,
paste the code or full invitation into a new session so the agent calls the
**`everos_join`** tool (always exposed by all adapters; it writes
`~/.config/everos2/client.json` with mode `0600` and never returns the secret
key to the model).

Five hook commands control upload and report status for that session only, typed in the session:

| Claude Code | Codex (a skill, picked with `$`) | Either host | What it does |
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
It has a 25-second budget inside the 30-second prompt hook timeout; if only
part of a long transcript is synced, repeat the command to retry safely.

The UserPromptSubmit hook answers a command and stops the prompt there
(`continue: false`): no model sees it, and the host shows the answer as
"Operation stopped by hook: EverOS: ..." (Claude Code) or "Hook stopped"
(Codex). Codex has no plugin slash commands (an unknown `/x` is refused before
any hook runs), hence the skills; their text only tells the model the hook did
not run. The switches are kept in the session's state file in the host's
plugin data directory (`plugins/data/everos-everos2/state/<session>.json` under
`~/.claude` or `~/.codex`), on this machine only: what is not to leave the
machine is never sent. A switched session's file outlives the 30-day sweep.

Not here: a default for every session (each session starts uploaded), and
"remember nothing, but recall" (off turns both off). The MCP bridge sends the
directory's anchors with every tool call whatever the session's project: a
collab tool called without a `project_id` in a session opened outside the project
still defaults to that directory's project.

## Collab tools

When the key's subject is a member of a project whose admin switched collab's
MCP tools on (`PUT /api/v3/collab/projects/{id}/mcp {"on": true}`), the engine
lists twenty more tools; otherwise they are not listed at all. Their names are
those of the earlier collab client, so skills written for it keep working:

| Tool | What it does | Required |
|---|---|---|
| `navigation` | what a session should know before it starts: overlapping sessions, your tasks, rules, open disputes, what changed | — |
| `search` | search the team's project memory and its sources | `query` |
| `current` | current value and history of one property of one thing | `entity`, `attr` |
| `read` | one page of the team's memory in full (by name or entity id): its notes with the passage each rests on, each source once, and the sources that name the page without a note on it (`mentioned_in`) | `entity` |
| `source` | open passages of the project's sources: by id (a note's `chunk_ref`, a `mentioned_in` passage, a search hit) or a source's passages in order | `chunks` or `source_id` |
| `cards` | open dispute and drift cards | — |
| `resolve` | rule on a card: pick, keep_split, acknowledge, dismiss, reject | `card_id`, `action` |
| `inbox` | proposed items and tasks waiting for a person | — |
| `decide` | confirm or reject an inbox entry | `id` |
| `push` | push one item (decision, fact, rule, experience...) to the team | `entity`, `value` |
| `retract` | retract an item you pushed | `origin_id` |
| `tasks` | the project's tasks, and those agents proposed | — |
| `task_brief` | the hand-off for a task before working on it | `id` (id or title) |
| `task_create` | propose a task (waits in the inbox) | `title` |
| `task_update` | change a task's fields and/or move its status | `id` |
| `task_handoff` | leave a hand-off when stopping before it is done | `id`, `summary` |
| `task_deliver` | record branch / commit / PR and move it to review | `id` |
| `wiki_index` | the project's compiled wiki as its memory: the landing page, every page's one-line description, and the baseline (snapshot, trust state, build mode, staleness) | — |
| `wiki_read` | one compiled page in full, by its path or id | `page` |
| `wiki_search` | search the compiled pages and the evidence they were written from | `query` |

Each takes an optional `project_id`. Left out, the engine uses the project of
the directory the host was started in: `mcp.js` sends that directory's anchors
(`X-EverOS-Anchors`, the same `git_remote` and `path` a session carries) with
every request, from `CLAUDE_PROJECT_DIR` or its working directory. Codex starts
the server in the plugin's own directory, which names no project, so there the
engine falls back to the caller's only collab project, or asks for
`project_id` naming the candidates. What each tool may do is what the person
may do: a viewer reads and cannot push.

Knobs (environment): `EVEROS_PLUGIN_RECALL_TIMEOUT_MS` (default 5000, 500-7000),
`EVEROS_PLUGIN_VERBOSE=1`, `EVEROS_PLUGIN_DEBUG=1` (writes `debug.log` in the
host's plugin data directory).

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

One script installs, updates, removes or checks both plugins. Node 20 or later,
no dependencies. Once installed, teammates paste their invite code (`evr-inv-...`)
into a new agent session so the agent calls `everos_join` (no backend checkout needed).

```bash
node scripts/install.mjs install                  # from this checkout
node scripts/install.mjs install --source EverMind-AI/everos2-plugins  # from the git repository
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

### From the git repository, without a checkout

Both hosts take the repository's GitHub URL as a marketplace directly:

```bash
REPO=https://github.com/EverMind-AI/everos2-plugins
claude plugin marketplace add EverMind-AI/everos2-plugins
claude plugin install everos@everos2 --scope user
codex plugin marketplace add "$REPO"
codex plugin add everos@everos2
```

A branch or tag: `"$REPO#<ref>"` for Claude Code, `--ref <ref>` for Codex. The
Codex hooks still have to be trusted (below); `install.mjs` does all of it, and
can be fetched on its own and run with `--source "$REPO"`.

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
`EVEROS_PROFILE`, `CODEX_HOME`) plus its defaults.
