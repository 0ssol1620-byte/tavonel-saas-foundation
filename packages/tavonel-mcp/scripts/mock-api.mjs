/**
 * A local stand-in for the TAVONEL API, holding one synthetic World.
 *
 * It answers only the reads the stdio server makes, over real HTTP on 127.0.0.1, and records
 * every request so the end-to-end run can assert what actually left the server process.
 * It proves the client side of the contract. It says nothing about the deployed API.
 */
import { createServer } from 'node:http';

export const API_KEY = 'tvnl_live_e2e_synthetic_key';
export const COLLECTION_ID = `collection-${'a'.repeat(32)}`;
export const OBJECT_ID = `object-${'b'.repeat(32)}`;
export const RELATION_ID = `relation-${'c'.repeat(32)}`;
export const EVIDENCE_ID = `evidence-${'d'.repeat(32)}`;
export const EXCERPT = 'Synthetic retention period is thirty days.';

const activeWorld = { collectionId: COLLECTION_ID, revision: 1 };

const lenses = {
  objects: [{ id: OBJECT_ID }],
  relations: [{ id: RELATION_ID }],
  evidence: [{ id: EVIDENCE_ID, pageNumber1: 2, bbox1000: [10, 20, 500, 60] }],
};

function route(method, path) {
  if (method === 'GET' && path === '/api/v1/documents') return { documents: [{ documentId: 'source-e2e' }] };
  if (method === 'GET' && path === '/api/v1/collections') {
    return { code: 'COLLECTIONS_LISTED', collections: [{ collectionId: COLLECTION_ID }] };
  }
  if (method === 'GET' && path === `/api/v1/world/${COLLECTION_ID}`) return { code: 'OK', model: { id: COLLECTION_ID } };
  for (const [lens, items] of Object.entries(lenses)) {
    if (method === 'GET' && path === `/api/v1/world/${COLLECTION_ID}/${lens}`) return { code: 'OK', [lens]: items };
  }
  if (method === 'POST' && path === `/api/v1/collections/${COLLECTION_ID}/search`) {
    return {
      code: 'SEARCH_RESULTS',
      retrievalPath: 'compiled-retrieval-v1',
      degradations: [],
      activeWorld,
      contextPacket: {
        worldId: COLLECTION_ID,
        worldVersion: 1,
        retrievalProfile: 'e2e',
        question: 'retention period',
        items: [{ unitId: 'unit-1', text: EXCERPT, sourceVersionId: 'source-e2e@1', evidenceIds: [EVIDENCE_ID], pageNumber1: 2, bbox1000: [10, 20, 500, 60] }],
      },
    };
  }
  if (method === 'POST' && path === `/api/v1/collections/${COLLECTION_ID}/ask`) {
    return { code: 'GROUNDED_ANSWER', answer: 'Thirty days.', citations: [{ evidenceId: EVIDENCE_ID }], retrievalPath: 'compiled-retrieval-v1', activeWorld };
  }
  return null;
}

/**
 * `override(request)` may return `{ status, headers, body }` to replace one answer, which is how
 * the run exercises refusals.
 */
export async function startMockApi() {
  const requests = [];
  const state = { override: null };
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const url = new URL(request.url, 'http://127.0.0.1');
    const seen = { method: request.method, path: url.pathname, query: url.search, headers: request.headers, body: text ? JSON.parse(text) : null };
    requests.push(seen);

    const send = (status, body, headers = {}) => {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      response.writeHead(status, { 'content-type': 'application/json', 'x-tavonel-api-version': '1', ...headers });
      response.end(raw);
    };
    const forced = state.override?.(seen);
    if (forced) return send(forced.status ?? 200, forced.body ?? {}, forced.headers);
    if (request.headers.authorization !== `Bearer ${API_KEY}`) return send(401, { code: 'API_KEY_INVALID' });
    if (request.method === 'GET' && url.pathname === `/api/v1/collections/${COLLECTION_ID}/download`) {
      return send(200, 'PK-synthetic-package', {
        'x-tavonel-export-manifest-sha256': 'e'.repeat(64),
        'x-tavonel-export-key-id': 'e2e-key',
        'x-tavonel-candidate-promotion': 'active',
      });
    }
    const body = route(request.method, url.pathname);
    return body ? send(200, body) : send(404, { code: 'NOT_FOUND' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
