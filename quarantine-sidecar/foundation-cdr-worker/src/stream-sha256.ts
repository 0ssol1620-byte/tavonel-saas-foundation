/*
 * SHA-256 of a ReadableStream without holding the body (the split-transmission leg digests a 42 MiB
 * parent PDF in an isolate with a 128 MiB budget).
 *
 * workerd: crypto.DigestStream pipes the body through the native hash. Anywhere it is missing (node
 * test runs, an older runtime) a small incremental SHA-256 below takes its place. Same answer either
 * way; the fallback is checked against WebCrypto and a known vector in stream-sha256.test.ts.
 * The fallback is plain JS (a few MB/s to tens of MB/s, unmeasured here), so on workerd the native
 * path is the one that is expected to run.
 */

function primes(count: number): number[] {
  const found: number[] = [];
  for (let n = 2; found.length < count; n += 1) {
    if (found.every((p) => n % p !== 0)) found.push(n);
  }
  return found;
}
const frac32 = (x: number) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
const K = new Uint32Array(primes(64).map((p) => frac32(Math.cbrt(p))));
const H0 = new Uint32Array(primes(8).map((p) => frac32(Math.sqrt(p))));

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export class IncrementalSha256 {
  private readonly h = new Uint32Array(H0);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private filled = 0;
  private total = 0;

  update(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    let i = 0;
    if (this.filled > 0) {
      const take = Math.min(64 - this.filled, chunk.byteLength);
      this.block.set(chunk.subarray(0, take), this.filled);
      this.filled += take;
      i = take;
      if (this.filled < 64) return;
      this.compress(this.block, 0);
      this.filled = 0;
    }
    for (; i + 64 <= chunk.byteLength; i += 64) this.compress(chunk, i);
    if (i < chunk.byteLength) {
      this.block.set(chunk.subarray(i), 0);
      this.filled = chunk.byteLength - i;
    }
  }

  digestHex(): string {
    const bitsHigh = Math.floor(this.total / 0x20000000);
    const bitsLow = (this.total << 3) >>> 0;
    const padLength = this.filled < 56 ? 56 - this.filled : 120 - this.filled;
    const tail = new Uint8Array(padLength + 8);
    tail[0] = 0x80;
    new DataView(tail.buffer).setUint32(padLength, bitsHigh);
    new DataView(tail.buffer).setUint32(padLength + 4, bitsLow);
    const total = this.total;
    this.update(tail);
    this.total = total;
    return [...this.h].map((word) => word.toString(16).padStart(8, "0")).join("");
  }

  private compress(data: Uint8Array, offset: number): void {
    const w = this.w;
    for (let t = 0; t < 16; t += 1) {
      const o = offset + t * 4;
      w[t] = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0;
    }
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = this.h;
    for (let t = 0; t < 64; t += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[t] + w[t]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const h = this.h;
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
}

type DigestStreamCtor = new (algorithm: "SHA-256") => WritableStream<BufferSource> & { readonly digest: Promise<ArrayBuffer> };

/** "sha256:<hex>" (the worker's digest-header form) of a stream, consuming it. */
export async function streamSha256Header(
  stream: ReadableStream<Uint8Array>,
  digestStream: DigestStreamCtor | null = (crypto as unknown as { DigestStream?: DigestStreamCtor }).DigestStream ?? null,
): Promise<string> {
  if (digestStream) {
    const sink = new digestStream("SHA-256");
    await stream.pipeTo(sink as unknown as WritableStream<Uint8Array>);
    return `sha256:${[...new Uint8Array(await sink.digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  const hash = new IncrementalSha256();
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  return `sha256:${hash.digestHex()}`;
}
