import dns from "node:dns";
import https from "node:https";
import tls from "node:tls";
import { generateKeyPairSync, sign } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CIMD_MAX_BYTES,
  CIMD_TIMEOUT_MS,
  CIMD_TOTAL_MS,
  fetchCimdDocument,
  resetCimdCache,
  resolveCimdClient,
  type CimdFetch,
} from "./remote-mcp-cimd";

/*
  WO-MCP-CIMD-FETCH: the production `fetchCimdDocument` driven through a real `https.request` and a real TLS socket.

  The server is an https server on 127.0.0.1 inside this process, with a certificate made here (node:crypto signs a
  hand-built DER X.509; no dependency, no file, no secret). The one thing replaced is where the socket is dialled: a
  request-level agent whose createConnection runs the connection's OWN lookup option -- the production one -- and then
  swaps whatever public address it returned for 127.0.0.1. dns.lookup is stubbed to answer a public address, so the
  production address check runs against a real answer, and everything after it (TLS, SNI, Host, the response stream,
  the size and time caps) is the real client. No production line is changed or injected.

  What this does not prove: the platform's resolver, a real certificate chain, or a server that is not on loopback.
*/

const CID = "https://client.example/oauth/client.json";
const REDIRECT = "https://client.example/callback";
const PUBLIC = "93.184.216.34";
const MARKER = "DOCUMENT-TEXT-MARKER-7f3a9c";
const acceptable = (uri: unknown) => typeof uri === "string" && uri.startsWith("https://");
const clean = (name: unknown) => (typeof name === "string" ? name.slice(0, 48) : "Unnamed MCP client");
const documentFor = (clientId = CID, extra: Record<string, unknown> = {}) => JSON.stringify({ client_id: clientId, client_name: "Example CLI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...extra });

/* ------------------------------------------------------- a certificate, made here */

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? Buffer.from([body.length]) : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 255]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const text = (tag: number, value: string) => der(tag, Buffer.from(value, "ascii"));

function selfSigned(name: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecdsaSha256 = der(0x30, oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  const subject = der(0x30, der(0x31, der(0x30, oid(0x55, 0x04, 0x03), text(0x0c, name))));
  const altName = der(0x30, oid(0x55, 0x1d, 0x11), der(0x04, der(0x30, text(0x82, name))));
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsaSha256, subject,
    der(0x30, text(0x17, "250101000000Z"), text(0x17, "450101000000Z")), subject,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, der(0x30, altName)));
  const certificate = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)));
  const lines = certificate.toString("base64").match(/.{1,64}/g)!.join("\n");
  return { cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`, key: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

/* ------------------------------------------------------------------ the server */

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
let server: https.Server;
let port = 0;
let pem: { cert: string; key: string };
let handler: Handler = (_request, response) => response.end();
let tcpConnections = 0;
let hits: Array<{ method: string; url: string; host: string | undefined; sni: string | undefined; accept: string | undefined; userAgent: string | undefined }> = [];

beforeAll(async () => {
  pem = selfSigned("client.example");
  server = https.createServer(pem, (request, response) => {
    hits.push({ method: request.method ?? "", url: request.url ?? "", host: request.headers.host, sni: (request.socket as tls.TLSSocket).servername || undefined, accept: request.headers.accept, userAgent: request.headers["user-agent"] });
    handler(request, response);
  });
  server.on("connection", () => { tcpConnections += 1; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

type LookupAnswer = Array<{ address: string; family: number }>;
type LookupFn = (host: string, options: object, callback: (error: Error | null, found: string | LookupAnswer, family?: number) => void) => void;
let lookups: Array<{ host: string; options: object }> = [];
let produced: string[][] = [];
let seen: https.RequestOptions[] = [];

/** dns.lookup answers each name resolution with the next set (the last repeats). */
function resolverAnswers(...sets: LookupAnswer[]) {
  let next = 0;
  vi.spyOn(dns, "lookup").mockImplementation(((host: string, options: object, callback: (error: null, found: LookupAnswer) => void) => {
    lookups.push({ host, options });
    callback(null, sets[Math.min(next++, sets.length - 1)]!);
  }) as never);
}
const publicAnswer: LookupAnswer = [{ address: PUBLIC, family: 4 }];

beforeEach(() => {
  hits = []; tcpConnections = 0; lookups = []; produced = []; seen = [];
  handler = (_request, response) => response.end();
  resetCimdCache();
  const real = https.request;
  vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, callback?: (response: IncomingMessage) => void) => {
    seen.push(options);
    const agent = new https.Agent();
    agent.createConnection = ((connectOptions: tls.ConnectionOptions & { lookup?: LookupFn }) => {
      // net does exactly this: the lookup option when there is one, dns.lookup when there is not.
      const upstream = connectOptions.lookup ?? (dns.lookup as unknown as LookupFn);
      const lookup: LookupFn = (host, lookupOptions, done) => upstream(host, lookupOptions, (error, found, family) => {
        if (error) return done(error, found, family);
        produced.push(Array.isArray(found) ? found.map((entry) => entry.address) : [found]);
        return Array.isArray(found) ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
      });
      return tls.connect({ ...connectOptions, port, ca: pem.cert, lookup } as tls.ConnectionOptions);
    }) as never;
    return (real as (...args: unknown[]) => unknown).call(https, { ...options, agent }, callback);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const json = (body: string, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Handler => (_request, response) => {
  response.writeHead(status, headers);
  response.end(body);
};

/* ======================================================================= success */

describe("the production fetch, over a real TLS socket", () => {
  it("resolves a public address through the connection's own lookup, parses the 200 JSON, and speaks as client.example", async () => {
    resolverAnswers(publicAnswer);
    handler = json(documentFor());
    const response = await fetchCimdDocument(new URL(CID));
    expect(response.status).toBe(200);
    expect(response.contentType).toBe("application/json");
    expect(JSON.parse(response.body)).toMatchObject({ client_id: CID, redirect_uris: [REDIRECT] });
    // One resolution, made by the connection with the production flags; the socket went where that one answer pointed.
    expect(lookups).toEqual([{ host: "client.example", options: { all: true, verbatim: true } }]);
    expect(produced).toEqual([[PUBLIC]]);
    expect(tcpConnections).toBe(1);
    // The Host header and the TLS server name are the client id's host, with no port: the check and the request name one origin.
    expect(hits).toEqual([{ method: "GET", url: "/oauth/client.json", host: "client.example", sni: "client.example", accept: "application/json", userAgent: "tavonel-mcp-cimd/1" }]);
    // Certificate verification is not switched off, the scheme is https and the port the default one.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ protocol: "https:", hostname: "client.example", port: 443, path: "/oauth/client.json", method: "GET" });
    expect(seen[0]!.rejectUnauthorized).not.toBe(false);
    expect(seen[0]!.timeout).toBe(CIMD_TIMEOUT_MS);
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(CIMD_TOTAL_MS).toBe(5_000);
    expect(seen[0]!.headers).toEqual({ accept: "application/json", "user-agent": "tavonel-mcp-cimd/1" });
  });

  it("completes resolveCimdClient with no injected fetch: the client's name and redirect URIs are read from the document", async () => {
    resolverAnswers(publicAnswer);
    handler = json(documentFor());
    expect(await resolveCimdClient(CID, { acceptable, clean })).toEqual({ ok: true, client: { name: "Example CLI", redirectUris: [REDIRECT] } });
    expect(hits).toHaveLength(1);
  });

  it("judges the answer once: a name that would answer public and then private is connected on the first answer, never resolved again", async () => {
    resolverAnswers(publicAnswer, [{ address: "10.0.0.1", family: 4 }]);
    handler = json(documentFor());
    expect((await fetchCimdDocument(new URL(CID))).status).toBe(200);
    expect(lookups).toHaveLength(1);
    expect(produced).toEqual([[PUBLIC]]);
  });

  it("hands the socket a lookup that answers both callback shapes (all true and all false) and refuses a mixed answer in both", async () => {
    resolverAnswers(publicAnswer);
    handler = json(documentFor());
    await fetchCimdDocument(new URL(CID));
    const lookup = seen[0]!.lookup as unknown as LookupFn;
    const ask = (options: object) => new Promise<{ error: Error | null; found: unknown; family: unknown }>((resolve) => lookup("client.example", options, (error, found, family) => resolve({ error, found, family })));
    expect(await ask({ all: true })).toEqual({ error: null, found: publicAnswer, family: undefined });
    expect(await ask({ all: false })).toEqual({ error: null, found: PUBLIC, family: 4 });
    expect(await ask({})).toEqual({ error: null, found: PUBLIC, family: 4 });
    resolverAnswers([{ address: PUBLIC, family: 4 }, { address: "::ffff:10.0.0.1", family: 6 }]);
    for (const options of [{ all: true }, { all: false }, {}]) expect((await ask(options)).error?.message, JSON.stringify(options)).toBe("CIMD_TARGET_NOT_PUBLIC");
  });
});

/* ===================================================================== SSRF ranges */

describe("the production fetch refuses a non-public answer before any socket is opened", () => {
  const refused: Array<[string, LookupAnswer]> = [
    ["loopback", [{ address: "127.0.0.1", family: 4 }]],
    ["private 10/8", [{ address: "10.0.0.1", family: 4 }]],
    ["private 172.16/12", [{ address: "172.16.0.1", family: 4 }]],
    ["private 192.168/16", [{ address: "192.168.1.1", family: 4 }]],
    ["link-local", [{ address: "169.254.1.1", family: 4 }]],
    ["cloud metadata 169.254.169.254", [{ address: "169.254.169.254", family: 4 }]],
    ["CGNAT", [{ address: "100.64.0.1", family: 4 }]],
    ["IPv6 loopback", [{ address: "::1", family: 6 }]],
    ["IPv6 link-local", [{ address: "fe80::1", family: 6 }]],
    ["IPv6 unique-local", [{ address: "fd00::1", family: 6 }]],
    ["IPv4-mapped private ::ffff:10.0.0.1", [{ address: "::ffff:10.0.0.1", family: 6 }]],
    ["IPv4-mapped loopback ::ffff:127.0.0.1", [{ address: "::ffff:127.0.0.1", family: 6 }]],
    ["IPv4-mapped metadata ::ffff:169.254.169.254", [{ address: "::ffff:169.254.169.254", family: 6 }]],
    ["IPv4-mapped in hex ::ffff:a00:1", [{ address: "::ffff:a00:1", family: 6 }]],
    ["a public answer beside a mapped private one", [{ address: PUBLIC, family: 4 }, { address: "::ffff:10.0.0.1", family: 6 }]],
    ["a public answer beside the metadata address", [{ address: PUBLIC, family: 4 }, { address: "169.254.169.254", family: 4 }]],
  ];
  it.each(refused)("%s", async (_label, answer) => {
    resolverAnswers(answer);
    handler = json(documentFor());
    await expect(fetchCimdDocument(new URL(CID))).rejects.toThrow("CIMD_TARGET_NOT_PUBLIC");
    expect(produced).toEqual([]);
    expect(tcpConnections).toBe(0);
    expect(hits).toEqual([]);
  });

  it("through resolveCimdClient the refusal is a code that names no address", async () => {
    resolverAnswers([{ address: "::ffff:10.0.0.1", family: 6 }]);
    const result = await resolveCimdClient(CID, { acceptable, clean });
    expect(result).toEqual({ ok: false, code: "CIMD_TARGET_NOT_PUBLIC" });
    expect(tcpConnections).toBe(0);
  });
});

/* =============================================================== redirect, scheme */

describe("the production fetch follows nothing and speaks https only", () => {
  it("answers a 302 as a 302, never requests its Location, and resolveCimdClient says CIMD_REDIRECT_REFUSED", async () => {
    resolverAnswers(publicAnswer);
    handler = (_request, response) => { response.writeHead(302, { location: "https://client.example/second.json" }); response.end(); };
    const raw = await fetchCimdDocument(new URL(CID));
    expect(raw.status).toBe(302);
    expect(hits.map((hit) => hit.url)).toEqual(["/oauth/client.json"]);
    resetCimdCache();
    expect(await resolveCimdClient(CID, { acceptable, clean })).toEqual({ ok: false, code: "CIMD_REDIRECT_REFUSED" });
    expect(hits.map((hit) => hit.url)).toEqual(["/oauth/client.json", "/oauth/client.json"]);
    expect(lookups).toHaveLength(2);
  });

  it("opens no connection for an http URL, an IP literal, a port or userinfo: the client id is refused before any request", async () => {
    resolverAnswers(publicAnswer);
    handler = json(documentFor());
    for (const id of ["http://client.example/c.json", "https://127.0.0.1/c.json", "https://client.example:8443/c.json", "https://user:pw@client.example/c.json", "ftp://client.example/c.json"]) {
      expect(await resolveCimdClient(id, { acceptable, clean }), id).toEqual({ ok: false, code: "CIMD_CLIENT_ID_INVALID" });
    }
    expect(seen).toEqual([]);
    expect(lookups).toEqual([]);
    expect(tcpConnections).toBe(0);
  });
});

/* ================================================================ size and time */

describe("the production fetch is size and time capped, on a real stream", () => {
  it("returns a body of exactly CIMD_MAX_BYTES and destroys the stream one byte past it, answering CIMD_TOO_LARGE", async () => {
    resolverAnswers(publicAnswer);
    handler = json("x".repeat(CIMD_MAX_BYTES));
    expect((await fetchCimdDocument(new URL(CID))).body).toHaveLength(CIMD_MAX_BYTES);
    handler = json("x".repeat(CIMD_MAX_BYTES + 1));
    await expect(fetchCimdDocument(new URL(CID))).rejects.toThrow("CIMD_TOO_LARGE");
  });

  it("stops reading a stream that never ends: the server is cut off long before it has sent a megabyte, and the code is CIMD_TOO_LARGE", async () => {
    resolverAnswers(publicAnswer);
    let sent = 0;
    let closed: Promise<void> = Promise.resolve();
    handler = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => { sent += 8192; response.write("y".repeat(8192)); if (sent >= 4 * 1024 * 1024) { clearInterval(timer); response.end(); } }, 2);
      closed = new Promise<void>((resolve) => response.on("close", () => { clearInterval(timer); resolve(); }));
    };
    expect(await resolveCimdClient(CID, { acceptable, clean })).toEqual({ ok: false, code: "CIMD_TOO_LARGE" });
    await closed;
    expect(sent).toBeLessThan(1024 * 1024);
  });

  it("ends a server that sends headers and then nothing, and one that drips a byte at a time, with CIMD_TIMEOUT at about five seconds", async () => {
    resolverAnswers(publicAnswer);
    const cleanup: Array<() => void> = [];
    handler = (request, response) => {
      if (request.url === "/silent") return; // never answers: the idle timeout is the only thing that can end it
      response.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => response.write(" "), 400); // a byte every 400 ms resets an idle timer for ever
      cleanup.push(() => clearInterval(timer));
      response.on("close", () => clearInterval(timer));
    };
    const started = Date.now();
    const outcomes = await Promise.allSettled([fetchCimdDocument(new URL("https://client.example/silent")), fetchCimdDocument(new URL("https://client.example/drip"))]);
    const elapsed = Date.now() - started;
    for (const outcome of outcomes) {
      expect(outcome.status).toBe("rejected");
      expect((outcome as PromiseRejectedResult).reason).toMatchObject({ message: "CIMD_TIMEOUT" });
    }
    for (const stop of cleanup) stop();
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(8_000);
  }, 20_000);
});

/* ==================================================================== no echo */

describe("no refusal or success path writes the host, the address, the client id or the document to the console", () => {
  it("says only codes", async () => {
    const lines: string[] = [];
    for (const method of ["debug", "error", "info", "log", "warn"] as const) vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); });
    const cases: Array<[string, LookupAnswer, Handler]> = [
      ["success", publicAnswer, json(documentFor(CID, { client_name: MARKER }))],
      ["not public", [{ address: "10.0.0.1", family: 4 }], json(documentFor())],
      ["redirect", publicAnswer, (_request, response) => { response.writeHead(307, { location: `https://127.0.0.1:${port}/${MARKER}` }); response.end(); }],
      ["not 200", publicAnswer, json(MARKER, 500)],
      ["wrong type", publicAnswer, json(documentFor(), 200, { "content-type": "text/html" })],
      ["not json", publicAnswer, json(MARKER)],
      ["too large", publicAnswer, json(`${MARKER}${"z".repeat(CIMD_MAX_BYTES)}`)],
      ["wrong client id", publicAnswer, json(documentFor(`https://client.example/${MARKER}.json`))],
      ["secret named", publicAnswer, json(documentFor(CID, { client_secret: MARKER }))],
    ];
    const results: unknown[] = [];
    for (const [, answer, respond] of cases) {
      resetCimdCache();
      resolverAnswers(answer);
      handler = respond;
      results.push(await resolveCimdClient(CID, { acceptable, clean, source: "one-caller" }));
    }
    expect(results.map((result) => (result as { ok: boolean }).ok)).toEqual([true, false, false, false, false, false, false, false, false]);
    const everything = `${lines.join("\n")}\n${JSON.stringify(results.slice(1))}`;
    for (const forbidden of ["client.example", PUBLIC, "10.0.0.1", "127.0.0.1", String(port), MARKER, "oauth/client.json"]) expect(everything, forbidden).not.toContain(forbidden);
    expect(lines).toEqual([]);
  });
});

/* ===================================================================== bounds */

describe("the document cache stays within its bound", () => {
  it("holds the 200 most recent client ids: the first of 205 is fetched again, the last is served from the cache", async () => {
    let calls: string[] = [];
    const fetchDocument: CimdFetch = async (url) => { calls.push(url.href); return { status: 200, contentType: "application/json", body: documentFor(url.href) }; };
    const idOf = (n: number) => `https://client.example/c${n}.json`;
    let at = 10_000_000;
    // One start every 1.4 s: inside the per-minute budgets, and 205 of them still inside the 5-minute cache TTL.
    for (let n = 0; n < 205; n += 1) {
      at += 1_400;
      expect((await resolveCimdClient(idOf(n), { acceptable, clean, fetchDocument, source: `s${n}`, now: () => at })).ok, String(n)).toBe(true);
    }
    expect(calls).toHaveLength(205);
    calls = [];
    expect((await resolveCimdClient(idOf(204), { acceptable, clean, fetchDocument, source: "later", now: () => at })).ok).toBe(true);
    expect(calls).toEqual([]);
    expect((await resolveCimdClient(idOf(0), { acceptable, clean, fetchDocument, source: "later", now: () => at })).ok).toBe(true);
    expect(calls).toEqual([idOf(0)]);
  });
});

describe("the content type check", () => {
  const typed = (contentType: string | null): CimdFetch => async () => ({ status: 200, contentType, body: documentFor() });
  it("takes application/json with a charset or in any case, and refuses html, xml, text and a missing type", async () => {
    for (const accepted of ["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"]) {
      resetCimdCache();
      expect((await resolveCimdClient(CID, { acceptable, clean, fetchDocument: typed(accepted) })).ok, accepted).toBe(true);
    }
    for (const refused of ["text/html", "application/xml", "text/plain", "", null]) {
      resetCimdCache();
      expect(await resolveCimdClient(CID, { acceptable, clean, fetchDocument: typed(refused) }), String(refused)).toEqual({ ok: false, code: "CIMD_FETCH_FAILED" });
    }
  });
  // Decision (owner): the media type token must be exactly application/json; parameters after ";" are allowed.
  // These run the production fetch over the real TLS socket, so the header is what the wire carried.
  const overTls = async (contentType: string | undefined) => {
    resetCimdCache();
    resolverAnswers(publicAnswer);
    handler = json(documentFor(), 200, contentType === undefined ? {} : { "content-type": contentType });
    return resolveCimdClient(CID, { acceptable, clean });
  };
  it("over a real TLS socket takes application/json in any case, with optional whitespace and parameters", async () => {
    for (const accepted of ["application/json", "Application/JSON", "application/json; charset=utf-8", "application/json ;charset=UTF-8", " application/json "]) {
      expect((await overTls(accepted)).ok, accepted).toBe(true);
    }
  });
  it("over a real TLS socket refuses every lookalike of application/json with the same CIMD_FETCH_FAILED as any other non-JSON type", async () => {
    for (const refused of ["application/jsonx", "application/json-seq", "application/jsonl", "application/json+x", "application/jsonx; charset=utf-8", "text/json", "application/json, text/html", "text/html, application/json", "x-application/json", "", undefined]) {
      expect(await overTls(refused), String(refused)).toEqual({ ok: false, code: "CIMD_FETCH_FAILED" });
    }
  });
});
