# Maintaining EverOS plugins

This GitHub repository owns plugin sources, generated packages, tests and releases.
Start with the [architecture](ARCHITECTURE.md) and [change map](ARCHITECTURE.md#where-to-make-a-change).
For user setup, follow [CONNECT.md](CONNECT.md).

1. Trace the host event through the shared decision and its service or storage
   operation. Keep assistant-specific input in `adapters/hosts/`, protocol
   translation in `adapters/services/` and policy in `core/`. Use declared
   [ports](ports/) for effects. Keep Hermes behavior aligned through shared
   [contracts](tests/contracts/).
2. Add a failing regression case for a behavior change. Isolate profiles,
   workspaces and server fixtures. Never use personal credentials, real
   conversations or live invitations as fixtures. Test denial, cancellation
   and changes of identity or target as well as success.
3. Preserve the difference between membership, routing, recording and explicit
   tool access. Joining a project never authorizes a history scan. Separate
   screening consent from import confirmation. Keep identity and write checks
   around both user choices and delivery.
4. Edit the source mapped by [the registry](build/plugin-registry.mjs). Run
   `npm run build` to update generated files. Include the expected outputs
   with their source changes. Do not patch copies in installed packages or
   copy a runtime from one assistant into another.
5. Follow [local setup](README.md#verification), run `npm test` and inspect
   the diff. State which checks and live hosts were exercised, including
   failures and untested paths. Keep local profiles, logs and credentials
   out of commits.
6. Follow the [release checklist](RELEASING.md) for a user-facing change.
   Publish only with authorization. An engine rollout has a separate lifecycle.

## Documentation

Readers should be able to tell what a document covers and which guidance
applies today without looking up past discussions.

- Read the entire document and check related guides before editing. Organize
  the material around the reader's task.
- Define each rule in one place. Elsewhere, explain its effect and link to
  the source. Revise the original section when the rule changes. Remove
  stale, duplicate or conflicting guidance. Appending a correction alone
  leaves readers with two competing instructions.
- Explain the reasons, trade-offs and scope of technical decisions. Label
  proposals as drafts. Preserve the facts in historical records and point
  readers to the current decision when it supersedes an earlier one.
- Update affected guides, examples, diagrams, links and acceptance criteria
  together. Reread each changed document from the reader's perspective and
  check that terminology, instructions and examples agree across documents.
