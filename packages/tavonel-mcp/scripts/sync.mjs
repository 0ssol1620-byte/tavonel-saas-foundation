/**
 * Sync the packaged server file from its canonical source.
 *
 * The server is distributed from nextjs/public/developer/tavonel-mcp.mjs and
 * its bytes are pinned by nextjs/public/developer/channel.json — never edit
 * the packaged copy by hand. Run `npm run sync` after the source changes,
 * then commit the updated copy.
 */
import { copyFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const source = path.join(root, 'nextjs', 'public', 'developer', 'tavonel-mcp.mjs');
const target = path.join(here, '..', 'tavonel-mcp.mjs');
copyFileSync(source, target);
const bytes = readFileSync(target);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const version = (bytes.toString('utf8').match(/export const DISTRIBUTION_VERSION = "([^"]+)"/) || [])[1] || 'unknown';
console.log(`synced tavonel-mcp.mjs (${bytes.length} bytes, distribution ${version}, sha256:${sha256})`);
