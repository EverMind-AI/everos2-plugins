---
name: project-memory
description: Use when the user asks about project architecture, conventions, past decisions, requirements, or team knowledge, or before starting unfamiliar work in a project connected to EverOS.
---

# Project memory

In a personal-only session, do not use project tools. In an ordinary chat
you can look up shared project knowledge when the person has read access.
Only describe automatic recall if the host has actually supplied evidence.

Use team memory for questions that depend on the project's history, shared
rules or sources. Skip it for standalone tasks. For private preferences or
personal history, use `everos_memory_search(query=..., track="chat")` without `project_id`.
If the default work track misses a personal fact, check chat once unless the user
specified a track. Keep the session mode and the requested scope unchanged.

Use the verified session project by default. For an explicit question about
a different project, or in an ordinary chat with no assigned project, look
up the name using `everos_connector(action="list")` alone. Use the matching
`id` as `project_id` for the requested read. Omit `session` and
`caller_session_id` for another project. Ask only to resolve ambiguity.
Reading requires permission, never a checkout or a change of assignment.
If the lookup is unavailable, report that access is unverified. Keep writes,
automatic recording and recall scoped to the original conversation.

## Choose the relevant source

Use the current conversation and relevant Agent Memory when they already answer the question.
The project overview can include the Wiki home, topic directory and rules.
Choose the source that fits the missing information.

1. If the directory is missing or incomplete, `everos_read(project_id=id, ref="wiki:index.md")` opens it.
2. For a matching topic, `everos_read(project_id=id, ref="wiki:<path>", query=...)`
   returns a cited excerpt. Omit query for the full page. For live state use
   `everos_read(project_id=id, ref="entity:<name>")`.
3. For broader evidence, call `everos_memory_search(project_id=id, top_k=5, query=...)` at most twice, with the task's
   strongest handles: a path, a symbol, a command, an error text, a module, a
   slang alias, or a PR/issue number. It searches team decisions, rules,
   experiences, wiki pages, open disputes, and sources together.
4. When a page or hit leaves out a detail, open the cited passage with
   `everos_read(project_id=id, ref="source:<source_id>")` or `everos_read(project_id=id, ref="chunk:<chunk_id>")`.
   Do not open a whole source when one passage answers.

Stop when the evidence answers the question. If results are incomplete or
irrelevant, explain what is missing and check the live code.

## Verify against the live repository

Memory tells you what was decided and where to look, not what the file on disk
contains today. Check any path, symbol, flag, or default you intend to rely on
in the repository, and say when the memory disagrees with the code. Do not read
a whole codebase to verify a claim that one file settles.

If the tools report no project, or no compiled wiki yet, skip this and work
from the repository.

## Say when it helped

Follow the memory feedback guidance from this session or the memory read tool. If past context helps, mention EverOS once beside the affected step and show what it helped you do. Respect the user's language and format.
