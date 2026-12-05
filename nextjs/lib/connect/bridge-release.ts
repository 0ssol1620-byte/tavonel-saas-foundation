/*
  WO-CN-12B — what the download channel says about the bridge, read from the channel record itself. The page never states
  that the bridge can be downloaded because a work order says so: it states it because `channel.json` lists an asset named
  `bridge` with an address and a SHA-256. Today that asset is not listed (CN-INT-0 adds it), so `released` is false and the page
  says exactly that.
*/

export type ChannelRecord = {
  readonly version?: unknown;
  readonly minimumPython?: unknown;
  readonly assets?: Readonly<Record<string, { readonly url?: unknown; readonly sha256?: unknown } | undefined>>;
};

export type BridgeRelease =
  | { readonly released: false; readonly minimumPython: string | null }
  | {
      readonly released: true;
      readonly version: string;
      readonly minimumPython: string | null;
      readonly file: { readonly url: string; readonly sha256: string; readonly name: string };
    };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PYTHON = /^[0-9]+\.[0-9]+$/;

/** Only an https address on tavonel.com under /developer/ counts: the channel is published there and nowhere else. */
const ASSET_URL = /^https:\/\/tavonel\.com\/developer\/(tavonel-bridge\.py)$/;

export function bridgeReleaseFromChannel(channel: ChannelRecord): BridgeRelease {
  const minimumPython = typeof channel.minimumPython === "string" && PYTHON.test(channel.minimumPython) ? channel.minimumPython : null;
  const asset = channel.assets?.bridge;
  const url = asset && typeof asset.url === "string" ? ASSET_URL.exec(asset.url) : null;
  if (!asset || !url || typeof asset.sha256 !== "string" || !DIGEST.test(asset.sha256) || typeof channel.version !== "string") {
    return { released: false, minimumPython };
  }
  return { released: true, version: channel.version, minimumPython, file: { url: asset.url as string, sha256: asset.sha256, name: url[1]! } };
}
