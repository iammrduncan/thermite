#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
import { runCli } from "./index.ts";

const code = await runCli(process.argv.slice(2));
if (code !== 0) process.exitCode = code;
