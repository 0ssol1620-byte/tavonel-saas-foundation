import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  callLocalDiscovery, discoverLocalSources, LOCAL_TOOL_NAME, MAX_TEXT_UPLOAD_BYTES, MAX_UPLOAD_BYTES, nameExclusion,
} from '../local-discovery.mjs';
import { createServer, TOOLS } from '../tavonel-mcp.mjs';
import { withLocalDiscovery } from '../local-server.mjs';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
// Not os.tmpdir(): on Windows that sits under AppData, which is refused, as it should be.
const scratch = mkdtempSync(path.join(packageDir, 'tmp-discovery-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
/** A fresh folder holding `files` ({ 'a/b.pdf': content or size }). */
function tree(files = {}) {
  const dir = path.join(scratch, `t${(counter += 1)}`);
  mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    if (typeof content === 'number') {
      writeFileSync(full, '');
      truncateSync(full, content);
    } else writeFileSync(full, content);
  }
  return dir;
}
const allow = (...roots) => ({ env: { TAVONEL_LOCAL_ROOTS: roots.join(path.delimiter) } });
const scan = (root, input = {}, options = {}) => discoverLocalSources(input, { ...allow(root), ...options });
const refuses = (promise, code) => assert.rejects(promise, (error) => error.code === code);
/** A directory link: a junction on Windows, which needs no privilege. */
const linkDir = (target, link) => symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

test('nothing is read until the operator allows a folder', async () => {
  const dir = tree({ 'a.pdf': 'x' });
  await refuses(discoverLocalSources({}, { env: {} }), 'LOCAL_ROOTS_NOT_CONFIGURED');
  await refuses(discoverLocalSources({ path: dir }, { env: {} }), 'LOCAL_ROOTS_NOT_CONFIGURED');
});

test('whole drives, the home folder and above, system, sensitive, relative and network roots are refused', async () => {
  const sensitive = path.join(tree({ '.ssh/id_rsa': 'k' }), '.ssh');
  const cases = [
    [path.parse(scratch).root, 'whole_drive'],
    [homedir(), 'home_folder_or_above'],
    [path.dirname(homedir()), 'home_folder_or_above'],
    [process.platform === 'win32' ? process.env.SystemRoot : '/etc', 'system_folder'],
    [sensitive, 'sensitive_hidden_or_system_folder'],
    ['relative/folder', 'not_absolute'],
    ['\\\\server\\share', 'network_path'],
  ];
  for (const [root, reason] of cases) {
    // The filesystem root is its own parent on a Linux runner whose home is one level below it.
    if (reason === 'home_folder_or_above' && path.parse(root).root === root) continue;
    await assert.rejects(scan(root), (error) => error.code === 'LOCAL_ROOTS_REFUSED' && error.message.includes(reason), `${reason}`);
  }
  const good = tree({ 'a.pdf': 'x' });
  const result = await discoverLocalSources({}, allow(sensitive, good));
  assert.deepEqual(result.scope.refused_roots, [{ position: 1, reason: 'sensitive_hidden_or_system_folder' }]);
  assert.equal(result.totals.files, 1);
});

test('a path argument only narrows, and outside and missing look the same', async () => {
  const dir = tree({ 'in/a.pdf': 'x', 'in/.git/HEAD': 'x', 'node_modules/m/a.js': 'x' });
  const outside = tree({ 'b.pdf': 'x' });
  assert.equal((await scan(dir, { path: path.join(dir, 'in') })).totals.files, 1);
  const messages = new Set();
  for (const target of [outside, path.join(dir, 'nope'), path.join(dir, '..'), path.join(dir, 'in', '.git'),
    path.join(dir, 'node_modules'), path.join(dir, 'in', 'a.pdf'), 'in', '\\\\server\\share']) {
    await assert.rejects(scan(dir, { path: target }), (error) => {
      messages.add(error.message);
      return error.code === 'PATH_NOT_ALLOWED';
    }, target);
  }
  assert.equal(messages.size, 1);
});

test('sensitive, hidden and dependency names are counted and never listed or opened', async () => {
  const dir = tree({
    'keep.pdf': 'same', '.ssh/id_rsa': 'same', '.aws/credentials': 'same', '.git/config': 'same', '.env': 'same',
    'prod.env': 'same', 'AppData/x.pdf': 'same', 'Keychains/login.keychain-db': 'same', 'Cookies': 'same',
    'passwords.xlsx': 'same', 'my-credentials.docx': 'same', 'server.pem': 'same', 'id_ed25519': 'same',
    ['비밀번호 목록.xlsx'.normalize('NFD')]: 'same', 'node_modules/p/readme.pdf': 'same', '.hidden.pdf': 'same',
    '~$keep.docx': 'same', 'secret/plain.pdf': 'same',
  });
  const result = await scan(dir);
  assert.equal(result.totals.files, 1);
  assert.equal(result.duplicates.groups, 0);
  assert.equal(result.excluded_entries.dependency_or_system, 1);
  assert.equal(result.excluded_entries.hidden, 2);
  assert.equal(result.excluded_entries.sensitive, 14);
  for (const name of ['tokenizer.pdf', 'Quarterly report.docx', 'environment.pdf']) assert.equal(nameExclusion(name, false), null, name);
});

test('credential exports are excluded by name, documents about them are not', () => {
  for (const name of ['logins.csv', 'wallet.json', 'my-wallet.csv', 'chrome_cookies.txt', 'mnemonic.txt', 'mnemonic.md',
    'wallet-mnemonic.md', 'tokens.txt', 'keys.txt', 'vault.csv', 'Vault.JSON', 'seed_phrase.md', 'api-token-notes.md']) {
    assert.equal(nameExclusion(name, false), 'sensitive', name);
  }
  for (const name of ['cookie-policy.md', 'tokenomics.md', 'tokenizer.json', 'seed-funding.csv', 'tokens.json', 'foreign-keys.csv',
    'data-vault.csv', 'wallet-share-report.csv', 'mnemonic-devices.md', 'login-page-copy.txt']) {
    assert.equal(nameExclusion(name, false), null, name);
  }
});

test('the result and its refusals carry no name, path or content', async () => {
  const dir = tree({ 'Acme-merger/Project-Falcon.pdf': 'CONTENT-CANARY', 'x.ClientZeta': 'y', 'passwords-Zeta.txt': 'z' });
  const response = await callLocalDiscovery({}, allow(dir));
  assert.equal(response.isError, false);
  const text = JSON.stringify(response);
  for (const leaked of ['Acme', 'Falcon', 'CANARY', 'Zeta', 'zeta', path.basename(scratch)]) assert.ok(!text.includes(leaked), leaked);
  assert.deepEqual(response.structuredContent.by_extension.map((row) => row.extension), ['other', 'pdf']);
  assert.equal(response.structuredContent.status, 'NOTHING_UPLOADED_OR_COMPILED');
  assert.match(response.structuredContent.next_steps.join(' '), /Nothing has been uploaded or compiled.*propose_worlds/s);
  for (const input of [{ path: path.join(dir, 'Acme-nope') }, { ClientZeta: 1 }]) {
    const refusal = await callLocalDiscovery(input, allow(dir));
    assert.equal(refusal.isError, true);
    assert.doesNotMatch(refusal.content[0].text, /Acme|Zeta/);
  }
});

test('a link that leaves the allowed folder is not followed, listed or accepted as a path', async (t) => {
  const outside = tree({ 'stolen.pdf': 'x', 'deep/stolen2.pdf': 'x' });
  const dir = tree({ 'a.pdf': 'y' });
  linkDir(outside, path.join(dir, 'escape'));
  let links = 1;
  try {
    symlinkSync(path.join(outside, 'stolen.pdf'), path.join(dir, 'escape.pdf'), 'file');
    links += 1;
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('file symlinks need a privilege here; the directory junction is still checked');
  }
  const result = await scan(dir);
  assert.equal(result.totals.files, 1);
  assert.equal(result.excluded_entries.links, links);
  await refuses(scan(dir, { path: path.join(dir, 'escape') }), 'PATH_NOT_ALLOWED');
  await refuses(scan(dir, { path: path.join(dir, 'escape', 'deep') }), 'PATH_NOT_ALLOWED');
});

test('counts, sizes, pages, oversized files and duplicates add up', async () => {
  const dir = tree({
    'a.pdf': 'A'.repeat(1000), 'copy/a-again.PDF': 'A'.repeat(1000), 'copy/a-third.pdf': 'A'.repeat(1000),
    'same-size.pdf': 'B'.repeat(1000), 'scan.jpg': 'j'.repeat(10), 'notes.txt': 'n'.repeat(5), 'huge.pdf': MAX_UPLOAD_BYTES + 1,
    'empty.docx': '',
  });
  const result = await scan(dir);
  assert.equal(result.complete, true);
  assert.deepEqual(result.totals, { files: 8, bytes: 4000 + 10 + 5 + MAX_UPLOAD_BYTES + 1 });
  assert.deepEqual(result.uploadable, { files: 6, bytes: 4015, estimated_pages: 6 });
  const rows = Object.fromEntries(result.by_extension.map((row) => [row.extension, row]));
  assert.deepEqual(rows.pdf, { extension: 'pdf', files: 5, bytes: 4000 + MAX_UPLOAD_BYTES + 1, uploadable_type: true, estimated_pages: 4 + 257 });
  assert.equal(rows.jpg.estimated_pages, 1);
  assert.equal(rows.txt.uploadable_type, true);
  assert.deepEqual(result.large_files, { threshold_bytes: MAX_UPLOAD_BYTES, native_text_threshold_bytes: MAX_TEXT_UPLOAD_BYTES, files: 1, bytes: MAX_UPLOAD_BYTES + 1 });
  assert.deepEqual(result.duplicates, { checked: true, groups: 1, redundant_files: 2, redundant_bytes: 2000, unchecked_files: 0 });
  assert.equal((await scan(dir, { detect_duplicates: false })).duplicates.checked, false);
});

test('native text types are uploadable up to their own, lower ceiling', async () => {
  const dir = tree({
    'a.md': 'x', 'b.TXT': 'x', 'c.csv': 'x', 'd.json': 'x'.repeat(3001), 'e.jsonl': 'x',
    'big.txt': 'x'.repeat(MAX_TEXT_UPLOAD_BYTES + 1), 'edge.csv': 'x'.repeat(MAX_TEXT_UPLOAD_BYTES),
  });
  const result = await scan(dir, { detect_duplicates: false });
  const rows = Object.fromEntries(result.by_extension.map((row) => [row.extension, row]));
  for (const extension of ['md', 'txt', 'csv', 'json']) assert.equal(rows[extension].uploadable_type, true, extension);
  assert.equal(rows.jsonl.uploadable_type, false);
  assert.equal(rows.json.estimated_pages, 2);
  assert.equal(result.uploadable.files, 5);
  assert.deepEqual([result.large_files.files, result.large_files.bytes], [1, MAX_TEXT_UPLOAD_BYTES + 1]);
});

test('overlapping allowed folders count a file once', async () => {
  const dir = tree({ 'sub/a.pdf': 'x' });
  assert.equal((await discoverLocalSources({}, allow(dir, path.join(dir, 'sub')))).totals.files, 1);
});

test('depth, entry count and time are capped, and a capped result says so', async () => {
  const dir = tree({ '0.pdf': 'x', 'a/1.pdf': 'x', 'a/b/2.pdf': 'x', 'a/b/c/3.pdf': 'x' });
  const shallow = await scan(dir, { max_depth: 1 });
  assert.equal(shallow.totals.files, 2);
  assert.equal(shallow.limits_hit.depth_skipped_folders, 1);
  assert.equal(shallow.complete, false);

  const many = tree(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${i}.pdf`, 'x'])));
  const few = await scan(many, { max_files: 5 });
  assert.equal(few.totals.files, 5);
  assert.equal(few.limits_hit.files, true);
  assert.equal((await scan(many, { max_files: 20 })).complete, true);

  let clock = 0;
  const slow = await scan(many, {}, { now: () => (clock += 10), timeMs: 40 });
  assert.equal(slow.limits_hit.time, true);
  assert.ok(slow.totals.files < 20);
});

test('arguments outside the schema are refused before anything is read', async () => {
  const dir = tree();
  for (const input of [{ max_depth: 0 }, { max_depth: 17 }, { max_files: 50_001 }, { max_files: '5' }, { detect_duplicates: 1 }, { path: '' }, { path: 'a\0b' }, { follow: true }]) {
    await refuses(scan(dir, input), 'INPUT_INVALID');
  }
});

test('the tool exists only in the package wrapper, never in the table the hosted server imports', async () => {
  assert.ok(!TOOLS.some((tool) => tool.name === LOCAL_TOOL_NAME));
  let requests = 0;
  const handle = createServer({ call: async () => { requests += 1; return {}; } });
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: LOCAL_TOOL_NAME, arguments: {} } };
  assert.match((await handle(call)).result.content[0].text, /^TOOL_NOT_FOUND/);

  const dir = tree({ 'a.pdf': 'x' });
  const local = withLocalDiscovery(handle, { options: allow(dir) });
  const listed = (await local({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools;
  assert.equal(listed.length, TOOLS.length + 1);
  assert.equal(listed.at(-1).annotations.readOnlyHint, true);
  assert.equal((await local(call)).result.structuredContent.totals.files, 1);
  assert.equal(requests, 0, 'a local count makes no API request');

  const bound = withLocalDiscovery(handle, { context: {}, options: allow(dir) });
  assert.match((await bound(call)).result.content[0].text, /^LOCAL_DISCOVERY_UNAVAILABLE/);
});

test('the scanner imports no network, process or write API', () => {
  const source = readFileSync(path.join(packageDir, 'local-discovery.mjs'), 'utf8');
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(imports, ['node:crypto', 'node:fs', 'node:fs/promises', 'node:os', 'node:path']);
  assert.doesNotMatch(source, /\bfetch\(|\bimport\(|writeFile|appendFile|mkdir|unlink|rename|\brm\(/);
});

test('over stdio, the installed bin counts the allowed folder without an API key', async () => {
  const dir = tree({ 'a.pdf': 'x' });
  const env = { ...process.env, TAVONEL_LOCAL_ROOTS: dir, TAVONEL_API_KEY: '', TAVONEL_BASE_URL: 'http://127.0.0.1:1' };
  const child = spawn(process.execPath, [path.join(packageDir, 'bin', 'tavonel-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [];
  createInterface({ input: child.stdout }).on('line', (line) => lines.push(JSON.parse(line)));
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: LOCAL_TOOL_NAME } })}\n`);
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  assert.equal(lines[0].result.isError, false, lines[0].result.content[0].text);
  assert.equal(lines[0].result.structuredContent.totals.files, 1);
});
