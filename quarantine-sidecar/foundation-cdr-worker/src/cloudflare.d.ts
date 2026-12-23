interface R2PutOptions {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  onlyIf?: { etagDoesNotMatch?: string };
}

interface R2ObjectBody {
  readonly size: number;
  readonly httpMetadata?: { contentType?: string; contentDisposition?: string };
  readonly customMetadata?: Record<string, string>;
  /** The (ranged) object as a stream; the split-transmission leg digests the parent PDF from it without a copy. */
  readonly body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface R2Bucket {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null>;
  put(key: string, value: ArrayBuffer | ArrayBufferView | string, options?: R2PutOptions): Promise<unknown>;
  list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }>;
}

interface Message<Body = unknown> {
  readonly body: Body;
  /** Cloudflare Queues counts delivery attempts from 1. */
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

interface MessageBatch<Body = unknown> {
  /** The queue the batch came from; one Worker consumes both the source queue and its dead letters. */
  readonly queue?: string;
  readonly messages: readonly Message<Body>[];
}