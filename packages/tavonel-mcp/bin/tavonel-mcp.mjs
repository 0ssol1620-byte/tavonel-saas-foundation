#!/usr/bin/env node
/**
 * tavonel-mcp bin wrapper.
 *
 * The server file (tavonel-mcp.mjs) only starts its stdio loop when it is
 * invoked as `tavonel-mcp.mjs` (argv[1] basename check), and its bytes are
 * pinned by nextjs/public/developer/channel.json, so this wrapper does NOT
 * modify it: it spawns `node tavonel-mcp.mjs` with stdio inherited and
 * forwards non-help arguments and the exit code.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(`Usage: tavonel-mcp [--help | --version | --doctor]

With no options, start the MCP server over stdio.

  --help     Show this help and exit.
  --version  Print the server version.
  --doctor   Run setup diagnostics.`);
} else {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tavonel-mcp.mjs');
  const child = spawn(process.execPath, [server, ...args], { stdio: 'inherit' });
  child.on('error', (error) => {
    console.error(`tavonel-mcp: failed to start server: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}
