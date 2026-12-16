---
name: import-history
description: Import this workspace's recent local coding sessions into EverOS, or check or resume an earlier import. Use after joining when the user chooses to backfill history, or later for requests such as "import the last 2 days", "import the last 5 days", "check import progress", or "resume an import". Joining alone does not authorize an import.
---

# Import recent workspace history

Use this plugin's bundled `scripts/history.mjs`, relative to this SKILL.md.
Run it with the host's existing shell tool and `--host claude-code`.
Do not add an MCP tool, invoke another plugin's script, or ask the user to
install the full EverOS CLI. Check for Node.js first; if missing, explain the
runtime requirement without claiming an import started. Node.js 24+ supports
compressed Codex logs and the Antigravity index.

The initiating host is claude-code. The supported history sources are Claude
Code, Codex and Antigravity. Do not claim that all eight hosts have history
parsers. The program reads local logs; do not paste whole transcripts into the
conversation or infer project ownership from their text.

## Start

1. Use the user's actual current workspace directory, not this plugin's directory.
   Accept the user's requested whole number of days from 1 through 7.
   Interpret natural expressions such as "the last two days" or "the past week"
   as 2 or 7 days. If the range is missing, ask how many recent days (up to 7).
   For a range over 7 days, explain the limit and ask whether to use 7; do not
   silently truncate it. Joining alone needs only an optional reminder: no
   mandatory choice or explicit "skip", and no import without confirmation.
   An onboarding invitation's project is not a default destination.
2. Run `node "<skill-dir>/scripts/history.mjs" preview --host claude-code --workspace "<workspace>" --days 7`
   (replace `7` with the requested number of days). This only previews. Explain that eligibility is
   based on last activity and that whole sessions as of the scan are included,
   including older messages.
3. Show the program's per-session proposed destinations and any blocked or
   ambiguous sessions. Existing bindings cannot move. Ask the user to confirm
   the selection and resolve ambiguous destinations; do not silently assign
   them to the invitation project. A blocked session needs a fresh preview.
4. Write a local choices JSON file using a file-writing tool, containing the
   confirmed selections: `[{"source_key":"...","destination":"personal"}]`
   or `{"source_key":"...","destination":"project","project_id":"..."}`.
   Omitted sessions are unselected; `"destination":"skip"` is also supported.
   Keep identifiers exact and quote shell paths correctly.
5. Run `node "<skill-dir>/scripts/history.mjs" start --host claude-code --preview "<preview_id>" --choices "<choices-file>"`.
   Report the returned batch ID. Upload continues in a local background worker;
   do not wait in a long polling loop or say that extraction is complete.
   If registration loses its response, repeat the same preview and choices.

## Check or resume later

- List recent imports: `node "<skill-dir>/scripts/history.mjs" status --host claude-code`.
- Read one: append `--id "<batch-id>"`.
- Resume only when asked: `node "<skill-dir>/scripts/history.mjs" resume --host claude-code --id "<batch-id>"`.
  Resume requires the initiating device's local checkpoint and connection.
  A status query itself does not restart uploading.
- If the engine does not support the API, explain that it needs an upgrade;
  do not fall back to a foreground personal-only upload.

Render the returned facts in the user's language. A short text snapshot is
enough: "Uploaded 12/20 sessions; extraction completed 8/12; last update …".
Use `upload` and `extraction` separately; never invent a percent, ETA or progress
bar. State offline/failed items and the original-device resume instruction.
Interpret `consolidation.state` literally:
- `pending`: consolidation has not been successfully submitted yet; it may
  be waiting or retrying. A null `task_id` does not confirm a submission.
- `submitted`: say "Memory consolidation was requested." This confirms the
  request, not completion of the model job or creation of new memories.
- `not_applicable`: say consolidation does not apply; use the returned reason
  if present. Do not invent a cause from a session's existing binding or age.
- `failed`: say the request failed and the batch can be resumed to retry it.

Consolidation is not a third progress stage; the import does not wait for its
model job. Describe extraction's `not_applicable` as saved without extraction,
using only a returned reason. The same progress is available under Import
history on the existing Sessions page in the desktop and web clients.
