import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('--help prints usage and exits successfully with stdin open', async () => {
  const cli = fileURLToPath(new URL('../bin/tavonel-mcp.mjs', import.meta.url));
  const run = promisify(execFile)(process.execPath, [cli, '--help'], {
    env: {},
    timeout: 3000,
  });
  // Release any inherited pipe only after the wrapper exits, even on timeout.
  run.child.once('exit', () => run.child.stdin.end());
  const { stdout, stderr } = await run;
  assert.match(stdout, /^Usage: tavonel-mcp\b/);
  assert.match(stdout, /--version/);
  assert.match(stdout, /--doctor/);
  assert.equal(stderr, '');
});
