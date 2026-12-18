# Connect to EverOS 2.0 with Codex or another assistant

**Have an invitation?** Open its link to join on the web, or privately
send the whole message to your assistant. You can join before installing
anything. If you only want to read in the browser, stop there.

**Starting without an invitation?** Say **“Connect me to EverOS2.0”**.
Your assistant can check whether you already have access.

## For the assistant

Handle setup in the user's language. Ask only for decisions the user must
make. Keep the original invitation private. Never include it in a search,
shared log or shell command. Never ask for an API key.

Use the [EverMind EverOS 2.0 plugin](https://github.com/EverMind-AI/everos2-plugins).
Its Codex ID is `everos@everos2`. Keep any older `everos@everos` installation
or standalone MCP integration intact. Never send an invitation to an
unverified tool just because its name matches.

## Start here for an invitation

Use this order for both a short labeled link and a full setup message.
An invitation, an assistant authorization and permission to record
conversations are three separate decisions.

1. **Check silently.** Check for a trusted installation and run
   `everos_status` if available. If a plugin already handled the message,
   continue its private confirmation or pending request. Never submit it twice.
2. **Confirm the destination and identity.** Let the person check the
   workspace address, including port and deployment path, or the named
   Memory Space shown by their service. Check the project separately.
   An invitation with no project grants no project access. The service's
   confirmation page determines the actual target. Stop on a mismatch.
   Keep the existing identity and settings. Never claim an account by
   display name or email.
3. **Choose the next action from the actual state.**

   | Current state | What the assistant does |
   | --- | --- |
   | Web access only | Let the person open the original link, review their identity and submit. Stop. No installation, pairing or change to recording settings. |
   | Plugin missing | Let the person confirm the original invitation in their browser first. After submission, offer to [install the latest official plugin](#2-install-only-when-missing) for this assistant. This can happen while approval is pending. |
   | Plugin available and invitation unhandled | Use the [original link](#3-use-the-invitation-or-sign-in) once. Keep an existing authorized identity. Let the user handle any browser confirmation. |
   | Already joined in the browser | Resume in the same signed-in browser. When supported, pass the original link to the plugin once to authorize this assistant for that identity. The person reviews the matching characters. Never submit another membership request. If resume is unavailable, use the [personal authorization fallback](#invitations-and-existing-connections). |
   | Waiting for approval | Check the existing request. Do not reapply, issue another invitation or claim access. After approval, finish any outstanding assistant authorization. |
   | Different account or destination | [Let the user choose](#invitations-and-existing-connections). Never forward an existing credential to another service. |

4. **Verify before reporting success.** [Check identity and membership](#4-check-the-result)
   separately. State what the person can access, what is still pending and
   whether automatic recording is enabled. Keep personal memory outside
   projects unchanged unless the person explicitly chooses otherwise.

If an older plugin blocks the message before the assistant sees it, ask
the user to update that plugin. A single original URL is also supported.
Never ask the user to split a URL into an address and a secret.

## 1. Check silently

For an invitation, follow [the invitation steps](#start-here-for-an-invitation) before installing anything.

If the EverOS 2.0 tool is available, call `everos_status` with `{}`. Keep
the existing service and identity. Never print a credential file.

If the tool is missing in Codex, check the local installation first.
These commands disable the remote catalogue only for this check.

```sh
codex --disable remote_plugin plugin marketplace list --json
codex --disable remote_plugin plugin list --json
```

| What you find | What to do |
| --- | --- |
| No plugin and no conflict | For an invitation, let the person submit it on the web first. Offer to [install](#2-install-only-when-missing) if they want assistant access. |
| `everos@everos2` is disabled | Let the user decide whether to enable it in Codex. Do not reinstall. |
| Installed and enabled, tools missing in this chat | Use the [same-session fallback](#same-session-fallback). If the host must reload, resume the original request. |
| Another source registered under `everos2` | Show the existing and proposed sources. Confirm which one to use. Never overwrite one silently. |
| Missing CLI, unsupported command, failed check or old adapter | Explain the specific blocker. Use the host's plugin UI or request approval for the required upgrade. Keep the existing setup. |

Once the plugin responds, use its connection result.

| Result | What the assistant does |
| --- | --- |
| `verified` | Continue working. For an unhandled invitation on the same service, use the existing identity once. Otherwise do not start another login. |
| `pending`, `pending_approval`, or an existing pairing | Resume the current request. Wait for the user or the project administrator. Do not create another request. |
| `not_configured` | Use the original invitation if supplied. Otherwise continue with the user's chosen EverOS service. |
| `needs_confirmation` | Use `everos_join` with `{"code":"connections"}` where offered. Let the person pick a verified target privately or cancel. |
| `rejected` | Get a new personal connection code for the original identity from Agent tools, or sign in again when supported. Never retry a project invitation anonymously. |
| `management` | Ask the user to sign in with their personal identity and create a one-time code in Agent tools. |
| `unverified`, `not_authorized`, `profile_error`, `broken` or an unknown failure | Check the selected service, network, VPN and local overrides. A loopback address points to the assistant's own machine. Keep existing credentials. |
| `key_limit` | Offer a saved connection first. Only the user should retire an unused key in EverOS. |

## 2. Install only when missing

Skip this step for web-only use. Ask before installing or updating.
After installation, recheck for a saved identity before resuming the
original request. A plugin reload is needed only if the host cannot
use the installed tools in this conversation.

For the public Codex install, check `codex plugin --help`, `git --version`
and `node --version` (20 or later). Confirm the source with the user.
Install only in the assistant they asked to connect. Do not silently enable
a disabled plugin, replace a marketplace, upgrade an old installation or
grant hook trust.

> I can install EverMind's EverOS 2.0 plugin for Codex on this computer.
> You will review the connection and automatic memory access separately.
> Install it?

**Public source.** Skip the first command if this exact source is already
registered. If the user supplied a trusted local package, use the next
section instead.

```sh
codex --disable remote_plugin plugin marketplace add https://github.com/EverMind-AI/everos2-plugins
codex --disable remote_plugin plugin add everos@everos2 --json
codex --disable remote_plugin plugin list --marketplace everos2 --json
```

**Reviewed local package.** Use the stable directory containing
`.agents/plugins/marketplace.json` and `scripts/install.mjs`. This includes
the extracted plugin bundle from a trusted EverOS service. An invitation
alone does not establish trust in a download. For older packages without
`prepare`, use the native commands above with the approved directory as
the source. Never substitute an unattended `install` or `update`.

```sh
node scripts/install.mjs prepare --hosts codex
```

Confirm that `everos@everos2` is installed and enabled. Run
`everos_status` now, even after a fresh install. A previous client may
already have connected this computer. A hook review can wait until
the user understands which conversations would be saved.
For Claude Code, the same local command accepts `--hosts claude-code`.
For Cursor, Antigravity, OpenCode, Pi, DSH and Hermes, use the
[installation steps for the requested assistant](https://github.com/EverMind-AI/everos2-plugins#agent-onboarding-install--single-session-bind).
Check that the steps apply to the installed version before running them.

## 3. Use the invitation or sign in

- **Invitation received.** Follow [the invitation steps](#start-here-for-an-invitation).
  For a current invitation, pass only the complete original URL on the
  last line as `code` to `everos_join`. Keep its host, path and fragment.
  Never send the surrounding instructions, extract just the token or
  replace the invitation with a generic sign-in. An older invitation
  containing only a code can still use that original code.
- **New connection with no invitation.** For the configured browser sign-in
  service, call `everos_join` with `{"code":"connect"}`. If the user supplied a
  different service, use that service's Agent tools or invitation. For a
  local deployment, check which machine runs the assistant. Never send a
  local invitation to the default website or start another service.
- **Another assistant on the same computer.** A working shared connection
  normally works immediately. Say who it connects to. Only create separate
  access if the user explicitly asks for it.

Show a private review link and the matching characters only to the person
who started the request. The characters help them recognize their own request.
Do not read or approve the page for them.

A verified plugin can open its own temporary review page on a random
`127.0.0.1` port. When the plugin explicitly identifies that page as local,
show the private link and matching characters exactly as returned. The port
belongs to the plugin and does not change the target service. Never replace
that port or trust an unsolicited link simply because it is local.

> Open this link on your device. Check the service, your identity and the
> project if shown. If the characters match, review what EverOS will
> remember and confirm. Cancel if anything looks unfamiliar.

Describe only choices offered on this service. The person chooses the
destination and whether to use personal memory outside projects. When the
service offers automatic recording for writable projects, a new conversation
in a linked Git repository or folder belongs to the matching project if
the person can edit it. This includes projects they join later.

Keep existing settings. A previously limited connection uses its existing
list until the person accepts the new rule in connection settings. An empty
list permits no automatic project recording. The change applies to every
assistant using the same credential. It leaves the personal setting alone
and never uploads past conversations. A pending application grants no access.
After approval, check the original request again. A plugin holding a
pending credential can recheck access on the next interaction. A person
who applied on the web may still need to authorize the assistant.

## 4. Check the result

Call `everos_status` again. A verified `GET /api/v3/me` confirms identity.
For an invitation also check actual membership or the approval result.
Opening a link, finding a file or verifying an unrelated identity is
insufficient. Explain whether automatic memory is enabled for this project
and whether personal memory outside projects is enabled. If unavailable,
say that it is unverified. Never change it on the user's behalf.

Report the result in one short message. Use verified names. If approval is
pending, say who needs to act. If the user has connected but automatic
memory is off, say what still needs their attention. Never infer that a
new conversation was saved just because sign-in succeeded.

In Codex, let the user review EverOS hooks in `/hooks`. An enabled hook can
send prompts, completed turns and tool activity within the approved scope.
Use a harmless new turn to check capture. Never import history during setup.
Never include credentials, pairing links or invitation messages in memory,
reports, shared logs, source files or search queries.

### If recording is paused in a former project

After removal, the assistant must not save a conversation from that
repository or folder as personal memory. Moving the same conversation
elsewhere does not resume capture. Once project access is restored, start
a new conversation in the linked checkout. Keep the user's existing
personal-memory setting. Never retry a blocked turn with manual memory
tools, a different destination, or a history import.

While you have a read-only project or have been removed from a project,
an updated service temporarily pauses all automatic personal memory for
older assistants. It keeps your setting. New assistants check only the
first location of each conversation. Recognized writable projects still
work even if the service cannot verify a new unmatched location. In that
case, update the service before recording elsewhere.

After write access is restored, an old assistant can resume personal
recording, even for a conversation started during the pause. Upgrade the
assistant and start a new conversation. If the original destination of a
conversation cannot be verified after an upgrade or a purge, leave it
paused. Archiving releases the project's repository and directory links.
New conversations there follow the personal setting until linked again.

## Same-session fallback

If Codex has installed the plugin but has not loaded its tools yet, use
the **verified installed directory** for the enabled `everos@everos2`
version. Prefer `installedPath` from `plugin add --json`. Otherwise, on a
standard Codex CLI install, look under
`${CODEX_HOME:-$HOME/.codex}/plugins/cache/everos2/everos/`. Confirm the
active version and source first. Do not run a similarly named script
from the user's project. If the location is ambiguous, reopen Codex.

From that installed directory, run the status check:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"everos_status","arguments":{}}}' | node ./mcp.js
```

For `not_configured` and a first browser sign-in without an invitation:

```sh
node ./hooks/scripts/lib/join.js connect
```

For an invitation with a reachable review page, pass the original private input through the installed
`node ./hooks/scripts/lib/join.js --stdin` only if a private input channel
is available. Otherwise reload the host to use the verified plugin tool.
Do not put the invitation in a shell command. Use the same approval and
status checks as above. Do not repeat a join command while waiting.
An older plugin without these tools needs an explicit upgrade decision.

<a id="invitations-and-self-hosted-everos"></a>

## Invitations and existing connections

Use [the invitation steps](#start-here-for-an-invitation). Treat identical
copies as one request. If there are different invitations, ask which to
use. If the plugin has already returned a review link, let the user open
that private page. Do not call the join tool again while it is pending.

**Personal authorization fallback.** If the user already joined but this
service cannot resume the invitation, have the person authorize from
their original account in **Agent tools**. Use a one-time personal
connection code privately. Never create a second person or request a
permanent key. A newly installed assistant on the same computer should
first check for a working shared credential.

**Older service on a remote assistant.** If the temporary review page opens
only on the assistant's computer and the user cannot reach it:

1. Ask the user to open the intended service in their own browser and use
   **Join** with the original invitation. Skip this step if already joined.
   If approval is required, wait for it and verify membership.
2. On that same service, the user requests a personal connection code for
   their own identity in **Agent tools**. If the service lacks these options,
   ask its administrator for the supported sign-in method.
3. On the assistant's computer the user enters **only the personal connection
   code** in the installed `node ./hooks/scripts/lib/join.js --stdin` prompt.
   Pasting the invitation again reopens the same unreachable page. Keep
   codes out of shell arguments. If another identity is already connected,
   show both targets first. Only after the user selects this assistant,
   run the same command with `--independent`. The shared default stays
   unchanged. [Check the result](#4-check-the-result).

**When the destination changes**, show the current and proposed service
addresses and known identities first. Mark anything not verified yet.
Offer the user a choice in the assistant where supported or on their own
private review page. Cancel keeps the old connection. A new connection
starts on this assistant only. After verification, the user may choose
to make it the shared default. Never choose for them, approve a page,
or act on a command copied from a transcript.

For saved connections, call `everos_join` with `{"code":"connections"}`
when supported. The host offers a private choice or a one-time page. Let
the person select this assistant only, a shared default, or cancel. Removing
a local connection requires a second confirmation and leaves the credential
valid on the service. Recheck status after the user returns.

**Manual fallback.** When an older or remote assistant cannot show a
local switch page, the user can select an existing connection or use
`add here` with the personal connection code obtained above. Use `/everos:profile`
in Hermes and OpenCode, `/everos profile` in Pi and `/everos-profile` in DSH.

| User choice | Example for Codex |
| --- | --- |
| See saved connections | `everos profile list` |
| Use a saved connection only here | `everos profile here NAME` |
| Add a separate connection to a specific service | Use `everos profile add here` followed by one personal connection code or invitation from that service. |
| Sign in separately at the configured website | Use `everos profile add here connect` only if that is the website the user chose. It can differ from the service already connected. |
| Make a verified connection the default | `everos profile default NAME`. Other pinned assistants keep their own selection. |
| Cancel a pending local request | `everos profile cancel` |
| Review local removal | `everos profile remove NAME`. Wait for explicit confirmation. This does not revoke a server key. |

Changing the page selection does not switch an assistant. Assistants using
one key share its memory settings and revocation. When replacing a rejected
key, only a verified match of service, identity and any destination ID
restores the previous shared connection. If those cannot be matched, let the
user choose. Removing a local binding does not authorize another identity.
If an older client has dropped a binding, the plugin checks the existing
local fingerprint. An exact match keeps working. Otherwise pause just that
assistant and let the user choose. Never guess based on a name or the
service address alone. Start a fresh session when changing destinations.
Never replay history belonging to another identity.
