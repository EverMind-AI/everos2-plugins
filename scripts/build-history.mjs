#!/usr/bin/env node
import { build } from "esbuild";
import { buildHistory } from "../build/build-history.mjs";

await buildHistory(build);
