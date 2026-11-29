import { createWriteStream, type WriteStream } from 'node:fs';

export const DEFAULT_MAX_PENDING_LINES = 4096;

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
  maxPendingLines?: number;
  onError?: (err: Error) => void;
}

/** Append-only NDJSON writer with bounded backpressure handling. */
export class NdjsonWriter {
  private readonly stream: WriteStream;
  private readonly maxPendingLines: number;
  private readonly emitError?: (err: Error) => void;
  private readonly queue: string[] = [];
  private draining = false;
  private closed = false;
  private lastError: Error | null = null;
  private drainWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private closePromise: Promise<void> | null = null;

  constructor(
    readonly path: string,
    readonly gsiParams: { bufferMs?: number; throttleMs?: number; tokenConfigured: boolean },
    options?: NdjsonWriterOptions | ((err: Error) => void),
  ) {
    const resolvedOpts = typeof options === 'function' ? { onError: options } : (options ?? {});
    this.maxPendingLines = resolvedOpts.maxPendingLines ?? DEFAULT_MAX_PENDING_LINES;
    this.emitError = resolvedOpts.onError;
    this.stream = createWriteStream(path, { flags: 'a' });
    this.stream.on('drain', () => this.onDrain());
    this.stream.on('error', (err) => this.onStreamError(err));
  }

  private onStreamError(err: Error): void {
    this.lastError = err;
    this.emitError?.(err);
    const waiters = this.drainWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  private onDrain(): void {
    this.draining = false;
    while (this.queue.length > 0 && !this.draining) {
      const next = this.queue.shift()!;
      const ok = this.stream.write(next);
      if (!ok) {
        this.draining = true;
        return;
      }
    }
    if (!this.draining && this.queue.length === 0) {
      const waiters = this.drainWaiters.splice(0);
      for (const waiter of waiters) waiter.resolve();
    }
  }

  write(record: Omit<RecordEnvelope, 'gsi'>): number {
    if (this.closed) throw new Error(`NDJSON writer closed: ${this.path}`);
    if (this.lastError) throw this.lastError;
    const envelope: RecordEnvelope = {
      ...record,
      gsi: { ...this.gsiParams },
    };
    const line = JSON.stringify(envelope) + '\n';
    if (this.draining || this.queue.length > 0) {
      if (this.queue.length >= this.maxPendingLines) {
        const err = new Error(
          `NDJSON writer backpressure limit exceeded (${this.maxPendingLines} pending lines): ${this.path}`,
        );
        this.emitError?.(err);
        throw err;
      }
      this.queue.push(line);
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
      if (this.lastError) throw this.lastError;
      if (this.draining || this.queue.length > 0) {
        await new Promise<void>((resolve, reject) => {
          this.drainWaiters.push({ resolve, reject });
        });
      }
      if (this.lastError) throw this.lastError;
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.stream.off('error', onError);
          reject(err);
        };
        this.stream.once('error', onError);
        this.stream.end(() => {
          this.stream.off('error', onError);
          if (this.lastError) reject(this.lastError);
          else resolve();
        });
      });
    })();
    return this.closePromise;
  }
}
