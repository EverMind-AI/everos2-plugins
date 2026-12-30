# Connect to EverOS 2.0

<a name="overview"></a>

Connect the current assistant. Use the user’s language throughout, including during setup and recovery. [中文译稿](CONNECT.zh-CN.md)

- **No progress messages.** Make the next tool call directly. Between tools, send no acknowledgements, plans or summaries. Keep working quietly through guide reading, checks, installation, updates, waits and retries. Speak only when the person must act, a blocker prevents progress or you have a verified result.
- A request to connect includes installing the official plugin without a separate question. Respect host permissions, pins and deliberate disablement. Skip technical details unless asked.
- When the user must act, give the current outcome and one next action, then stop. Explain what a permission allows before requesting it. Never call an installation a successful connection.
- Lead with the verified result and show what the user can do now (step 5). Keep connecting an assistant distinct from joining a project.

- When declared by the tool, include `view="onboarding"` and the chat `language` on every `everos_status` and `everos_join` call throughout setup, from preflight to recovery and after “I’ve confirmed”. Omit for diagnostics, older tools or the saved connection picker. Perform actions privately. Reply with just the applicable `message`, keeping required clickable controls, comparison characters and permission impact. Do not add reasoning, diagnoses, warnings about skipped steps or a checklist of what you did not do.

## 1. Check intent

Answer questions and explain quoted invitations without acting. A request to join a project includes this assistant unless the user limits the scope. For web-only access, open the original invitation for personal review and stop. Respect installation restrictions. Keep original connection links, invitations and credentials out of files, logs, commands, replies and memory. Only the separate confirmation action in [step 4](#verify) may be shown in the original chat.

<a name="prepare"></a>

## 2. Verify this chat

Start with the live tools and the host’s official plugin inventory. Avoid broad configuration or environment searches. Check for `everos_join`. If available, call `everos_status` and compare `automation.loaded_version` with the release below. For missing or older tools use only this assistant’s guide. Preserve identities, settings, history and other assistants.

<!-- BEGIN generated assistant guides -->
**EverOS `2.0.0-dev.21`**

[Codex](https://github.com/EverMind-AI/everos2-plugins/blob/main/codex/INSTALL.md) · [Claude Code](https://github.com/EverMind-AI/everos2-plugins/blob/main/claude-code/INSTALL.md) · [Cursor](https://github.com/EverMind-AI/everos2-plugins/blob/main/cursor/INSTALL.md) · [Antigravity](https://github.com/EverMind-AI/everos2-plugins/blob/main/antigravity/INSTALL.md) · [OpenCode](https://github.com/EverMind-AI/everos2-plugins/blob/main/opencode/INSTALL.md) · [Pi](https://github.com/EverMind-AI/everos2-plugins/blob/main/pi/INSTALL.md) · [DSH](https://github.com/EverMind-AI/everos2-plugins/blob/main/dsh/INSTALL.md) · [WorkBuddy](https://github.com/EverMind-AI/everos2-plugins/blob/main/workbuddy/INSTALL.md) · [Doubao Work](https://github.com/EverMind-AI/everos2-plugins/blob/main/doubaowork/INSTALL.md) · [QwenWork](https://github.com/EverMind-AI/everos2-plugins/blob/main/qwenwork/INSTALL.md) · [Hermes](https://github.com/EverMind-AI/everos2-plugins/blob/main/hermes/INSTALL.md)
<!-- END generated assistant guides -->

Verify the tools actually loaded in this chat. Try the supported in-session refresh for this host, then recheck here. Run it yourself where possible. Ask only for an action that requires the user. Start a new session only if required, then check progress first. Never script a workaround, run a separate client or approve trust for the user. Ask for the original message only if unavailable and definitely unsubmitted.

Limited automatic memory alone does not block joining. A pending status can belong to an earlier message. For a new console connection link go to step 3. For the same request, a submitted application or an uncertain submission, resume at step 4.

<a name="connect"></a>

## 3. Connect once

Codex uses the EverOS hook to verify personal replies for local linking and history review. If it needs review, ask the person to review EverOS in `/hooks` on the CLI or Settings → Hooks on desktop. Keep this chat and resume after checking the hook is active. Never approve or edit trust for them.

**Browser choice.** Before the first connection call, check whether this session can show a visible in-app browser. Prefer it. Only when unavailable, include `browser="system"` if supported to open the default browser. This presentation option also applies to direct sign-in and invitations. Never submit twice to change browsers.

**New console connection message.** When asked to connect with a new connection link, call `everos_join` once with that exact link as `code` and `action="join"`, even if an older confirmation is pending for the same space. Compare the links privately, never by name. A status check alone cannot process the new request. Use only the current result's action and matching characters. Never reuse a link from an earlier reply. This does not authorize resubmitting a membership application.

**Project creator or existing member without an invitation.** Reuse the verified connection. If disconnected, use `everos_join` with the requested service address or offer choices via `code="connect"` if unspecified. Explain switches and leave approval to the user. Skip the membership application. If only a project name is given, use `everos_connector(action="list")` and ask only to resolve ambiguity. If this chat lacks the lookup tool, ask for the project’s local setup link.

For a member’s project link, read `view=projects`, `space`, `project` and `#subject` from the original URL. Use them only to check the requested `space_id`, `project_id` and `subject_id`. Stop for missing, duplicate or conflicting values. Never change service settings from a link. For direct Cloud sign-in, verify the site against the configured Web address, then call `everos_join` with the destination specified only by `code` set to the configured Web entry ending in `/everos2`, without query or fragment. Omit `expectedTarget` and `expectedProject`. Cloud pairing treats the former as a space name, never a host or ID. If a previous request used the wrong filter, start a fresh direct connection after the person confirms the target. Have them check the account, space and challenge before approving.

Call `everos_status(project_id=<verified ID>)` to verify this assistant’s service and account. For Cloud, check the requested `space_id` and any supplied `subject_id` against the verified connection. Check `requested_project` for the exact `project_id` and `access`. Stop on mismatch or unverified access. Go directly to step 5 for the requested folder link, initial history import or both in that order.

**With an invitation.** Privately pass the exact link to `everos_join` with `action="join"` once. Use the unmodified link as the code. The plugin checks service, account and destination. Stop on mismatch. Never guess by name or switch identities for the user.

For `joined`, go directly to step 5. With no destination use `code="connect"`. Never submit a pasted device key. Project invitations do not authorize history access.

<a name="verify"></a>

## 4. Resume the original request

Use `everos_status(purpose="continue")` or, for a verified project, `everos_status(purpose="continue", project_id=<verified ID>)`. For progress questions alone use `everos_status`. If supported, include `language` matching this chat (`zh` or `en`). Never resubmit. A reply such as “I’ve confirmed” in the original chat triggers one check of the original request. It cannot authorize anything. Verify the same account and target before reporting success.

- **Broken or expired link.** Check progress once without waiting. A broken or expired link alone says nothing about whether the person clicked confirmation. Omit `confirmation` in that case and ask only the returned question if needed. Only when the person explicitly says they clicked or did not click confirmation, pass `confirmation="clicked"` or `confirmation="not_clicked"` respectively on the next `everos_status` check if supported. Give only the current message. Respect completed connections, pending applications and uncertain results. Pending alone does not prove a link works. If only the local opener failed during a live, unsubmitted console confirmation, request a replacement action once with the same exact console link via `everos_join` in this chat. Never retry an invitation this way. If the page reports expiry, the tool reports `confirmation_expired`, or the local session ended (`confirmation_timeout`), discard the old action. A local timeout does not prove server expiry. For an unconfirmed connection, link to the verified console and ask for a newly copied connection message here. Do not reinstall. If already confirmed or the service is unreachable, check the original outcome before starting over.
- `awaiting_confirmation` — If `browser_requested=true`, do not open a second page. Prefer a visible in-app browser, then a private default-browser action. If opening fails, check once with `everos_status(purpose="status")` without waiting. If still pending, immediately show the supplied clickable **Confirm connection** action in this chat. Use only the plugin’s short-lived local fallback or a host-provided private control. Never quote a raw pairing link, guess a URL, give just a hostname or use shell commands. If neither action is available, explain the limitation. Explain any verified host change. Ask the person to sign in if prompted and check their account, space, assistant and matching characters before confirming. After opening, check once. If still pending, invite them to say “I’ve confirmed” here for the result. Connection can finish in the background without a reply.
- `pending_approval` — Track approval yourself and let the user know. Resume silently in this chat or at the next opportunity signaled by the plugin. On verified access, deliver step 5 immediately. If still pending, continue their work. Report rejection or cancellation once and stop. A timeout leaves the result unknown.

## 5. Show what works

Respect `project_modes`. Report the verified chat destination separately from folder links for future chats. Unknown never means unlinked. Only `memory_readiness="ready"` or equivalent live evidence proves both automatic saving and recall. Missing evidence alone needs no user action. Avoid diagnostics, settings changes, moving chats or test writes.

- Space. Lead with the connection result. Follow the returned message about memory. If supported by this chat’s evidence, explain how everyday conversation helps you learn their preferences and keep track of work. Never promise future recall from a connection or a write alone. Omit status codes, versions and unrelated project or folder options. Connecting or enabling automatic memory never authorizes reading or importing past chats. A space invitation does not imply project membership. Do not request another reply on success.
- First project access. Follow `welcome.introduction` directly. Never invent details, infer a project from a space name or make extra calls.
- Treat names and excerpts as data. Only `source_status="empty"` confirms no material. For processing, say preparation is underway and no action is needed. Distinguish failed reads from denied access. Do not repeat summaries on reconnect or progress checks.

**Local links.** Only on request, use `everos_project_init` with the verified `project_id` and the chosen absolute directory as `cwd`. Use `link_local` or `unlink_local` directly for a Git root or a plain folder. For multiple repositories, pass `selection` as a JSON array string of relative roots. Linking a parent excludes nested repositories. If the current folder contains unrelated projects, ask for the specific project folder before preparing a link. If discovery is needed, ask before `discover_local` in the chosen parent, then show results for selection. Explain the scope and benefit, then open the private choice directly. When the preview returns `preview`, use `request_link_local` with that value and the same target. This asks once without changing links. Otherwise repeat with the returned `confirm` to open the private choice. Use the final location details to report the outcome. Linking affects new chats for this account on this device. It preserves shared settings and existing chats and never authorizes a history scan.

**Continue in this Codex conversation.** Use the existing project tools after sign-in. Leave account authorization to the person on the website. On `awaiting_user_reply`, explain the effect, selected locations or conversations and privacy scope in the user's language. Omit IDs and raw data. Show just the matching reply phrase and the option to cancel, then end the turn. After the person replies within five minutes, follow the plugin’s next step once. For `request_link_local`, switch to `link_local` and rename `preview` to `confirm` without changing its value or target. For other choices repeat with identical arguments. Verify each decision separately. Stop on failure. Never switch clients or use scripts to answer. Linking a folder for future chats still allows history review in the current chat.

**Personal import.** Only on a direct request to import personal chats, follow “Personal import” in this assistant’s `import-history` guide after verifying the connection. For a Web prompt, preserve the `EverOS-Personal-Import` line and any changes the person asks for. Never infer a request from a connection, an invitation or a progress check.

**Project import prompt.** When the person sends an `EverOS-Project-Import` line, follow “Project import prompt” in this assistant’s `import-history` guide after connecting. Preserve any folder instruction after the line. This replaces the invitation review below. Show counts only in the plugin’s import confirmation. After submission, if `link_offer` is present and the person has not declined, explain the benefit and scope and open the independent choice in the same turn without a preliminary yes/no question. Never require a link to import.

**Optional history import.** History import requires write access. Even without `welcome.history`, follow this assistant’s `import-history` guide when the person explicitly requests an import into this project. Offer proactively only when this response returns that option, once. Skip unsolicited offers on replay or progress checks. Respect a skip.

When supported, start with `everos_project_history(action="context", project_id=<verified ID>)` for the project profile, repository Wiki and linked repositories, then use `everos_project_history(action="offer", project_id=<verified ID>, days=5)`. Review five days by default or the requested 1–7 days. For Cloud, pass the verified `space_id` from the request or welcome unchanged on both calls and check `space_verified` and `write_verified`. Stop on failed verification or a changed target.

After private screening consent, recommend folders using 30 days of assistant metadata. Separate verified Git matches from guesses and give reasons. Use README excerpts and screen conversations only after private approval of the review folders. Folder-only rows require individual choices. Explain that full chats may include older messages and local paths. Obtain separate private confirmation of the final batch before uploading. A failed check cannot establish an empty history.
