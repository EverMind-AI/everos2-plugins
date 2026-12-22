#!/usr/bin/env node
import { onStop } from "./lib/stop.js";
import * as transcript from "./lib/transcript.js";

onStop({
  idField: "prompt_id",
  lastId: transcript.lastPromptId,
  transcript,
});
