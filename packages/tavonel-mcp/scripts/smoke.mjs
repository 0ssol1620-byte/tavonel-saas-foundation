/**
 * Stdio smoke test for the packaged tavonel-mcp server.
 *
 * Spawns the bin wrapper, sends initialize + notifications/initialized +
 * tools/list over stdin, and asserts the server answers as an MCP server.
 * No API key and no network calls are involved: tools/list is answered
 * locally, so this runs offline.
 */
import { spawn, execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.join(here, '..', 'bin', 'tavonel-mcp.mjs');

const EXPECTED_TOOLS = [
  'list_sources',
  'list_worlds',
  'get_world',
  'search_world',
  'ask_world',
  'get_object',
  'get_relation',
  'get_evidence',
  'download_package',
];

function fail(message) {
  console.error(`SMOKE FAIL: ${message}`);
  process.exit(1);
}

// 1. --version answers without starting the server loop.
const version = await execFileAsync(process.execPath, [bin, '--version']);
if (!version.stdout.startsWith('tavonel-mcp ')) fail(`--version printed: ${JSON.stringify(version.stdout)}`);
console.log(`version ok: ${version.stdout.trim()}`);

// 2. Stdio initialize + tools/list.
const child = spawn(process.execPath, [bin], { stdio: ['pipe', 'pipe', 'pipe'] });
const lines = [];
let stderr = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  for (const line of chunk.split('\n')) {
    if (line.trim()) lines.push(line);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr += chunk;
});
const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
child.stdin.write(
  `${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.0' } },
  })}\n`,
);
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
child.stdin.end();

const code = await Promise.race([
  exited,
  new Promise((resolve) => setTimeout(() => resolve('timeout'), 15000)),
]);
if (code === 'timeout') {
  child.kill();
  fail('server did not exit after stdin closed');
}
if (code !== 0) fail(`server exited with code ${code}; stderr: ${stderr}`);
if (lines.length !== 2) fail(`expected 2 responses, got ${lines.length}: ${lines.join(' | ')}`);
const init = JSON.parse(lines[0]);
const toolsList = JSON.parse(lines[1]);
if (init.id !== 1 || init.error) fail(`initialize failed: ${lines[0]}`);
if (init.result?.serverInfo?.name !== 'tavonel-readonly') {
  fail(`unexpected serverInfo: ${JSON.stringify(init.result?.serverInfo)}`);
}
if (toolsList.id !== 2 || toolsList.error) fail(`tools/list failed: ${lines[1]}`);
const names = (toolsList.result?.tools || []).map((t) => t.name);
const missing = EXPECTED_TOOLS.filter((t) => !names.includes(t));
if (missing.length > 0) fail(`missing tools: ${missing.join(', ')} (got: ${names.join(', ')})`);
if (!names.includes('discover_local_sources')) fail(`the package server does not offer discover_local_sources (got: ${names.join(', ')})`);
if (names.length !== EXPECTED_TOOLS.length + 1) fail(`expected ${EXPECTED_TOOLS.length + 1} tools, got ${names.length}: ${names.join(', ')}`);
console.log(`stdio ok: server ${init.result.serverInfo.name} ${init.result.serverInfo.version}, ${names.length} tools`);
console.log('SMOKE PASS');
