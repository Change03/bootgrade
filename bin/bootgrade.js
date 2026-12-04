#!/usr/bin/env node
/**
 * bootgrade — production configuration audit for Spring Boot.
 * Entry point kept deliberately thin so `src/cli.js` stays testable.
 */
import { main } from '../src/cli.js';

process.on('uncaughtException', (error) => {
  process.stderr.write(`bootgrade: ${error?.stack ?? error}\n`);
  process.exit(2);
});

process.exitCode = await main(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: process.cwd(),
});
