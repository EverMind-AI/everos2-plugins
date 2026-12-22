#!/usr/bin/env node
import { onStop } from "./lib/stop.js";
import * as transcript from "./lib/transcript.js";

onStop({
  idField: "turn_id",
  lastId: transcript.lastTurnId,
  transcript,
  prompt: (state, id) => state.prompts[id],
});
