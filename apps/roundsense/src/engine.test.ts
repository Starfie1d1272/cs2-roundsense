import { describe, expect, it } from 'vitest';
import { inventoryFrom, tick } from './engine.js';
import { PolicyStateTracker } from './policy-state.js';
import type { GsiPlayerPayload } from '@cs2-toolkit/gsi';

const SELF = '76561198000000001';
const basePayload = (over: Partial<GsiPlayerPayload> = {}): GsiPlayerPayload => ({
  provider: { appid: 730, steamid: SELF },
  map: {
    name: 'de_mirage',
    mode: 'competitive',
    round: 1, // Real CS2 GSI 0-based completed rounds -> active Round 2 (POST_PISTOL)
    team_ct: { score: 1, consecutive_round_losses: 1 },
    team_t: { score: 0, consecutive_round_losses: 0 },
  },
  round: { phase: 'freezetime', bomb: null, win_team: null },
  player: {
    steamid: SELF,
    team: 'T',
    state: { armor: 0, helmet: false, defusekit: false, money: 3000 },
    weapons: {},
  },
  ...over,
});

function lifecyclePayload({
  side,
  roundNumber,
  phase,
  winner = null,
  money = 4000,
  includePlayer = true,
}: {
  side: 'CT' | 'T';
  roundNumber: number;
  phase: 'freezetime' | 'live' | 'over';
  winner?: 'CT' | 'T' | null;
  money?: number;
  includePlayer?: boolean;
}): GsiPlayerPayload {
  const ctWon = winner === 'CT';
  const tWon = winner === 'T';
  return basePayload({
    map: {
      name: 'de_mirage',
      mode: 'competitive',
      round: roundNumber,
      team_ct: { score: ctWon ? 1 : 0, consecutive_round_losses: tWon ? 0 : 1 },
      team_t: { score: tWon ? 1 : 0, consecutive_round_losses: ctWon ? 0 : 1 },
    },
    round: { phase, bomb: null, win_team: winner },
    player: includePlayer
      ? {
          steamid: SELF,
          team: side,
          state: { armor: 0, helmet: false, defusekit: false, money },
          weapons: {},
        }
      : undefined,
  });
}

function runPistolLifecycle(side: 'CT' | 'T', winner: 'CT' | 'T') {
  const tracker = new PolicyStateTracker();
  expect(
    tick(lifecyclePayload({ side, roundNumber: 0, phase: 'freezetime', money: 800 }), {
      tracker,
      seq: 1,
    }),
  ).not.toBeNull();
  expect(
    tick(lifecyclePayload({ side, roundNumber: 0, phase: 'live', money: 800 }), {
      tracker,
      seq: 2,
    }),
  ).toBeNull();
  // Terminal `over` increments raw map.round (0 -> 1 completed round) and may
  // omit player fields.
  expect(
    tick(lifecyclePayload({ side, roundNumber: 1, phase: 'over', winner, includePlayer: false }), {
      tracker,
      seq: 3,
    }),
  ).toBeNull();
  return tick(lifecyclePayload({ side, roundNumber: 1, phase: 'freezetime' }), { tracker, seq: 4 });
}

describe('V3 engine integration', () => {
  it('only advises during verified buy phase', () => {
    expect(tick(basePayload(), { seq: 1 })).not.toBeNull();
    expect(
      tick(basePayload({ round: { phase: 'live', bomb: null, win_team: null } }), { seq: 1 }),
    ).toBeNull();
  });

  it('returns null when spectating another player (!isLocalPlayer) without polluting tracker inventory', () => {
    const tracker = new PolicyStateTracker();
    const ownFull = basePayload({
      player: {
        steamid: SELF,
        team: 'T',
        state: { armor: 100, helmet: true, defusekit: false, money: 3000 },
        weapons: { rifle: { name: 'weapon_ak47', type: 'Rifle' } },
      },
    });
    expect(tick(ownFull, { tracker, seq: 1 })).not.toBeNull();

    const spectating = basePayload({
      player: {
        steamid: '76561198999999999',
        team: 'T',
        state: { armor: 100, helmet: true, defusekit: false, money: 16000 },
        weapons: { rifle: { name: 'weapon_awp', type: 'SniperRifle' } },
      },
    });
    expect(tick(spectating, { tracker, seq: 2 })).toBeNull();

    const ownPartial = basePayload({
      player: {
        steamid: SELF,
        team: 'T',
        state: { armor: 100, helmet: true, defusekit: false, money: 3000 },
        weapons: undefined,
      },
    });
    const resumed = tick(ownPartial, { tracker, seq: 3 });
    expect(resumed).not.toBeNull();
    expect(resumed?.money).toBe(3000);
    // Teammate's AWP must never leak into tracker, and seq continuity is preserved
    const after = tracker.observe(ownPartial, 4);
    expect(after.player.inventory.value?.primary).toBe('ak47');
    expect(after.history.integrity).toBe('COLD_START');
  });

  it('preserves seq continuity and round history across own start -> multi-frame spectate -> round over -> next round own view', () => {
    const tracker = new PolicyStateTracker();
    // 1. Own freezetime in round 0 (match round 1) with pistol-round inventory
    const r0Freeze = basePayload({
      map: {
        name: 'de_mirage',
        mode: 'competitive',
        round: 0,
        team_ct: { score: 0, consecutive_round_losses: 0 },
        team_t: { score: 0, consecutive_round_losses: 0 },
      },
      round: { phase: 'freezetime', bomb: null, win_team: null },
      player: {
        steamid: SELF,
        team: 'T',
        state: { armor: 100, helmet: false, defusekit: false, money: 150 },
        weapons: { pistol: { name: 'weapon_glock', type: 'Pistol' } },
      },
    });
    expect(tick(r0Freeze, { tracker, seq: 1 })).not.toBeNull();

    // 2. Own live frame
    expect(
      tick(
        {
          ...r0Freeze,
          round: { phase: 'live', bomb: null, win_team: null },
        },
        { tracker, seq: 2 },
      ),
    ).toBeNull();

    // 3. Died -> spectating multiple consecutive teammate frames (different cash/inventory, planted bomb)
    for (const [seqNum, bombState] of [
      [3, null],
      [4, 'planted'],
      [5, 'planted'],
    ] as const) {
      expect(
        tick(
          {
            ...r0Freeze,
            round: { phase: 'live', bomb: bombState, win_team: null },
            player: {
              steamid: '76561198999999999',
              team: 'T',
              state: { armor: 100, helmet: true, defusekit: false, money: 16000 },
              weapons: { rifle: { name: 'weapon_awp', type: 'SniperRifle' } },
            },
          },
          { tracker, seq: seqNum },
        ),
      ).toBeNull();
    }

    // 4. Round over while still spectating teammate -> records round 1 history cleanly
    expect(
      tick(
        {
          ...r0Freeze,
          map: {
            ...r0Freeze.map!,
            round: 1,
            team_ct: { score: 0, consecutive_round_losses: 1 },
            team_t: { score: 1, consecutive_round_losses: 0 },
          },
          round: { phase: 'over', bomb: 'exploded', win_team: 'T' },
          player: {
            steamid: '76561198999999999',
            team: 'T',
            state: { armor: 100, helmet: true, defusekit: false, money: 16000 },
            weapons: { rifle: { name: 'weapon_awp', type: 'SniperRifle' } },
          },
        },
        { tracker, seq: 6 },
      ),
    ).toBeNull();

    // 5. Next round freezetime back to local player with partial/omitted weapons
    const r1FreezePartial = basePayload({
      map: {
        name: 'de_mirage',
        mode: 'competitive',
        round: 1,
        team_ct: { score: 0, consecutive_round_losses: 1 },
        team_t: { score: 1, consecutive_round_losses: 0 },
      },
      round: { phase: 'freezetime', bomb: null, win_team: null },
      player: {
        steamid: SELF,
        team: 'T',
        state: { armor: 0, helmet: false, defusekit: false, money: 3400 },
        weapons: undefined,
      },
    });
    const nextAdvice = tick(r1FreezePartial, { tracker, seq: 7 });
    expect(nextAdvice).not.toBeNull();
    expect(nextAdvice?.roundNumber).toBe(2);
    expect(nextAdvice?.money).toBe(3400);

    // Verify no false sequence gap (integrity === COMPLETE), round 1 history recorded, and inventory UNKNOWN (no teammate/stale leak)
    const state = tracker.observe(r1FreezePartial, 8);
    expect(state.history.integrity).toBe('COMPLETE');
    expect(state.history.previousRounds).toEqual([
      {
        roundNumber: 1,
        winner: { status: 'OBSERVED', value: 'T', source: 'round.win_team', asOfSeq: 6 },
        planted: {
          status: 'TRACKED',
          value: true,
          source: 'continuous normal-player GSI round.bomb',
          asOfSeq: 6,
        },
      },
    ]);
    expect(state.player.inventory.status).toBe('UNKNOWN');
  });

  it('keeps missing loss counter UNKNOWN instead of assumed-1', () => {
    const payload = basePayload({
      map: { name: 'de_mirage', round: 2, team_ct: { score: 1 }, team_t: { score: 0 } },
    });
    const out = tick(payload, { seq: 1 });
    expect(out?.policy.status).toBe('READY');
    expect(out?.policy.options.every((o) => o.trajectory.length === 0)).toBe(true);
    expect(out?.policy.unresolved.join(' ')).toContain('consecutive_round_losses');
  });

  it('passes post-pistol multimodal T recommendations through to the app', () => {
    const tracker = new PolicyStateTracker();
    const out = tick(basePayload(), { seq: 1, tracker });
    expect(out?.policy.status).toBe('READY');
    expect(out?.policy.options.map((option) => option.mode)).toEqual(['PRESERVE', 'FORCE']);
    expect(out?.policy.defaultOptionId).toBeUndefined();
  });

  it('tracks the complete pistol lifecycle before producing winner-side post-pistol advice', () => {
    const out = runPistolLifecycle('T', 'T');
    expect(out?.policy.status).toBe('READY');
    expect(out?.policy.options.map((option) => option.mode)).toContain('FULL');
    expect(out?.policy.defaultOptionId).toBeUndefined();
  });

  it.each([
    ['T', 'CT', ['PRESERVE', 'FORCE']],
    ['CT', 'T', ['FORCE', 'PRESERVE']],
  ] as const)(
    'preserves %s pistol-loser recommendations through the runtime lifecycle',
    (side, winner, modes) => {
      const out = runPistolLifecycle(side, winner);
      expect(out?.policy.options.map((option) => option.mode)).toEqual(modes);
      expect(out?.policy.defaultOptionId).toBe(
        side === 'CT' ? out?.policy.options[0]?.id : undefined,
      );
    },
  );

  it.each([
    [
      'a mid-round cold start',
      [
        { side: 'CT' as const, roundNumber: 0, phase: 'live' as const },
        {
          side: 'CT' as const,
          roundNumber: 1,
          phase: 'over' as const,
          winner: 'T' as const,
          includePlayer: false,
        },
        { side: 'CT' as const, roundNumber: 1, phase: 'freezetime' as const },
      ],
      [1, 2, 3],
    ],
    [
      'a missing terminal receipt',
      [
        { side: 'CT' as const, roundNumber: 0, phase: 'freezetime' as const },
        { side: 'CT' as const, roundNumber: 0, phase: 'live' as const },
        { side: 'CT' as const, roundNumber: 1, phase: 'freezetime' as const },
      ],
      [1, 2, 3],
    ],
    [
      'a sequence gap',
      [
        { side: 'CT' as const, roundNumber: 0, phase: 'freezetime' as const },
        { side: 'CT' as const, roundNumber: 0, phase: 'live' as const },
        {
          side: 'CT' as const,
          roundNumber: 1,
          phase: 'over' as const,
          winner: 'T' as const,
          includePlayer: false,
        },
        { side: 'CT' as const, roundNumber: 1, phase: 'freezetime' as const },
      ],
      [1, 2, 4, 5],
    ],
  ] as const)('does not guess a previous pistol winner after %s', (_caseName, payloads, seqs) => {
    const tracker = new PolicyStateTracker();
    const outputs = payloads.map((payload, index) =>
      tick(lifecyclePayload(payload), { tracker, seq: seqs[index]! }),
    );
    expect(
      outputs
        .slice(0, -1)
        .every((out) => out === null || out.policy.status === 'UNSUPPORTED_POLICY_EVIDENCE'),
    ).toBe(true);
    const out = outputs.at(-1);
    expect(out?.policy.options.map((option) => option.mode)).toEqual(['PRESERVE', 'FORCE']);
    expect(out?.policy.defaultOptionId).toBeUndefined();
  });

  it('accepts an explicit AWP preference without inferring a player role', () => {
    const out = tick(
      basePayload({
        map: {
          name: 'de_mirage',
          round: 5,
          team_ct: { score: 2, consecutive_round_losses: 2 },
          team_t: { score: 3, consecutive_round_losses: 1 },
        },
        player: {
          steamid: SELF,
          team: 'T',
          state: { armor: 0, helmet: false, defusekit: false, money: 6000 },
          weapons: {},
        },
      }),
      {
        seq: 1,
        preference: { source: 'USER_DECLARED', awpPriority: 'PREFER' },
      },
    );
    expect(out?.policy.options[0]?.mode).toBe('AWP_PATH');
  });
});

describe('normal-player inventory mapping', () => {
  it('maps known primaries and preserves grenade quantities', () => {
    const inventory = inventoryFrom(
      basePayload({
        player: {
          team: 'T',
          state: { armor: 100, helmet: true, defusekit: false, money: 3000 },
          weapons: {
            rifle: { name: 'weapon_ak47', type: 'Rifle' },
            flash: { name: 'weapon_flashbang', type: 'Grenade', ammo_reserve: 2 },
          },
        },
      }),
    );
    expect(inventory?.primary).toBe('ak47');
    expect(inventory?.grenades).toEqual(['flash', 'flash']);
  });

  it('never guesses an unmapped primary', () => {
    const inventory = inventoryFrom(
      basePayload({
        player: {
          team: 'T',
          state: { armor: 0, helmet: false, defusekit: false, money: 3000 },
          weapons: { x: { name: 'weapon_future_rifle', type: 'Rifle' } },
        },
      }),
    );
    expect(inventory?.primary).toBeNull();
  });
});
