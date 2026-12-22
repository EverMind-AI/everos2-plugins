#!/usr/bin/env node
import { runHook } from "../hooks/hook-io.js";
import { recall } from "../../../core/memory/recall.js";

runHook("UserPromptSubmit", recall);
