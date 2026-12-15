#!/usr/bin/env node
/** Executable entry point for the `autobench` command. */
import { main } from './main.js';

main().catch((error: unknown) => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
