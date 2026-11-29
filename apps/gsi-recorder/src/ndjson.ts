import { createWriteStream, type WriteStream } from 'node:fs';

export const DEFAULT_MAX_PENDING_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface RecordEnvelope {
  seq: number;
  receivedAtWallClock: string;
  receivedAtMonotonicNs: string;
  providerTimestamp?: number;
  build?: {
    providerName?: string;
    appid?: number;
    version?: number;
  };
  gsi: {
    bufferMs?: number;
    throttleMs?: number;
    tokenConfigured: boolean;
  };
  payload: Record<string, unknown>;
}

export interface NdjsonWriterOptions {
  maxPendingBytes?: number;
  onError?: (err: Error) => void;
  /** Test seam for injecting a custom WriteStream. */
  streamFactory?: (path: string) => WriteStream;
}

/** Append-only NDJSON writer with bounded byte backpressure and sticky failure state. */
export class NdjsonWriter {
  private readonly stream: WriteStream;
  private readonly maxPendingBytes: number;
  private readonly emitError?: (err: Error) => void;
  private readonly queue: Array<{ line: string; bytes: number }> = [];
  private pendingBytes = 0;
  private draining = false;
  private closed = false;
  private streamErrored = false;
  private failedError: Error | null = null;
  private drainWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private closePromise: Promise<void> | null = null;

  constructor(
    readonly path: string,
    readonly gsiParams: { bufferMs?: number; throttleMs?: number; tokenConfigured: boolean },
    options?: NdjsonWriterOptions | ((err: Error) => void),
  ) {
    const resolvedOpts = typeof options === 'function' ? { onError: options } : (options ?? {});
    this.maxPendingBytes = resolvedOpts.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
    this.emitError = resolvedOpts.onError;
    this.stream = resolvedOpts.streamFactory
      ? resolvedOpts.streamFactory(path)
      : createWriteStream(path, { flags: 'a' });
    this.stream.on('drain', () => this.onDrain());
    this.stream.on('error', (err) => this.onStreamError(err));
  }

  failure(): Error | null {
    return this.failedError;
  }

  private recordFailure(err: Error): void {
    if (!this.failedError) {
      this.failedError = err;
    }
    this.emitError?.(err);
  }

  private onStreamError(err: Error): void {
    this.streamErrored = true;
    this.recordFailure(err);
    const waiters = this.drainWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  private onDrain(): void {
    this.draining = false;
    while (this.queue.length > 0 && !this.draining && !this.streamErrored) {
      const next = this.queue.shift()!;
      this.pendingBytes -= next.bytes;
      const ok = this.stream.write(next.line);
      if (!ok) {
        this.draining = true;
        return;
      }
    }
    if ((!this.draining && this.queue.length === 0) || this.streamErrored) {
      const waiters = this.drainWaiters.splice(0);
      for (const waiter of waiters) {
        if (this.streamErrored && this.failedError) waiter.reject(this.failedError);
        else waiter.resolve();
      }
    }
  }

  write(record: Omit<RecordEnvelope, 'gsi'>): number {
    if (this.closed) throw new Error(`NDJSON writer closed: ${this.path}`);
    if (this.failedError) throw this.failedError;
    const envelope: RecordEnvelope = {
      ...record,
      gsi: { ...this.gsiParams },
    };
    const line = JSON.stringify(envelope) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    if (this.draining || this.queue.length > 0) {
      if (this.pendingBytes + bytes > this.maxPendingBytes) {
        const err = new Error(
          `NDJSON writer backpressure limit exceeded (${this.maxPendingBytes} bytes): ${this.path}`,
        );
        this.recordFailure(err);
        throw err;
      }
      this.queue.push({ line, bytes });
      this.pendingBytes += bytes;
      return record.seq;
    }
    const ok = this.stream.write(line);
    if (!ok) this.draining = true;
    return record.seq;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      if (!this.streamErrored && (this.draining || this.queue.length > 0)) {
        await new Promise<void>((resolve, reject) => {
          this.drainWaiters.push({ resolve, reject });
        }).catch(() => undefined);
      }
      if (!this.streamErrored && !this.stream.destroyed) {
        await new Promise<void>((resolve) => {
          const onError = () => {
            this.stream.off('error', onError);
            resolve();
          };
          this.stream.once('error', onError);
          this.stream.end(() => {
            this.stream.off('error', onError);
            resolve();
          });
        });
      }
      if (this.failedError) throw this.failedError;
    })();
    return this.closePromise;
  }
}
