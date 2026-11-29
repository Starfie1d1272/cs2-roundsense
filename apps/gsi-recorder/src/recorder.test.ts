import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GsiPayload } from '@cs2-toolkit/gsi';
import { createGsiReceiver, type GsiReceiver } from '@cs2-toolkit/gsi/node';
import { NdjsonWriter } from './ndjson.js';

const TOKEN = 'test-token-123';
let dir: string;
let writer: NdjsonWriter;
let path: string;
let receiver: GsiReceiver;
let url: string;

function payload(overrides: Record<string, unknown> = {}): GsiPayload & Record<string, unknown> {
  return {
    provider: {
      name: 'Counter-Strike: Global Offensive',
      appid: 730,
      version: 14204,
      timestamp: 1754500000,
    },
    map: { phase: 'live', round: 1 },
    round: { phase: 'live', bomb: null },
    ...overrides,
  };
}

describe('gsi-recorder integration: @cs2-toolkit/gsi receiver → rawPayload → NdjsonWriter', () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roundsense-rec-'));
    path = join(dir, 'rec.ndjson');
    writer = new NdjsonWriter(path, { bufferMs: 100, throttleMs: 500, tokenConfigured: true });
    receiver = createGsiReceiver({
      host: '127.0.0.1',
      port: 0,
      auth: { token: TOKEN },
      onFrame: (frame) => {
        const parsed = frame.result.ok ? frame.result.payload : undefined;
        writer.write({
          seq: frame.seq,
          receivedAtWallClock: frame.receivedAt,
          receivedAtMonotonicNs: frame.receivedMonotonicNs.toString(),
          providerTimestamp: parsed?.provider?.timestamp,
          build: parsed?.provider
            ? {
                providerName: parsed.provider.name,
                appid: parsed.provider.appid,
                version: parsed.provider.version,
              }
            : undefined,
          payload: frame.rawPayload,
        });
      },
    });
    const addr = await receiver.listen();
    url = `http://${addr.host}:${addr.port}/`;
  });

  afterEach(async () => {
    await receiver.close();
    await writer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records rawPayload with unknown fields preserved, dual clocks, frame.seq, and NO auth', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        payload({
          auth: { token: TOKEN },
          custom_unknown_root: { nested: 42 },
          player: {
            steamid: '76561198000000001',
            custom_player_field: 'preserved',
          },
        }),
      ),
    });
    expect(res.status).toBe(204);
    await writer.close();

    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]!);
    expect(rec.seq).toBe(0);
    expect(rec.receivedAtWallClock).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof rec.receivedAtMonotonicNs).toBe('string');
    expect(BigInt(rec.receivedAtMonotonicNs)).toBeGreaterThan(0n);
    expect(rec.providerTimestamp).toBe(1754500000);
    expect(rec.build).toEqual({
      providerName: 'Counter-Strike: Global Offensive',
      appid: 730,
      version: 14204,
    });
    expect(rec.gsi).toEqual({ bufferMs: 100, throttleMs: 500, tokenConfigured: true });
    // auth must NOT be recorded, unknown fields MUST be preserved
    expect(rec.payload).not.toHaveProperty('auth');
    expect(rec.payload.custom_unknown_root).toEqual({ nested: 42 });
    expect(rec.payload.player.custom_player_field).toBe('preserved');
    expect(rec.payload.map.phase).toBe('live');
  });

  it('rejects wrong token with 401 and writes nothing', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload({ auth: { token: 'wrong' } })),
    });
    expect(res.status).toBe(401);
    await writer.close();
    expect(readFileSync(path, 'utf8').trim()).toBe('');
  });

  it('preserves explicit frame.seq without renumbering', async () => {
    writer.write({
      seq: 5,
      receivedAtWallClock: '2026-08-07T00:00:00.000Z',
      receivedAtMonotonicNs: '100',
      payload: { map: { round: 1 } },
    });
    writer.write({
      seq: 9,
      receivedAtWallClock: '2026-08-07T00:00:01.000Z',
      receivedAtMonotonicNs: '200',
      payload: { map: { round: 1 } },
    });
    await writer.close();
    const lines = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.seq)).toEqual([5, 9]);
  });
});

class FakeWriteStream extends EventEmitter {
  chunks: string[] = [];
  destroyed = false;
  paused = false;
  failNextEnd: Error | null = null;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.paused;
  }

  triggerDrain(): void {
    this.paused = false;
    this.emit('drain');
  }

  triggerError(err: Error): void {
    this.destroyed = true;
    this.emit('error', err);
  }

  end(cb?: () => void): void {
    if (this.failNextEnd) {
      this.emit('error', this.failNextEnd);
    }
    cb?.();
  }
}

describe('NdjsonWriter backpressure and failure semantics', () => {
  const sampleRecord = (seq: number) => ({
    seq,
    receivedAtWallClock: '2026-08-07T00:00:00.000Z',
    receivedAtMonotonicNs: String(seq * 100),
    payload: { map: { round: 1 } },
  });

  it('queues writes when stream.write() returns false and drains on drain event before close()', async () => {
    const fake = new FakeWriteStream();
    fake.paused = true;
    const w = new NdjsonWriter(
      'fake.ndjson',
      { bufferMs: 100, throttleMs: 500, tokenConfigured: true },
      { streamFactory: () => fake as unknown as WriteStream },
    );

    // First write triggers draining=true because fake.write returns false
    w.write(sampleRecord(0));
    // Subsequent writes are queued until drain
    w.write(sampleRecord(1));
    w.write(sampleRecord(2));
    expect(fake.chunks).toHaveLength(1);

    const closePromise = w.close();
    // Drain resumes queued writes
    fake.triggerDrain();
    await closePromise;

    expect(fake.chunks).toHaveLength(3);
    expect(fake.chunks.map((c) => JSON.parse(c).seq)).toEqual([0, 1, 2]);
    expect(w.failure()).toBeNull();
  });

  it('marks sticky failure on queue overflow, drains accepted lines, and rejects close()', async () => {
    const fake = new FakeWriteStream();
    fake.paused = true;
    const errors: Error[] = [];
    const w = new NdjsonWriter(
      'fake.ndjson',
      { bufferMs: 100, throttleMs: 500, tokenConfigured: true },
      {
        maxPendingBytes: 250,
        onError: (err) => errors.push(err),
        streamFactory: () => fake as unknown as WriteStream,
      },
    );

    w.write(sampleRecord(0)); // goes to stream (returns false -> draining=true)
    w.write(sampleRecord(1)); // queued (~170 bytes)
    expect(() => w.write(sampleRecord(2))).toThrow(/backpressure limit exceeded/);
    expect(w.failure()).toBeInstanceOf(Error);
    expect(errors).toHaveLength(1);
    // Sticky failure rejects subsequent writes immediately
    expect(() => w.write(sampleRecord(3))).toThrow(/backpressure limit exceeded/);

    const closePromise = w.close();
    fake.triggerDrain();
    await expect(closePromise).rejects.toThrow(/backpressure limit exceeded/);
    // Already-accepted records (0 and 1) were drained before close() rejected
    expect(fake.chunks.map((c) => JSON.parse(c).seq)).toEqual([0, 1]);
  });

  it('marks sticky failure on underlying disk/stream error and rejects close()', async () => {
    const fake = new FakeWriteStream();
    const errors: Error[] = [];
    const w = new NdjsonWriter(
      'fake.ndjson',
      { bufferMs: 100, throttleMs: 500, tokenConfigured: true },
      {
        onError: (err) => errors.push(err),
        streamFactory: () => fake as unknown as WriteStream,
      },
    );

    w.write(sampleRecord(0));
    fake.triggerError(new Error('ENOSPC: no space left on device'));

    expect(errors).toHaveLength(1);
    expect(w.failure()?.message).toContain('ENOSPC');
    expect(() => w.write(sampleRecord(1))).toThrow(/ENOSPC/);
    await expect(w.close()).rejects.toThrow(/ENOSPC/);
  });
});
