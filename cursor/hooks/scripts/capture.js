#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { captureLatest } from "./lib/latest.js";

runHook("stop", async (input, { config, debug }) => captureLatest(input, config, debug));
