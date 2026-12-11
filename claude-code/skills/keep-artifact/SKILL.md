---
name: keep-artifact
description: Keep a claude.ai artifact (a link like https://claude.ai/artifact/... or https://claude.ai/code/artifact/...) in the team's EverOS memory as a document of the project, so teammates and their agents find it and cite it. Use when the user shares such a link and asks to save it, keep it, add it to the team or project memory, or share it with the team. Artifacts Claude Code publishes are kept automatically; this is for ones made elsewhere, such as on claude.ai.
---

# Keep a claude.ai artifact in the team's memory

In a personal-only session, do not upload artifacts or follow these project
steps. Start a new project session to keep an artifact for the team.

A page published from this Claude Code session is kept for you by the plugin's
hook: do nothing for those. This skill is for an artifact made somewhere else,
usually in a claude.ai conversation, that the user wants the team to have.

## Steps

1. **Read the artifact** with the Artifact tool: `action: "read"` and the link
   as `url`. The result says where it saved the page. Only an artifact the user
   owns or may edit ("writer") comes back as the page itself; one someone else
   shared comes back as a summary. Do not keep a summary as the document: tell
   the user that only its owner can keep it, or that they can ask for edit
   access.
2. **Pick the project.** `everos api GET /me` lists the user's projects. Use the
   one this repository belongs to; when more than one could fit, ask. With no
   project the document is the user's own, which the team does not see.
3. **Upload it**, the link as both its id and its source, so that keeping the
   same artifact again replaces the document instead of adding a second one:

   ```bash
   everos docs put <saved page> --title "<its title>" --project <project id> \
     --source-type claude_artifact --external-id <link> --source-url <link>
   ```

   The command prints the document. `replacing: true` means an earlier version
   was there and this one replaces it once read.
4. **Tell the user** what was kept, under which title and in which project. A
   document is read in the background; the team finds it once it is `ready`,
   and what it supports in the team's memory links back to the artifact.

## When it fails

- `everos: which engine, and with which key?`: this machine is not connected;
  paste an invite code (`evr-inv-...`) so the agent calls `everos_join`, or connect from the EverOS desktop app.
- `403`: the user may not write to that project, or the document is someone
  else's to replace. Say so; do not upload it under another project.
- `409`: the previous version is still being read. Wait a few seconds and run
  the same command again.
- `415`: the page is of a type the engine does not read. Only the page (HTML or
  Markdown) is kept, never the other files of a multi-file artifact.
