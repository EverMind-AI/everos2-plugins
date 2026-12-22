#!/usr/bin/env node
import { onStop } from "../hooks/stop.js";
import * as transcript from "./transcript.js";

onStop({
  idField: "turn_id",
  lastId: transcript.lastTurnId,
  transcript,
  prompt: (state, id) => state.prompts[id],
});
