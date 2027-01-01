/**
 * End-to-end run of the packaged tavonel-mcp: the bin wrapper is spawned as an MCP client would
 * spawn it, driven over stdio, and every one of the nine tools is called.
 *
 *   node scripts/e2e.mjs          offline, against scripts/mock-api.mjs (no key, no network)
 *   node scripts/e2e.mjs --live   against TAVONEL_BASE_URL with TAVONEL_API_KEY
 *
 * The live run only reads, needs one active World, and spends the workspace's query allowance on
 * one search_world and one ask_world. It prints tool names and verdicts, never response content.
 */
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { API_KEY, COLLECTION_ID, EVIDENCE_ID, EXCERPT, OBJECT_ID, RELATION_ID, startMockApi } from './mock-api.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tavonel-mcp.mjs');
const TOOLS = ['list_sources', 'list_worlds', 'get_world', 'search_world', 'ask_world', 'get_object', 'get_relation', 'get_evidence', 'download_package'];
const REPLY_TIMEOUT_MS = 30_000;

/** The server's environment holds only what this run sets, so a shell's own key cannot leak in. */
function serverEnv(overrides) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^TAVONEL_/i.test(name)) delete env[name];
  return { ...env, ...overrides };
}

function startClient(env) {
  const child = spawn(process.execPath, [bin], { env: serverEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = [];
  const arrived = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (waiting.length) waiting.shift()(message);
    else arrived.push(message);
  });
  // A server that died is reported as that, not as an EPIPE stack or a long silence.
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.on('close', resolve));
  const next = () => {
    if (arrived.length) return Promise.resolve(arrived.shift());
    let timer;
    return Promise.race([
      new Promise((resolve) => waiting.push(resolve)),
      exited.then((code) => { throw new Error(`server exited with code ${code}; stderr: ${stderr}`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no reply from server; stderr: ${stderr}`)), REPLY_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
  };
  let id = 0;
  const send = (text) => child.stdin.write(`${text}\n`);
  const request = async (method, params = {}) => {
    send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
    const reply = await next();
    assert.equal(reply.id, id, `reply id for ${method}`);
    return reply;
  };
  return {
    send,
    next,
    request,
    call: async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), REPLY_TIMEOUT_MS);
      const code = await exited;
      clearTimeout(timer);
      return { code, stderr };
    },
  };
}

async function handshake(client) {
  const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0.0.0' } });
  assert.equal(init.result.serverInfo.name, 'tavonel-readonly');
  client.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await client.request('ping')).result, {});
  const listed = (await client.request('tools/list')).result.tools;
  // The nine API tools, then the package's own local count (scripts/local-discovery.test.mjs).
  assert.deepEqual(listed.map((tool) => tool.name), [...TOOLS, 'discover_local_sources']);
  assert.ok(listed.every((tool) => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false));
}

/** A tool result's text, failing on isError so a refusal can never read as a pass. */
function ok(result) {
  assert.equal(result.isError, false, result.content?.[0]?.text);
  return result.content.map((block) => block.text).join('\n');
}

function refused(result, pattern) {
  assert.equal(result.isError, true, 'expected a refusal');
  assert.match(result.content[0].text, pattern);
}

function doctor(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, '--doctor'], { env: serverEnv(env), stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

async function runMock() {
  const api = await startMockApi();
  const env = { TAVONEL_BASE_URL: api.url, TAVONEL_API_KEY: API_KEY };
  const client = startClient(env);
  const collectionId = COLLECTION_ID;
  /** Calls a tool and returns its text plus the requests it put on the wire. */
  const traced = async (name, args) => {
    const from = api.requests.length;
    const result = await client.call(name, args);
    return { result, wire: api.requests.slice(from).map((r) => `${r.method} ${r.path}${r.query}`) };
  };
  try {
    await handshake(client);
    assert.equal(api.requests.length, 0, 'initialize and tools/list make no API request');

    const cases = [
      ['list_sources', {}, 'GET /api/v1/documents', 'source-e2e'],
      ['list_worlds', { limit: 5 }, 'GET /api/v1/collections?limit=5', COLLECTION_ID],
      ['get_world', { collectionId }, `GET /api/v1/world/${collectionId}`, COLLECTION_ID],
      ['search_world', { collectionId, query: 'retention period', limit: 3 }, `POST /api/v1/collections/${collectionId}/search`, EXCERPT],
      ['ask_world', { collectionId, question: 'How long is retention?' }, `POST /api/v1/collections/${collectionId}/ask`, 'Thirty days.'],
      ['get_object', { collectionId, objectId: OBJECT_ID }, `GET /api/v1/world/${collectionId}/objects`, OBJECT_ID],
      ['get_relation', { collectionId, relationId: RELATION_ID }, `GET /api/v1/world/${collectionId}/relations`, RELATION_ID],
      ['get_evidence', { collectionId, limit: 2, cursor: `${EVIDENCE_ID}:block-1` }, `GET /api/v1/world/${collectionId}/evidence?limit=2&cursor=${encodeURIComponent(`${EVIDENCE_ID}:block-1`)}`, EVIDENCE_ID],
      ['download_package', { collectionId }, `GET /api/v1/collections/${collectionId}/download`, 'e'.repeat(64)],
    ];
    assert.deepEqual(cases.map(([name]) => name), TOOLS, 'every tool has a case');
    for (const [name, args, wire, expected] of cases) {
      const got = await traced(name, args);
      assert.deepEqual(got.wire, [wire], name);
      assert.ok(ok(got.result).includes(expected), `${name} result carries ${expected}`);
      console.log(`PASS  ${name}`);
    }
    assert.ok(api.requests.every((r) => r.headers.authorization === `Bearer ${API_KEY}` && r.headers.accept === 'application/vnd.tavonel.v1+json'));
    assert.deepEqual(api.requests.filter((r) => r.method === 'POST').map((r) => r.body), [{ query: 'retention period', limit: 3 }, { question: 'How long is retention?' }]);

    // Refused before the network.
    for (const [name, args, pattern] of [
      ['get_world', { collectionId: '../documents' }, /^INPUT_INVALID/],
      ['search_world', { collectionId, query: 'retention', limit: 26 }, /^INPUT_INVALID/],
      ['list_sources', { extra: true }, /^INPUT_INVALID/],
      ['promote_world', { collectionId }, /^TOOL_NOT_FOUND/],
    ]) {
      const got = await traced(name, args);
      refused(got.result, pattern);
      assert.deepEqual(got.wire, [], `${name} reached the network`);
    }
    refused(await client.call('get_object', { collectionId, objectId: `object-${'0'.repeat(32)}` }), /^NOT_FOUND/);

    // What the API says when it refuses, or answers something this build cannot trust.
    for (const [forced, pattern] of [
      [{ status: 401, body: { code: 'API_KEY_INVALID' } }, /^API_ERROR_401: API_KEY_INVALID$/],
      [{ status: 402, body: { code: 'KQU_ALLOWANCE_EXHAUSTED' } }, /^API_ERROR_402: KQU_ALLOWANCE_EXHAUSTED$/],
      [{ status: 502, body: '<html>bad gateway</html>' }, /^API_RESPONSE_UNREADABLE_502$/],
      [{ body: { documents: [] }, headers: { 'x-tavonel-api-version': '2' } }, /^API_VERSION_UNSUPPORTED/],
      [{ body: {} }, /^API_SUCCESS_SCHEMA_INVALID/],
    ]) {
      api.state.override = () => forced;
      refused(await client.call('list_sources'), pattern);
    }
    api.state.override = null;
    console.log('PASS  refusals');

    client.send('not json');
    assert.equal((await client.next()).error.code, -32700);
    assert.equal((await client.request('resources/list')).error.code, -32601);
    ok(await client.call('list_sources'));
    console.log('PASS  protocol errors leave the session usable');
  } catch (error) {
    await client.close();
    await api.close();
    throw error;
  }
  const { code, stderr } = await client.close();
  assert.equal(code, 0, `server exit code; stderr: ${stderr}`);

  try {
    const keyless = startClient({ TAVONEL_BASE_URL: api.url });
    const before = api.requests.length;
    refused(await keyless.call('list_sources'), /^API_KEY_MISSING/);
    assert.equal(api.requests.length, before, 'a keyless call reached the network');
    assert.equal((await keyless.close()).code, 0);
    console.log('PASS  missing key');

    // The mock publishes no update channel, so doctor must fail that one check and only that one.
    const report = await doctor(env);
    assert.equal(report.code, 1);
    assert.match(report.stdout, /FAIL {2}distribution_version/);
    assert.match(report.stdout, /PASS {2}authenticated_read/);
    assert.match(report.stdout, /PASS {2}active_world/);
    console.log('PASS  --doctor');
  } finally {
    await api.close();
  }
}

async function runLive() {
  if (!process.env.TAVONEL_API_KEY) throw new Error('--live needs TAVONEL_API_KEY');
  const env = { TAVONEL_API_KEY: process.env.TAVONEL_API_KEY };
  if (process.env.TAVONEL_BASE_URL) env.TAVONEL_BASE_URL = process.env.TAVONEL_BASE_URL;
  const client = startClient(env);
  const failures = [];
  const step = async (name, args) => {
    try {
      const result = await client.call(name, args);
      const text = ok(result);
      console.log(`PASS  ${name}`);
      return text;
    } catch (error) {
      // The server's refusals begin with a code; only that code is printed.
      const code = /[A-Z][A-Z0-9_]{3,}(?::? [A-Z][A-Z0-9_]{3,})?/.exec(error.message)?.[0] ?? 'NO_CODE';
      failures.push(name);
      console.log(`FAIL  ${name}  ${code}`);
      return null;
    }
  };
  try {
    await handshake(client);
    await step('list_sources');
    const listed = await step('list_worlds', { limit: 1 });
    const collectionId = listed ? JSON.parse(listed).collections[0]?.collectionId : undefined;
    if (!collectionId) {
      failures.push('no active World');
      console.log('FAIL  no active World: the other seven tools were not run');
    } else {
      await step('get_world', { collectionId });
      await step('search_world', { collectionId, query: 'summary of this World', limit: 3 });
      await step('ask_world', { collectionId, question: 'What is this World about?' });
      for (const [name, key, idArgument] of [['get_object', 'objects', 'objectId'], ['get_relation', 'relations', 'relationId'], ['get_evidence', 'evidence', 'evidenceId']]) {
        const page = await step(name, { collectionId, limit: 1 });
        const id = page ? JSON.parse(page)[key][0]?.id : undefined;
        // An empty lens has no id to select; the paged read above is then the whole check.
        if (id) await step(name, { collectionId, [idArgument]: id });
      }
      await step('download_package', { collectionId });
    }
  } finally {
    await client.close();
  }
  if (failures.length) throw new Error(`${failures.length} live check(s) failed: ${failures.join(', ')}`);
}

const live = process.argv.includes('--live');
try {
  await (live ? runLive() : runMock());
  console.log(`E2E PASS (${live ? 'live' : 'mock API'})`);
} catch (error) {
  console.error(`E2E FAIL (${live ? 'live' : 'mock API'}): ${error.message}`);
  process.exitCode = 1;
}
