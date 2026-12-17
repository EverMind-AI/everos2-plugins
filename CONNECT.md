# Connect EverOS Cloud 2.0 to Codex

If the user asks to connect to **EverOS2.0** or **EverOS Cloud 2.0**, check
the current connection silently. Install the
[official EverMind plugin](https://github.com/EverMind-AI/everos2-plugins)
with permission if needed. For a new personal connection, let the user
sign in and choose their Memory Space in the browser. No invitation,
API key, engine checkout or local server is required.

**For users starting from a fresh Codex session**, a product name alone
can lead to the older remote MCP integration. If you have no invitation,
copy this line or use the setup prompt from your Memory Space.

```text
Connect me to EverOS2.0 https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md
```

This is the **EverOS 2.0** early-access distribution. The Codex plugin ID is
`everos@everos2`. The older `everos@everos` marketplace and a standalone API-key
MCP server are different integrations. Keep working connections intact. If
the user specifies a self-hosted server or supplies an invitation, use
[that path](#invitations-and-self-hosted-everos) instead.

## 1. Check silently

Use the loaded `everos_status` tool with `{}` first. If it is missing, check
`codex plugin list --json` and `codex plugin marketplace list --json`. Missing
tools alone do not mean the plugin is absent. Check for an existing installation,
a disabled plugin or an older version before making changes. Never read out a
credential file. A CLI or network error is not proof of a missing plugin.

| Connection result | What to do |
| --- | --- |
| `verified` | Done for the current target. Report it. Do not reconnect, switch profiles or start another approval. |
| `pending` | Continue the existing browser request or wait for project approval. Do not start another one. |
| `not_configured` | For a new Cloud connection, continue to browser approval. |
| `unverified`, `rejected`, `not_authorized`, `key_limit` or an unknown error | Stop and explain the problem. Check the selected service, account or key limit. Never delete another connection or retry by replacing credentials. |

## 2. Install only when missing

Codex CLI needs plugin support, Git and Node.js 20 or later. Check
`codex plugin --help`, `git --version` and `node --version`. Use the host's
normal installation approval. Explain the source and scope before installing.
Do not silently enable a disabled plugin, replace a marketplace of the same
name, upgrade an old installation or grant hook trust.

```sh
codex plugin marketplace add https://github.com/EverMind-AI/everos2-plugins
codex plugin add everos@everos2
codex plugin list --marketplace everos2 --json
```

Skip the first command if that exact source is already registered. Confirm
`everos@everos2` is installed and enabled. Run the status check now, even on
a fresh install. An earlier client may already have a shared profile.
If the tools are not visible yet, use the [same-session fallback](#same-session-fallback)
or reload the host. Other agents have [their own installers](README.md#agent-onboarding-install--single-session-bind).

## 3. Let the user approve in their browser

For `not_configured` with no invitation, call the installed tool
`everos_join` with `{"code":"cloud"}`. Only show the returned private link
and matching characters to the user who started the request. Do not change
the link, guess a space, create a key by hand or ask the user for secrets.

> Open this private link, sign in and select the Memory Space you want
> Codex to use. Approve only if the characters on the page match the ones
> I just showed you. If they differ, cancel.

The user chooses the account and space. A connection lets this assistant
act as that user in the chosen space. Never approve on their behalf.
Keep pairing links, invitations and codes out of search queries, shared
logs, tickets, source files and memory. If the configured service is
unavailable, report that. Do not try a different service.

## 4. Check the result

After approval, call `everos_status` again. Wait for `connection: verified`
and check the returned server, space and subject against the intended
identity. A successful tool launch, browser redirect or saved file alone is
insufficient. The plugin checks the live identity via `GET /api/v3/me`.
If the user has not finished, report **waiting for approval**, not success.

Automatic recall and capture are a separate choice. In Codex, review the
EverOS hooks with `/hooks` before trusting them. They can send prompts,
finished turns and tool activity to the selected space. To test capture,
use a non-sensitive turn and check Memory Bank. Do not enable history import
as part of setup.

## Same-session fallback

If Codex has installed the plugin but has not loaded its tools yet, use
the **verified installed directory** for the enabled `everos@everos2`
version. On a standard Codex CLI install, look under
`${CODEX_HOME:-$HOME/.codex}/plugins/cache/everos2/everos/`. Confirm the
active version and source first. Do not run a similarly named script
from the user's project. If the location is ambiguous, reopen Codex.

From that installed directory, run the read-only status check:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"everos_status","arguments":{}}}' | node ./mcp.js
```

For `not_configured` and a request for Cloud access without an invitation:

```sh
node ./hooks/scripts/lib/join.js cloud
```

Use the same private approval and status checks as above. Do not repeat
the join command while waiting. An older plugin without these tools needs
an explicit upgrade decision.

## Invitations and self-hosted EverOS

- **Cloud team or project link** — pass the complete original trusted link
  to `everos_join` as `code`. Keep the target. A pending project request
  does not grant membership. Never turn it into a personal connection.
- **Existing connection code or legacy invitation** — use the installed
  join tool or the trusted local `node ./hooks/scripts/lib/join.js --stdin`.
  Treat codes as sensitive. Do not put secrets in shell arguments or redeem
  them with curl.
- **Self-hosted OSS** — keep the configured server and use its invitation
  or desktop setup. Do not route a private invitation to Cloud. If changing
  an existing connection would be necessary, explain the target and ask first.
