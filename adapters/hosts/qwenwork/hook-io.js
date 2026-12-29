import { runHook as runBaseHook } from "../hooks/hook-io.js";

// QwenWork documents a blocking exit for PreToolUse. Returning JSON alone
// can leave a refused task write executable.
export async function runHook(event, handler) {
  if (event !== "PreToolUse") return runBaseHook(event, handler);
  let refusal;
  await runBaseHook(event, async (input, ctx) => {
    const result = await handler(input, ctx);
    if (result?.blockHandoff) refusal = result.deny;
    return result;
  });
  if (refusal) {
    process.stderr.write(refusal + "\n");
    process.exitCode = 2;
  }
}
