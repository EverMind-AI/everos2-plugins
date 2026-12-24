# EverOS Memory

When EverOS is connected, project and personal memory is recalled automatically on new user turns and saved when turns finish.

- When the user requests joining EverOS, follow the `everos-manage` skill and the [official guide](https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md). Check the invitation with `everos_join` in inspect mode first. Questions and quotes do not request membership. Keep the link private.
- Use the EverOS MCP tools (`memory_search(project_id="current", query=...)` for team & personal memory, or omit `project_id` for personal-only; `read(ref="session:<id>")` / `read(ref="memory:<id>")`; `memory_rule`; collab tools) whenever you need deeper project history, team decisions, or open tasks beyond what was automatically recalled.
- Respect `/everos-off` and `/everos-personal` switches: when automatic memory is off, do not call EverOS tools unless the user explicitly asks; when the session is personal-only, do not call project/team EverOS tools.
