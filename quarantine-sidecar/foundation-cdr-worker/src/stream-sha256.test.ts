import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import { IncrementalSha256, streamSha256Header } from "./stream-sha256";

const bytesOf = (length: number) => {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + 7) & 0xff;
  return out;
};

/** A stream that hands the bytes out in uneven slices, so block boundaries are crossed. */
function sliced(data: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  let offset = 0;
  let turn = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) { controller.close(); return; }
      const size = sizes[turn++ % sizes.length];
      controller.enqueue(data.slice(offset, offset + size));
      offset += size;
    },
  });
}

describe("streaming SHA-256 (parent digest without a second copy of the PDF)", () => {
  it("known vectors: empty and 'abc'", () => {
    assert.equal(new IncrementalSha256().digestHex(), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const abc = new IncrementalSha256();
    abc.update(new TextEncoder().encode("abc"));
    assert.equal(abc.digestHex(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 65_537]) {
    it(`fallback equals WebCrypto at ${length} bytes, fed in odd slices`, async () => {
      const data = bytesOf(length);
      assert.equal(await streamSha256Header(sliced(data, [1, 13, 64, 100, 7]), null), await sha256DigestHeader(data));
    });
  }

  it("a 5 MiB stream through the fallback matches WebCrypto", async () => {
    const data = bytesOf(5 * 1024 * 1024 + 3);
    // Node has no DigestStream; null forces the fallback explicitly.
    assert.equal(await streamSha256Header(sliced(data, [65_536]), null), await sha256DigestHeader(data));
  });

  it("uses crypto.DigestStream when the runtime provides one (workerd), and never the JS fallback then", async () => {
    const data = bytesOf(10_000);
    const seen: Uint8Array[] = [];
    class FakeDigestStream extends WritableStream<BufferSource> {
      readonly digest: Promise<ArrayBuffer>;
      constructor(readonly algorithm: "SHA-256") {
        let resolve!: (value: ArrayBuffer) => void;
        const digest = new Promise<ArrayBuffer>((r) => { resolve = r; });
        super({
          write(chunk) { seen.push(new Uint8Array(chunk as ArrayBuffer).slice()); },
          async close() {
            const all = new Uint8Array(seen.reduce((n, c) => n + c.byteLength, 0));
            let at = 0;
            for (const c of seen) { all.set(c, at); at += c.byteLength; }
            resolve(await crypto.subtle.digest("SHA-256", all));
          },
        });
        this.digest = digest;
      }
    }
    assert.equal(await streamSha256Header(sliced(data, [999]), FakeDigestStream), await sha256DigestHeader(data));
    assert.ok(seen.length > 1, "the body was piped in slices, not collected first by the caller");
  });
});
