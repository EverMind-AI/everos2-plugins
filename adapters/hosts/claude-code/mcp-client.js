import { guardHandoff } from "./new-chat.js";

// This host can replace text with structuredContent. Leave the private
// verification link in the original text and append only public status.
export const mcpClient = {
  guardHandoff,
  context(meta) {
    return {
      session: meta?.["claudecode/sessionId"] ?? process.env.CLAUDE_CODE_SESSION_ID,
      turn: meta?.["claudecode/promptId"],
      directory: process.env.CLAUDE_PROJECT_DIR,
    };
  },
  presentStatus(result, publicData) {
    result.content[0].text += "\n" + JSON.stringify(publicData);
  },
};
