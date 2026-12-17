# EverOS Memory

When EverOS is connected, project and personal memory is recalled automatically on new user turns and saved when turns finish.

- If the user pastes an EverOS invite code (`evr-inv-...`) or asks to join a team engine, call the `everos_join` MCP tool with the code (never ask the user to install a Python CLI or run shell commands).
- Use the EverOS MCP tools (`memory_search(project_id="current", query=...)` for team & personal memory, or omit `project_id` for personal-only; `read(ref="session:<id>")` / `read(ref="memory:<id>")`; `memory_rule`; collab tools) whenever you need deeper project history, team decisions, or open tasks beyond what was automatically recalled.
- Respect `/everos:off` and `/everos:personal` switches: when upload is off or the session is personal-only, do not call project/team EverOS tools.
