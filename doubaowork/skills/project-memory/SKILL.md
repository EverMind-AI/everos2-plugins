---
name: project-memory
description: "Read the team's project memory (the compiled wiki of this project's repository and documents) before broad exploration, and cite what it gave you. Use when the task asks what the repository is, how it is put together, where something lives, what changed or why, what to check before editing, or before a large change in an unfamiliar area. Also when the user says \"project memory\", \"the wiki\", \"repo memory\", or asks what the team already knows about the project."
metadata:
  display_name: EverOS project memory
  display_description: "Read the team's project memory (the compiled wiki of this project's repository and documents) before broad exploration, and cite what it gave you. Use when the task asks what the repository is, how it is put together, where something lives, what changed or why, what to check before editing, or before a large change in an unfamiliar area. Also when the user says \"project memory\", \"the wiki\", \"repo memory\", or asks what the team already knows about the project."
---

# The team's project memory

In a personal-only session, do not use this skill's project or Collab tools.
The session's personal destination overrides earlier team guidance.

A project this session is in may have a compiled wiki: a landing page and a few
pages about the repository, written from its files, commits, pull requests,
issues and documents, every page citing its evidence. It is reachable through
the collab MCP tools when enabled. New projects on the current engine enable
them at creation. Existing projects keep their settings. A project admin can
turn them on or off.

Use team memory for questions that depend on the project's history, shared
rules or sources. Skip it for standalone tasks. For private preferences or
personal history, use `memory_search(query=..., track="chat")` without `project_id`.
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

1. If the directory is missing or incomplete, `read(project_id=id, ref="wiki:index.md")` opens it.
2. For a matching topic, `read(project_id=id, ref="wiki:<path>", query=...)`
   returns a cited excerpt. Omit query for the full page. For live state use
   `read(project_id=id, ref="entity:<name>")`.
3. For broader evidence, call `memory_search(project_id=id, track="work", top_k=5, query=...)` at most twice, with the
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

Use a verified EverOS project ID, never a Doubao project number. For original wording, use memory_search with the confirmed project_id, track=work, types=["message"] and a short distinctive identifier. Verify the original via read.
