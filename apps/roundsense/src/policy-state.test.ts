import { describe, expect, it } from 'vitest';
import { recommendPolicyV3 } from '@roundsense/economy-advisor';
import type { GsiPlayerPayload, GsiRoundPhase } from '@cs2-toolkit/gsi';
import { PolicyStateTracker } from './policy-state.js';

const payload = (
  round = 2,
  phase: GsiRoundPhase = 'freezetime',
  name = 'de_mirage',
): GsiPlayerPayload => ({
  map: {
    name,
    round,
    team_ct: { score: 1, consecutive_round_losses: 1 },
    team_t: { score: 0, consecutive_round_losses: 0 },
  },
  round: { phase, bomb: null, win_team: null },
  player: {
    team: 'T',
    state: { money: 3000, armor: 0, helmet: false, defusekit: false },
    weapons: {},
  },
});

describe('PolicyStateTracker integrity', () => {
  it('does not promote a cold-start mid-round stream to COMPLETE by payload count', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(5, 'live'), 1);
    tracker.observe(payload(5, 'live'), 2);
    const state = tracker.observe(payload(5, 'live'), 3);
    expect(state.history.integrity).toBe('COLD_START');
    expect(state.opponent.probability).toBeTypeOf('number');
  });

  it('becomes COMPLETE only after a witnessed round lifecycle transition', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(5), 1);
    tracker.observe(payload(5, 'live'), 2);
    const terminal = payload(6, 'over');
    terminal.round = { phase: 'over', bomb: 'defused', win_team: 'CT' };
    tracker.observe(terminal, 3);
    const next = tracker.observe(payload(6), 4);
    expect(next.history.integrity).toBe('COMPLETE');
    expect(next.history.previousRounds).toHaveLength(1);
    expect(next.opponent.probability).toBeTypeOf('number');
  });

  it('marks sequence gaps PARTIAL and resets history on map/restart', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(5), 1);
    expect(tracker.observe(payload(5), 3).history.integrity).toBe('PARTIAL');
    expect(tracker.observe(payload(1, 'freezetime', 'de_nuke'), 4).history.integrity).toBe(
      'COLD_START',
    );
  });

  it('recovers round history after PARTIAL when a full round is observed and resolves c=2/3 WIN trajectory', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(3, 'freezetime'), 1);
    // Sequence gap sets integrity to PARTIAL
    const afterGap = tracker.observe(payload(3, 'freezetime'), 3);
    expect(afterGap.history.integrity).toBe('PARTIAL');

    // Observe complete round 4 (rawRound 3 -> 4 at over) without gaps
    tracker.observe(payload(3, 'live'), 4);
    const overR4 = payload(4, 'over');
    overR4.round = { phase: 'over', bomb: null, win_team: 'CT' };
    tracker.observe(overR4, 5);

    // Round 5 freezetime (rawRound 4) with T lossIndex=2 (prevLost=true since CT won R4)
    const r5 = payload(4, 'freezetime');
    r5.map!.team_t = { score: 1, consecutive_round_losses: 2 };
    const stateR5 = tracker.observe(r5, 6);
    expect(stateR5.history.integrity).toBe('PARTIAL');
    expect(stateR5.history.previousRounds.at(-1)).toMatchObject({
      roundNumber: 4,
      winner: { status: 'OBSERVED', value: 'CT' },
    });

    const winScenario = recommendPolicyV3(stateR5).options[0]?.trajectory.find(
      (s) => s.id === 'WIN',
    );
    expect(winScenario?.nextLossIndex).toMatchObject({ status: 'TRACKED', value: 0 });
    expect(winScenario?.followingRound.money.status).toBe('TRACKED');
  });

  it('does not record terminal winner across a multi-round jump (rawCurrent > rawRound + 1)', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(4, 'freezetime'), 1);
    tracker.observe(payload(4, 'live'), 2);
    const jumpedOver = payload(6, 'over');
    jumpedOver.round = { phase: 'over', bomb: null, win_team: 'CT' };
    const afterJump = tracker.observe(jumpedOver, 3);
    expect(afterJump.history.previousRounds).toEqual([]);
  });
});

describe('inventory FACT boundary', () => {
  it('keeps cold-start partial inventory UNKNOWN', () => {
    const tracker = new PolicyStateTracker();
    const partial = payload();
    partial.player = {
      team: 'T',
      state: { money: 3000, armor: 0, helmet: false, defusekit: false },
    };
    expect(tracker.observe(partial, 1).player.inventory.status).toBe('UNKNOWN');
  });

  it('tracks a complete inventory through a partial receipt without emptying it', () => {
    const tracker = new PolicyStateTracker();
    const full = payload();
    full.player!.weapons = { rifle: { name: 'weapon_ak47', type: 'Rifle' } };
    expect(tracker.observe(full, 1).player.inventory.status).toBe('OBSERVED');
    const partial = payload();
    partial.player!.weapons = undefined;
    const state = tracker.observe(partial, 2);
    expect(state.player.inventory.status).toBe('TRACKED');
    expect(state.player.inventory.value?.primary).toBe('ak47');
  });

  it.each(['armor', 'helmet'])('does not default a missing %s field', (field) => {
    const tracker = new PolicyStateTracker();
    const partial = payload();
    delete (partial.player!.state as Record<string, unknown>)[field];
    expect(tracker.observe(partial, 1).player.inventory.status).toBe('UNKNOWN');
  });

  it('never retains inventory across a sequence gap or map reset', () => {
    const tracker = new PolicyStateTracker();
    tracker.observe(payload(), 1);
    const afterGap = payload();
    afterGap.player!.weapons = undefined;
    expect(tracker.observe(afterGap, 3).player.inventory.status).toBe('UNKNOWN');
    expect(
      tracker.observe({ ...afterGap, map: { ...afterGap.map!, name: 'de_nuke', round: 1 } }, 4)
        .player.inventory.status,
    ).toBe('UNKNOWN');
  });

  it('never treats degraded player coverage (e.g. corrupted weapons/defusekit) as complete empty inventory', () => {
    const tracker = new PolicyStateTracker();
    const full = payload();
    full.player!.weapons = { rifle: { name: 'weapon_ak47', type: 'Rifle' } };
    expect(tracker.observe(full, 1, undefined, { player: 'present' }).player.inventory.status).toBe(
      'OBSERVED',
    );

    const degraded = payload();
    degraded.player!.weapons = {};
    const afterDegraded = tracker.observe(degraded, 2, undefined, { player: 'degraded' });
    expect(afterDegraded.player.inventory.status).toBe('TRACKED');
    expect(afterDegraded.player.inventory.value?.primary).toBe('ak47');
    expect(afterDegraded.round.score).toEqual({
      status: 'OBSERVED',
      value: { ct: 1, t: 0 },
      source: 'map.team_*.score',
      asOfSeq: 2,
    });

    const coldDegraded = new PolicyStateTracker().observe(degraded, 1, undefined, {
      player: 'degraded',
    });
    expect(coldDegraded.player.inventory.status).toBe('UNKNOWN');
  });

  it('clears lastCompleteInventory across round transitions and player identity changes', () => {
    const tracker = new PolicyStateTracker();
    const r5 = payload(5, 'freezetime');
    r5.player!.steamid = '76561198000000001';
    r5.player!.weapons = { rifle: { name: 'weapon_ak47', type: 'Rifle' } };
    expect(tracker.observe(r5, 1, undefined, { player: 'present' }).player.inventory.status).toBe(
      'OBSERVED',
    );

    // Same round, partial/degraded -> TRACKED
    const r5Degraded = payload(5, 'freezetime');
    r5Degraded.player!.steamid = '76561198000000001';
    r5Degraded.player!.weapons = {};
    expect(
      tracker.observe(r5Degraded, 2, undefined, { player: 'degraded' }).player.inventory.status,
    ).toBe('TRACKED');

    // New round (round 6) starting with degraded weapons -> must NOT inherit round 5 inventory
    const r6Degraded = payload(6, 'freezetime');
    r6Degraded.player!.steamid = '76561198000000001';
    r6Degraded.player!.weapons = {};
    expect(
      tracker.observe(r6Degraded, 3, undefined, { player: 'degraded' }).player.inventory.status,
    ).toBe('UNKNOWN');

    // Identity change within same round -> must NOT inherit previous player's inventory
    const r6Complete = payload(6, 'freezetime');
    r6Complete.player!.steamid = '76561198000000001';
    r6Complete.player!.weapons = { rifle: { name: 'weapon_ak47', type: 'Rifle' } };
    expect(
      tracker.observe(r6Complete, 4, undefined, { player: 'present' }).player.inventory.status,
    ).toBe('OBSERVED');

    const r6OtherPlayer = payload(6, 'freezetime');
    r6OtherPlayer.player!.steamid = '76561198000000002';
    r6OtherPlayer.player!.weapons = undefined;
    expect(tracker.observe(r6OtherPlayer, 5).player.inventory.status).toBe('UNKNOWN');
  });
});

describe('normal-player-only state', () => {
  it('keeps absent loss counters UNKNOWN', () => {
    const tracker = new PolicyStateTracker();
    const incomplete = payload();
    incomplete.map = { name: 'de_mirage', round: 2, team_ct: { score: 1 }, team_t: { score: 0 } };
    expect(tracker.observe(incomplete, 1).player.lossIndex.status).toBe('UNKNOWN');
  });

  it('does not consume spectator-only payload blocks', () => {
    const normal = new PolicyStateTracker().observe(payload(), 1);
    const withOracle = payload() as GsiPlayerPayload & {
      allplayers: unknown;
      phase_countdowns: unknown;
    };
    withOracle.allplayers = { enemy: { state: { money: 16000 } } };
    withOracle.phase_countdowns = { phase_ends_in: '99.9' };
    const observed = new PolicyStateTracker().observe(withOracle, 1);
    expect(observed.player).toEqual(normal.player);
    expect(observed.opponent).toEqual(normal.opponent);
  });

  it.each([
    [0, 'freezetime', 1, 'PISTOL'],
    [1, 'freezetime', 2, 'POST_PISTOL'],
    [11, 'freezetime', 12, 'NORMAL'],
    [12, 'freezetime', 13, 'PISTOL'],
    [23, 'freezetime', 24, 'NORMAL'],
    [24, 'freezetime', 25, 'OVERTIME'],
    [26, 'freezetime', 27, 'OVERTIME'],
    [27, 'freezetime', 28, 'OVERTIME'],
  ] as const)(
    'normalizes real CS2 GSI 0-based map.round=%i (%s) to 1-based match round %i (%s)',
    (rawRound, phase, expectedMatchRound, expectedContext) => {
      const tracker = new PolicyStateTracker();
      const p = payload();
      p.map!.round = rawRound;
      p.round!.phase = phase;
      const out = tracker.observe(p, 1);
      expect(out.round.number.value).toBe(expectedMatchRound);
      expect(out.round.context.value).toBe(expectedContext);
    },
  );
});

describe('pistol outcome recovery', () => {
  it.each([
    { rawRound: 1, pistolRound: 1, playerSide: 'T', score: { ct: 0, t: 0 }, winner: 'CT' },
    { rawRound: 13, pistolRound: 13, playerSide: 'CT', score: { ct: 7, t: 6 }, winner: 'T' },
  ] as const)(
    'reads R$pistolRound winner from map.round_wins after side $playerSide starts the post-pistol round',
    ({ rawRound, pistolRound, playerSide, score, winner: winningSide }) => {
      const p = payload(rawRound);
      p.player!.team = playerSide;
      p.map!.team_ct!.score = score.ct;
      p.map!.team_t!.score = score.t;
      p.map!.round_wins = {
        [String(pistolRound)]: `${winningSide}_win_bomb`,
      };

      const state = new PolicyStateTracker().observe(p, 1);
      expect(state.round.side.value).toBe(playerSide);
      expect(state.history.previousRounds).toContainEqual(
        expect.objectContaining({
          roundNumber: pistolRound,
          winner: expect.objectContaining({
            status: 'OBSERVED',
            value: winningSide,
            source: 'map.round_wins',
          }),
        }),
      );
    },
  );

  it.each([
    { label: 'round_wins missing', roundWins: undefined, ct: 1, t: 0, winner: 'CT' },
    { label: 'R1 result not sent yet', roundWins: {}, ct: 0, t: 1, winner: 'T' },
  ] as const)(
    'uses the R2 scoreboard fallback when $label',
    ({ roundWins, ct, t, winner: winningSide }) => {
      const p = payload(1);
      p.map!.round_wins = roundWins;
      p.map!.team_ct!.score = ct;
      p.map!.team_t!.score = t;

      const state = new PolicyStateTracker().observe(p, 1);
      expect(state.history.previousRounds).toContainEqual(
        expect.objectContaining({
          roundNumber: 1,
          winner: expect.objectContaining({
            status: 'OBSERVED',
            value: winningSide,
            source: 'map.team_*.score fallback for R1',
          }),
        }),
      );
    },
  );

  it('prefers map.round_wins over the R2 scoreboard fallback and retains it on later missing frames', () => {
    const tracker = new PolicyStateTracker();
    const fallback = payload(1);
    fallback.map!.team_ct!.score = 1;
    fallback.map!.team_t!.score = 0;
    const fallbackState = tracker.observe(fallback, 1);
    expect(fallbackState.history.previousRounds.at(-1)?.winner).toMatchObject({
      status: 'OBSERVED',
      value: 'CT',
      source: 'map.team_*.score fallback for R1',
    });

    const corrected = payload(1);
    corrected.map!.round_wins = { '1': 'T_win_bomb' };
    corrected.map!.team_ct!.score = 1;
    corrected.map!.team_t!.score = 0;
    const correctedState = tracker.observe(corrected, 2);
    expect(correctedState.history.previousRounds.at(-1)?.winner).toMatchObject({
      status: 'OBSERVED',
      value: 'T',
      source: 'map.round_wins',
    });

    const missing = payload(1);
    missing.map!.team_ct!.score = 0;
    missing.map!.team_t!.score = 0;
    const laterState = tracker.observe(missing, 3);
    expect(laterState.history.previousRounds.at(-1)?.winner).toMatchObject({
      status: 'OBSERVED',
      value: 'T',
      source: 'map.round_wins',
    });
  });

  it('does not infer the R13 winner from cumulative score at R14', () => {
    const p = payload(13);
    p.map!.team_ct!.score = 7;
    p.map!.team_t!.score = 6;
    p.map!.round_wins = undefined;

    const state = new PolicyStateTracker().observe(p, 1);
    expect(state.round.number.value).toBe(14);
    expect(state.history.previousRounds.some((previous) => previous.roundNumber === 13)).toBe(
      false,
    );
  });
});
