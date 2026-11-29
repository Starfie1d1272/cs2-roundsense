import { parseGsiPayload, toPlayerView } from '@cs2-toolkit/gsi';
import type { C4Observation } from '@roundsense/c4-estimator';
import type { GsiBombState } from '@roundsense/shared-types';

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

/**
 * Normalize one recorded NDJSON envelope into the observation shape consumed
 * by the C4 state machine: parseGsiPayload -> toPlayerView -> C4Observation.
 * Pure mapping — no clocks, no randomness.
 */
export function normalizeRecord(env: RecordEnvelope): C4Observation {
  const parsed = parseGsiPayload(env.payload);
  if (!parsed.ok) {
    throw new Error(`Invalid recorded GSI payload at seq=${env.seq}`);
  }
  const view = toPlayerView(parsed.payload);
  return {
    seq: env.seq,
    roundNumber: view.map?.round,
    roundPhase: view.round?.phase,
    mapPhase: view.map?.phase,
    bomb: (view.round?.bomb ?? null) as GsiBombState | null,
    receivedAtMonotonicNs: BigInt(env.receivedAtMonotonicNs),
    receivedAtWallClock: env.receivedAtWallClock,
  };
}
