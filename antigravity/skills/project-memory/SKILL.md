---
name: project-memory
description: Read the team's project memory (the compiled wiki of this project's repository and documents) before broad exploration, and cite what it gave you. Use when the task asks what the repository is, how it is put together, where something lives, what changed or why, what to check before editing, or before a large change in an unfamiliar area. Also when the user says "project memory", "the wiki", "repo memory", or asks what the team already knows about the project.
---

# The team's project memory

In a personal-only session, do not use this skill's project or Collab tools.
The session's personal destination overrides earlier team guidance.

A project this session is in may have a compiled wiki: a landing page and a few
pages about the repository, written from its files, commits, pull requests,
issues and documents, every page citing its evidence. It is reachable through
the collab MCP tools, which the project's admin switches on.

Use team memory for questions that depend on the project's history, shared
rules or sources. Skip it for standalone tasks. For private preferences or
personal history, search with the query alone.

Use the session's actual project ID as `project_id` on every team tool that
accepts it, including reads. A manual binding takes precedence over the
working directory. If the intended team is unclear, verify it before sharing.
In the examples below, `id` is that project ID.

## Read it in this order

1. Start from the `<everos_project_overview>` injected at session start (it lists
   each topic page, its short description, and when to open it). If you need the
   full landing page, quick verification commands, people/slang aliases, or the
   compile baseline, call `read(project_id=id, ref="wiki:index.md")` once.
2. Open at most 2-4 topic pages with `read(project_id=id, ref="wiki:<path>")` (e.g.
   `wiki:architecture.md`, `wiki:decisions.md`, `wiki:rules.md`,
   `wiki:pitfalls.md`), or assemble live state for one module/requirement with
   `read(project_id=id, ref="entity:<name>")`.
3. Call `memory_search(project_id=id, track="work", top_k=5, query=...)` at most twice, with the
   task's strongest handles: a path, a symbol, a command, an error text, a
   module, a slang alias, or a PR/issue number. It searches team decisions,
   rules, experiences, wiki pages, open disputes, and sources together.
   For original document wording add `types=["chunk"]`. If passages crowd out
   decisions, narrow the second search to `types=["item","wiki"]`. Check the
   team hit's `scope.id`, `meta.truncated` and `meta.degraded` before relying on it.
4. When a page or hit leaves out a detail, open the cited passage with
   `read(project_id=id, ref="source:<source_id>")` or `read(project_id=id, ref="chunk:<chunk_id>")`. Do not
   open a whole source when one passage answers.

Stop when the evidence answers the question. If results are incomplete or
irrelevant, explain what is missing and check the live code.

## Trust it as a map, not as proof

- Live code, configuration and tests are stronger than any page. Verify the
  current behavior before editing; when a page and the code disagree, trust the
  code and say so.
- Commits and merged pull requests are history; open ones are intent; issues are
  problem context. None of them proves the checkout.
- A `draft` memory, a `lightweight` one, or a `stale` one deserves less
  confidence: say which it is when it matters.

## Say when it helped

When what you read materially changed a decision, a check, or what you avoided,
open your answer with one plain sentence saying that the project memory guided
it (no tool names, ids or quoted text). When it changed nothing, say nothing.
