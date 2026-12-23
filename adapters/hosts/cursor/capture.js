#!/usr/bin/env node
import { runHook } from "./hook-io.js";
import { captureLatest } from "./latest.js";

runHook("stop", async (input, { config, debug }) => captureLatest(input, config, debug));
