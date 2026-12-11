#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { recall } from "./lib/recall.js";

runHook("UserPromptSubmit", recall);
