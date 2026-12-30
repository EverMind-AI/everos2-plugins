# Plugin architecture

![Host adapters feed one shared decision layer. Named ports connect it to host facilities, the service and local storage. Each assistant gets its own runtime.](img/plugin-architecture.png)

[Editable diagram](img/plugin-architecture.svg) · [Agent checklist](AGENTS.md) · [User setup](CONNECT.md)

The host adapter translates what the assistant observed. The core decides
what to do. The service verifies identity, membership and permissions.
Each plugin ships independently. Given equivalent input, identity, destination,
permissions, settings and capabilities, all assistants must make the same
decisions and run the same follow-up checks.

## Where to make a change

All paths start at the root of [EverMind-AI/everos2-plugins](https://github.com/EverMind-AI/everos2-plugins). Use the table to locate the source, then
follow the [invitation](#trace-one-decision) or [recording and import](#recording-and-history-import)
example to see how the parts work together.

| What changes | Source |
|---|---|
| Event, hook trust, transcript format or SDK | [Host adapters](adapters/hosts/) and the assistant's `INSTALL.md` |
| Presenting a choice to a person | [Interaction adapters](adapters/hosts/interaction/) and [host contracts](ports/host.mjs) |
| Invitation, approval or credential delivery | [Onboarding](core/onboarding/) and [connection policy](core/connection/connection-policy.js) |
| Session ownership, recording, recall or tool access | [Memory](core/memory/), [anchors](core/project/anchors.js) and [tool access](core/tools/tool-access.js) |
| Project setup or a connector action | [Project operations](core/project/) and [workspace tools](core/tools/workspace.js) |
| Archive discovery, review or import | [History readers](adapters/hosts/history/), [replay](core/history/import/replay.mjs) and [checkpoints](infra/history/) |
| Login, endpoint, error or response mapping | [Service adapters](adapters/services/) and [service contracts](ports/service.mjs) |
| Local state, identity, locking or transport | [Infrastructure](infra/), [storage](ports/storage.mjs) and [network](ports/network.mjs) |
| Old entry point or saved format | [Compatibility](compat/) and the original caller's tests |
| Capabilities, packaging or skill content | [Build registry](build/plugin-registry.mjs), [MCP skills](adapters/hosts/mcp/skills/), [native skills](adapters/hosts/native/skills/) and the [history guide template](scripts/history/SKILL.md.in) |

## Dependency rules

A port names operations that a caller can use. An adapter implements them.
The build resolves these names to local files so each plugin runs without a
separate EverOS runtime installation.

- **Core** — Keep decisions pure. Choose behavior by verified facts and
  capabilities. Keep host names and raw events out of policy. Coordinate
  effects through named `#everos/…` imports, including lazy imports.
  JavaScript core modules may use relative imports within `core/` and
  `ports/`. The only permitted Node built-ins here are `node:path` and `node:crypto`.
- **Ports** — [Declarations](ports/) cannot import or re-export providers.
  The [root manifest](package.json) selects providers and the
  [build](build/bindings.mjs) checks their layers and operations. Cover
  every callable operation in [runtime examples](tests/port-results.mjs),
  including nested and asynchronous results.
- **Adapters** — Hosts own installation, events, interaction and SDKs.
  Services own URLs, HTTP status handling and protocol translation. Host and
  service adapters cannot import each other or infrastructure directly.
  Use ports for these dependencies and network I/O. Keep credentials and
  deployment-specific fields out of public results. A host cannot import
  another host's runtime. Only the [history catalogue](adapters/hosts/history/catalog.mjs)
  may combine registered transcript readers across hosts.
- **State and compatibility** — Bind a saved choice to its verified target
  and identity. Recheck both before writing, including project and connector
  changes. Reject stale choices. Translate old inputs to current operations
  while preserving configuration formats and other assistants' bindings.
- **Packages** — `entries(host)` in the [registry](build/plugin-registry.mjs)
  maps installed files to sources. Regenerate those files from their inputs.
  Never patch them or build one assistant from another's copy. Manifests,
  host tests and installation guides remain editable in each host directory.

Hermes uses a [Python assembly](hermes/assembly.py) and the same
[behavioral scenarios](tests/contracts/). The [profile store source](compat/client_config.py)
supplies its generated profile store. Keep saved profiles readable across
upgrades. [Standalone tests](tests/standalone.test.mjs) exercise both copies.

## Trace one decision

A user asks to join a project. Both tool entry points must follow the same
path. When the core requires a personal choice, only a trusted interaction
can supply it. A model argument or preview code cannot establish consent.

1. The [MCP entry](adapters/hosts/mcp/mcp.js) and [native tools](adapters/hosts/generic/native-tools.js)
   call [handleInvitation](core/onboarding/handle-invitation.js). Host session
   facts and trusted choices travel separately from model arguments.
2. [redeemInvite](core/onboarding/redeem-invite.js) uses named operations such
   as `#everos/invitation` to inspect the target. The service adapter translates
   the protocol into facts. [connectionDecision](core/connection/connection-policy.js)
   evaluates them without I/O.
3. [joinTransaction](core/onboarding/join-transaction.js) checks the active
   profile and target again under the local lock before committing. Approval
   can remain pending without a usable key.
4. [joinOutcome](core/onboarding/onboarding-outcome.js) reports what was
   verified. A loaded plugin, a verified identity, project membership, live
   recording and successful recall are separate observations.

If only the shape of a service reply changes, change its adapter and contract
tests. If the same verified facts should lead to a different outcome, change
the shared decision and exercise both tool entry points.

## Recording and history import

Project membership, session ownership and permission to record are separate
(see [tool access](core/tools/tool-access.js)). Automatic recording switches
govern hooks. Explicit tools independently check session scope and access.
Reading a project's documents never assigns the session to that project or
authorizes an upload. The core checks scope before asking the host to read
conversation content and again before delivery.

A connection enables no archive access. Only a direct [personal import](core/history/import/personal.mjs)
request starts local discovery across the initiating assistant’s folders.
The default window covers the last seven days of updates. A shorter window
or specific included or excluded folders can narrow it. The plugin excludes
the current conversation, identified project work, previously recorded
sessions and private intervals. An unlinked folder may still contain work.
The person reviews source folders in a single private confirmation before
registration. A cancelled import sends no conversations or selection.

The [uploader](core/history/import/deliver.mjs) checks identity, directory
links and the approved snapshot again. An earlier connection receipt or
`all_personal` checkpoint cannot start or resume an upload. Keep historical
records intact. Use an explicit request for a new import.

[Project history](core/history/import/consent.mjs) accepts a requested
`project_id` and, when the connection uses a Memory Space, a `space_id`.
The [scope check](core/history/import/project-scope.mjs) verifies the target,
identity and write access before asking to screen and after the answer.
The assistant can propose a selection. The person approves the actual import.

The [service adapter](adapters/services/service-errors.js) classifies a failed
write. A definite rejection and an uncertain remote outcome have different
retry implications. Keep transport codes out of the recording policy.

### What enters the core

Each [host adapter](ports/host.mjs) parses its own events and archives.
When a prompt and reply arrive separately, match them by session and turn.
Skip ambiguous pairs. Apply the same filters to live turns, previews and imports.

- Identify content by origin. Remove injected system and developer prompts,
  hidden reasoning and host context. Preserve a user's own quotation of a
  prompt. Keep [compaction events](core/memory/compaction.js) separate.
- Convert the remaining conversation to EverOS messages. Preserve stable
  IDs, order, roles, user text, visible replies and permitted tool calls
  and results. Keep each result linked to its call. See the
  [generic converter](adapters/hosts/generic/generic-turn.js) for an example.
- Apply the [shared privacy filters](adapters/hosts/common/credentials.js)
  before preview or delivery. Exclude setup exchanges, invitation codes and
  credentials even when they appear in user text.

### Who decides and writes

A normalized message describes what happened. Only the core can decide to
send it, and the service enforces access.

| Operation | Before reading | Before sending |
|---|---|---|
| [Live recording](core/memory/recording.js) | Check the session's original destination, identity, recording settings and write access. | Recheck those facts. On revoked or uncertain access, stop without redirecting the turn to personal memory. |
| [History import](core/history/import/) | Limit discovery to the approved scope. Joining a project or enabling live recording never starts a backfill. | Manual and project reviews require separate confirmation of the selection. For every entry point, check that content, target, identity and access are still valid. |

[History sources](adapters/hosts/history/transcripts.mjs) supply transcript
converters, original message identity and host settings. The [core](core/history/import/replay.mjs)
binds the destination and replays the approved snapshot. Live and imported
sessions share the [closure operation](core/memory/session.js). Only the
[legacy CLI](compat/history-commands.mjs) still exposes write operations
on its reader objects. New readers never receive a client.

### Live recording lifecycle

1. Pass the active configuration, session ID and a deferred reader to
   [recordLive](core/memory/recording.js). Log-based hooks can use
   [captureTurn](core/memory/capture-turn.js). Both check permission before
   requesting content. When a host has no working directory, the core first
   checks eligibility, lets the host recover routing metadata, then checks
   the specific destination before requesting the conversation.
2. The core owns the client, recording guard and checkpoint. The
   [shared writer](core/memory/generic-capture.js) stops at the first
   unconfirmed batch. A retry can skip a saved prefix only when the file,
   position and stable message ID agree. Both [live delivery](core/memory/session.js)
   and [history import](core/history/import/deliver.mjs) use the
   [memory client](ports/service.mjs). The [service adapter](adapters/services/everos.js)
   maps `add` to HTTP.
3. After a successful live write, the core decides whether to
   [consolidate memory](core/memory/consolidate.js) and
   [report activity](core/project/activity.js). A session keeps its original
   project when the working directory changes. Include branch and file
   details only if the current workspace still matches that project.
4. Route compaction and session end through [finishRecording](core/memory/recording.js).
   Both can close an extraction window. Only session end retires activity.
   A late receipt cannot clear a more recent write or another identity's state.

For automatic consolidation, follow each leaf type’s list cursor within the
check’s time budget, including across short or empty pages. Stop counting when
the threshold is reached, the last covered memory is found or the list ends.
A repeated cursor or a timeout fails the check and leaves the covered position
unchanged. Follow each `next_task` until the final task
succeeds. Its optional `result.consolidated_through` gives the last memory
ID covered by the run. Count new daytime leaves strictly after that ID.
For example, if 200 leaves trigger a run and the engine covers 57 more while
waiting for ongoing writes, the next count starts at leaf 258. Writes after
that boundary still count even if the plugin polls late. Older engines omit
the field, so the plugin retains its count-time boundary as a fallback.
The [shared regression](tests/contracts/test_consolidation.py) checks this
behavior in all shipped packages.

The [build checks](build/capture-boundary.mjs) trace registered entries and
restrict calls to internal operations. Test both [entry routing](tests/architecture.test.mjs)
and [runtime behavior](tests/recording-lifecycle.test.mjs). Exercise the
installed package with interrupted writes, a change of identity and
recording turned off between a prompt and its reply.

## Add an assistant

1. Declare capabilities in the [registry](build/plugin-registry.mjs). Implement
   the host adapter under `adapters/hosts/<id>/`. Start with an existing port.
   Extend a port only when the capability cannot be expressed by its operations.
2. Supply the manifest, `<id>/INSTALL.md`, event bindings and behavior tests.
   Cover installation, upgrade, verification and recovery. The build updates
   both connection guide indexes, review pages and installer registrations. For a managed desktop assistant,
   add its isolated setup to [desktop-capabilities](tests/desktop-capabilities.test.mjs).
3. For history support, register a unique archive path in [locations.mjs](adapters/hosts/history/locations.mjs)
   and verify the target service accepts the source ID before advertising support.
   Sharing a parser never grants access to another assistant's archive.
   For hosts without history support, set `history: false`.
4. Include the guide, runtime and review pages in the standalone package.
   Install from an isolated directory and run the host checks below. The
   [extension tests](tests/standalone.test.mjs) demonstrate registration
   without a new core branch.

## Add a service

Implement the protocol under `adapters/services/`. Register selection in
[the service registry](adapters/services/registry.js) and include the source
in the [build registry](build/plugin-registry.mjs). Selection must be unambiguous.
An invitation cannot grant a service access to another target's credentials.
Test both the intended target and a different target, including cancellation
and a change between preview and commit. Check [public names](tests/deployment-boundary.test.mjs)
and [actual return values](tests/runtime-ports.test.mjs).

## Build and verify

Install the [test dependencies](README.md#verification) once. From the repository
root, run `npm run build` after changing sources and `npm test` before publishing.
The build reads this checkout only. It constructs ten standalone JavaScript
runtimes, shared Hermes assets and the history CLI. The import bundle ships in
each of the eleven assistant packages. The [workflow](.github/workflows/plugins.yml)
checks the committed outputs before running the tests.

| Change | Evidence to collect |
|---|---|
| Dependency boundary | In an isolated checkout, show that a forbidden call fails for the intended reason and a valid counterpart still builds. |
| Entry point or persisted state | Exercise original and current callers and formats against the source and the standalone package. |
| [Recording or import](#recording-and-history-import) | Compare equivalent turns from two hosts through their actual entry points. Test live capture and confirmed import separately where supported. Verify filtering, no delivery after revocation, stable IDs on retry and matching follow-up checks for eligible live writes. |
| Host integration | Identify the installed revision. Verify tools and real events separately. Distinguish unsupported capabilities from unverified ones. A bundled file or passing build cannot prove the host invoked it. |

### Focused checks

```sh
npm run check
node --test tests/architecture*.test.mjs tests/standalone.test.mjs
node --test tests/maintainer-guides.test.mjs tests/installed-boundaries.test.mjs
npm run test:python
```

The [MCP fixture](tests/fixtures/mcp_tools.json) records expected parameter
names and selected enum values. It is an independent snapshot of the service
contract. Update it only after checking a service contract change. The
[JavaScript](tests/search.test.mjs) and [Hermes](hermes/tests/test_controls.py)
checks compare the plugin tools to that snapshot. Server deployment, engine
packaging and desktop application integration require separate verification.

Use the [release checklist](RELEASING.md) for version changes, clean builds,
publication and verification on GitHub.
