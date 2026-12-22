// Build-time TranscriptReader port. Each standalone package links this import
// to its own hooks/scripts/lib/transcript.js. Running the unbound source must
// never read transcript files from an arbitrary assistant.
function unbound() { throw Error("Build the adapter before reading conversations."); }
export { unbound as parseTranscript, unbound as lastPromptId, unbound as readTurn, unbound as turnToTaggedMessages,
  unbound as transcriptFloor, unbound as readConversationBefore,
  unbound as scanCompactionsIncremental, unbound as scanCompactions, unbound as scanToTaggedMessages };
