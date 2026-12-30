# EverOS 2.0 for Doubao Work on macOS

## 1. Check this Mac

Use Node.js 20+ and the macOS ZIP utility in the trusted plugins directory.
Use Node.js 24+ for all supported history formats.
Run `node scripts/install.mjs check --hosts doubaowork`. A successful
`manual_setup` result verifies local files only. Keep working installations,
disabled settings, identities and other connectors intact.

**Known limitation.** The current [Doubao Hooks specification](https://open.doubao.com/document/plugin-docs-center/04-hooks/integration-and-development-spec.md)
excludes extra model context from Hook output. `UserPromptSubmit` can inspect
or block a request. Returning `additionalContext` or plain text cannot supply
the model with memories. Automatic capture and explicit MCP lookups worked
on Doubao Work 2.41.19 for macOS. For earlier decisions, ask Doubao to search
EverOS and cite the original session.

The desktop tests bypassed search and returned a random ID from the hook.
Auto and DeepSeek V4.1 Flash each scored 0/4 across the four output formats
and 1/1 when the ID appeared in the user message. The adapter skips automatic search on this host.

## 2. Install or update only if needed

1. For a missing installation run `node scripts/install.mjs install --hosts doubaowork`.
   For an older managed copy run `node scripts/install.mjs update --hosts doubaowork`.
   Preserve local edits. The installer
   prepares the runtime, a connector definition and a personal plugin ZIP in
   `~/.local/share/everos2/doubaowork-desktop/`. It leaves your desktop
   preferences and any other connectors alone.
2. In Doubao Work, open the custom connector editor. Create or update
   `everos` using stdio. Copy the command and single argument from
   `mcp.json` in that directory. Leave the key and headers blank. The
   bridge uses the current EverOS connection. Leave any review to the user.
   Check for `everos_join` and call `everos_status` with `view="onboarding"` when supported (otherwise `{}`) in this chat.
   Continue the request as soon as the tools work, even if capture is limited.
3. Keep deliberate capture restrictions. Avoid duplicate registrations. Upload
   `everos-doubaowork.zip` through the desktop personal plugin uploader.
   The tested `dbx upload --source personal` endpoint rejected hooks.
   The ZIP contains the hook launcher and four skills. It contains no
   credentials or local connector settings. The new ZIP enables filtered
   tool recording. Keep it disabled if command arguments or text results
   must stay local. Install the local runtime on
   each Mac where you want hooks to work.

## 3. Verify this chat

Compare `automation.loaded_version` with the intended release in
[CONNECT.md](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md#prepare).
If the active tools are stale, preserve progress and open a new chat in the
linked Git checkout as needed. Recheck the enabled connector and status.
Never write an invitation file or script. Resume the original request.

Check the recording scope. Eligible prompts and final replies can
become visible to project members. In `all` mode, project activity can
also show the assistant, Git branch and changed file names, including
untracked files. Activity reports exclude prompt text. If the workspace
changes, start a new chat. An unlinked workspace can record only when personal recording
outside projects is permitted. A Doubao project number cannot identify an
EverOS project.

### Accept a handoff in a new chat

Ask the EverOS connector to list your pending handoffs in the linked project.
Doubao Work has no startup hook for a blank chat. To keep an existing topic
separate, send `新对话接手`, `新会话接手` or `新对话接受` as a message on its
own. For several pending tasks include the ID, for example
`新会话接手 task:t1`. A greeting, a question or `接手` alone never opens a chat.

The personal plugin blocks the source message and checks the current account,
project and pending handoffs. On macOS it requests a new Doubao Work chat via
the [official local deep link](https://open.doubao.com/document/plugin-docs-center/build/mcp-server-development/plugin-development-spec/doubao-deep-link-and-direct-navigation).
Only the verified EverOS project and task IDs enter the fixed draft. PC
requires you to send it yourself. The link cannot select a workspace or
confirm that a new chat opened. Check the account, original project folder
and enabled EverOS connector first. If necessary open a new chat in that
folder and paste the last line of the source message's blocking notice.

Send the unchanged draft as the **first message**. The hook rechecks the
project and pending assignment. The new chat must verify the recipient,
pending status and absence of a holder on the board and task details before
claiming with its own session. The source chat never claims the task.
If verification fails, check the assignment again before retrying.

## 4. Troubleshoot only on request

To verify capture, check the original via `read` with its session reference.
Doubao sessions use the `dbw-` prefix for ordinary IDs. While extraction is
pending, `memory_search` with the project ID, `track="work"` and
`types=["message"]` can also find the turn. After extraction the pending
rows leave search. A successful write checks whether consolidation is due
under the shared `plugin.json` settings.

`UserPromptSubmit` verifies recording permission and pairs the pending prompt with its turn ID.
`Stop` matches the final answer by session and turn, then checks permission
again. Pending prompts are stored in private session state until success.
Abandoned entries expire for capture after one hour and are pruned on the
next authorized turn in that session. At most 20 are retained. A literal
`everos off` pauses capture for the session. The separate
MCP connector remains available. Disable it in the desktop for complete
disconnection.

**Tool capture.** In addition to the prompt and reply, the current ZIP
records completed tool calls and their text results. The hook reads the
main agent's local `assignment.md` and `trajectory.jsonl` files. It checks the
prompt, agent and previous file contents before associating a new segment
with a turn. If the files are missing, change unexpectedly or do not identify
that turn, the hook omits the tool data. Reasoning, unpaired results and
subagents are excluded. Sensitive arguments and memory lookup results are
filtered. Memory maintenance calls can exclude the whole turn. Treat all
recorded content as potentially visible to the project.

**History.** Ask for a preview of Doubao Work history only. The skill uses
`--source doubaowork`. The engine must recognize this source before starting
an upload. Only select sessions you want to share. The adapter reads
`.sessions` in the native agent workspace and checks the conversation ID
against local workspace metadata in `sdk_storage/log/saman_frontend_*.log`
under `~/Library/Application Support/DoubaoWork/`. Log lines are never used
as conversation text. Missing or conflicting metadata, multiple assignments
with no reliable turn boundaries and restricted turns prevent import.
A session already processed by a live hook is blocked to avoid duplicate
messages. A `partial` preview entry has completed tool activity but no local
final reply. Message order within an offline turn uses the assignment time
plus offsets because the tool rows have no timestamps. No prior chat is
imported on install. These local file formats were observed on version 2.41.19.

**Optional event test.** The separate `everos-doubaowork-events.zip`
diagnostic registers the four documented events.
Install it separately for a short test. It writes only event names and
timestamps to `~/.everos-doubao-events.jsonl` (up to 256 KiB). Remove the
diagnostic plugin when done. A missing event is inconclusive unless its
trigger occurred. The main plugin only requires UserPromptSubmit and Stop.

The desktop accepted all seven event names. Only the four documented events
fired in testing, namely `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `Stop`.
The current protocol does not include `SessionStart`, `SessionEnd` or
`PreCompact`. The frontend metric `on_message_session_end` does not signal a
plugin event. `Stop` marks the end of a turn. It does not close the session.

- **Uninstall** by removing the personal plugin and its dedicated connector
  in Doubao Work, then running `node scripts/install.mjs uninstall --hosts doubaowork`.
  This removes the managed runtime and keeps session state, connection
  settings and previously saved memories.

Never include keys in the connector or the ZIP.
