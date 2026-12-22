#!/usr/bin/env node
import { onStop } from "./stop.js";
import * as transcript from "../../../ports/transcript.js";

onStop({
  idField: "prompt_id",
  lastId: transcript.lastPromptId,
  transcript,
});
