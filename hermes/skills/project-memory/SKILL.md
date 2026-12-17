---
name: project-memory
description: Use when the user asks about project architecture, conventions, past decisions, requirements, or team knowledge, or before starting unfamiliar work in a project connected to EverOS.
---

# Project memory

This project has a shared EverOS memory built from its documents, group chats,
and earlier sessions. It is already recalled in snippets before your prompts;
this skill is for when you want to read it on purpose rather than rely on those
snippets.

Use team memory for questions that depend on the project's history, shared
rules or sources. Skip it for standalone tasks. For private preferences or
personal history, search with the query alone.

Use the session's actual project ID as `project_id` on every team tool that
accepts it, including reads. A manual binding takes precedence over the
working directory. If the intended team is unclear, verify it before sharing.
In the examples below, `id` is that project ID.

## Read it in this order

1. Start from the `<everos_project_overview>` injected at session start (it lists
   each topic page, its short description, and when to open it), or call
   `everos_project_context(project_id=id)` if no overview block was injected.
   If you need the full landing page, quick verification commands, people/slang
   aliases, or the compile baseline, call `everos_read(project_id=id, ref="wiki:index.md")` once.
2. Open at most 2-4 topic pages with `everos_read(project_id=id, ref="wiki:<path>")` (e.g.
   `wiki:architecture.md`, `wiki:decisions.md`, `wiki:rules.md`,
   `wiki:pitfalls.md`), or assemble live state for one module/requirement with
   `everos_read(project_id=id, ref="entity:<name>")`.
3. Call `everos_memory_search(project_id=id, top_k=5, query=...)` at most twice, with the task's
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
