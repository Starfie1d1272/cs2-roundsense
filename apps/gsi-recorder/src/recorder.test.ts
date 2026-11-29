import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
