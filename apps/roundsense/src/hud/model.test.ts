import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, type EconomyRules, recommendPolicyV3 } from '@roundsense/economy-advisor';
import type { GsiPlayerPayload } from '@cs2-toolkit/gsi';
import { tick } from '../engine.js';
import { PolicyStateTracker } from '../policy-state.js';
import {
  DEFAULT_HUD_SETTINGS,
  HUD_STALE_AFTER_MS,
  HudRuntime,
  type HudObservationInput,
} from './model.js';

const SELF = '76561198000000001';
function payload(over: Partial<GsiPlayerPayload> = {}): GsiPlayerPayload {
  return {
    provider: { appid: 730, steamid: SELF },
    map: {
      name: 'de_mirage',
      mode: 'competitive',
      phase: 'live',
      round: 8,
      team_ct: { score: 4, consecutive_round_losses: 1 },
      team_t: { score: 3, consecutive_round_losses: 1 },
    },
    round: { phase: 'freezetime' },
    player: {
      steamid: SELF,
      activity: 'playing',
      team: 'CT',
      state: { money: 3450, armor: 0, helmet: false, defusekit: false },
      weapons: {},
    },
    ...over,
  };
}
function receipt(data: GsiPlayerPayload = payload(), seq = 0, timeMs = 0): HudObservationInput {
  return {
    payload: data,
    seq,
    receivedAtWallClock: '2026-10-07T00:00:00.000Z',
    receivedAtMonotonicNs: BigInt(timeMs) * 1_000_000n,
  };
}
function lifecycle(runtime: HudRuntime, skip = false) {
  const pistol = payload();
  pistol.map!.round = 0; // Real CS2 GSI 0-based completed rounds -> active Round 1 pistol
  runtime.observe(receipt(pistol, 0));
  runtime.observe(receipt({ ...pistol, round: { phase: 'live' } }, 1, 100));
  runtime.observe(
    receipt(
      {
        ...pistol,
        map: { ...pistol.map, round: 1 },
        player: undefined,
        round: { phase: 'over', win_team: 'CT' },
      },
      skip ? 3 : 2,
      200,
    ),
  );
  const after = payload();
  after.map!.round = 1; // Active Round 2 post-pistol
  runtime.observe(receipt(after, skip ? 4 : 3, 300));
}

describe('live HUD semantics', () => {
  it('exposes structured options with id, money, purchases, spending bounds, and future capability', () => {
    const runtime = new HudRuntime();
    runtime.observe(receipt());
    const out = runtime.snapshot(0n);
    expect(out.version).toBe(2);
    expect(out.visible).toBe(true);
    expect(out.money).toBe(3450);
    expect(out.lossIndex).toBe(1);
    expect(out.roundContext).toBe('NORMAL');
    expect(out.policyStatus).toBe('READY');
    expect(out.defaultOptionId).toBeNull();
    expect(out.options.map((o) => o.mode)).toEqual(['LIGHT', 'PRESERVE', 'FORCE']);

    const light = out.options.find((o) => o.mode === 'LIGHT')!;
    expect(light.id).toBeTruthy();
    expect(light).toMatchObject({
      mode: 'LIGHT',
      isDefault: false,
      maxSpendNow: 1300,
      spend: 1150,
      lossNextMoney: 4200,
      futureCapability: 'RIFLE_ARMOR_BASIC_UTILITY',
    });
    expect(light.purchases.length).toBeGreaterThan(0);
    expect(light.purchases[0]).toMatchObject({
      item: expect.any(String),
      quantity: expect.any(Number),
      helmetUpgradeOnly: false,
    });

    const preserve = out.options.find((o) => o.mode === 'PRESERVE')!;
    expect(preserve).toMatchObject({
      spend: 0,
      lossNextMoney: 5350,
      futureCapability: 'FULL_UTILITY',
      purchases: [],
    });
  });

  it('marks helmetUpgradeOnly when already holding 100 kevlar without helmet', () => {
    const runtime = new HudRuntime();
    runtime.observe(
      receipt(
        payload({
          player: {
            ...payload().player,
            team: 'T',
            state: { money: 4500, armor: 100, helmet: false },
            weapons: {},
          },
        }),
      ),
    );
    const out = runtime.snapshot(0n);
    const full = out.options.find((o) => o.mode === 'FULL')!;
    const helmetPurchase = full.purchases.find((p) => p.item === 'kevlar_helmet');
    expect(helmetPurchase).toMatchObject({
      item: 'kevlar_helmet',
      quantity: 1,
      helmetUpgradeOnly: true,
    });
  });

  it('preserves conditionalAlternatives in structured form', () => {
    const runtime = new HudRuntime();
    runtime.observe(
      receipt(
        payload({
          player: {
            ...payload().player,
            team: 'CT',
            state: { money: 5600, armor: 0, helmet: false },
            weapons: {},
          },
        }),
      ),
    );
    const out = runtime.snapshot(0n);
    const full = out.options.find((o) => o.mode === 'FULL')!;
    expect(Array.isArray(full.conditionalAlternatives)).toBe(true);
    expect(full.conditionalAlternatives.length).toBeGreaterThan(0);
    const kitAlt = full.conditionalAlternatives.find((alt) =>
      alt.purchases.some((p) => p.item === 'defuse_kit'),
    );
    expect(kitAlt).toBeDefined();
    expect(kitAlt!.spendDelta).toBe(400);
    for (const alt of full.conditionalAlternatives) {
      expect(typeof alt.condition).toBe('string');
      expect(typeof alt.reason).toBe('string');
      expect(typeof alt.spendDelta).toBe('number');
      expect(Number.isFinite(alt.spendDelta)).toBe(true);
      expect(Array.isArray(alt.purchases)).toBe(true);
    }
  });

  it.each(['live', 'over', undefined] as const)(
    'does not open a HUD when first observed in %s',
    (phase) => {
      const runtime = new HudRuntime();
      runtime.observe(receipt(payload({ round: { phase } })));
      expect(runtime.snapshot(0n)).toMatchObject({
        visible: false,
        options: [],
        money: null,
        hiddenReason: 'outside-freezetime',
      });
    },
  );

  it('keeps the opening strategy through purchases and hides five seconds after unfreeze', () => {
    const runtime = new HudRuntime();
    runtime.observe(receipt());
    const opening = runtime.snapshot(0n);
    const bought = payload();
    bought.player!.state = { money: 650, armor: 100, helmet: true };
    bought.player!.weapons = { rifle: { name: 'weapon_m4a1_silencer', type: 'Rifle' } };
    runtime.observe(receipt(bought, 1, 200));
    expect(runtime.snapshot(200_000_000n)).toMatchObject({
      displayPhase: 'freezetime',
      money: opening.money,
      options: opening.options,
    });

    const live: GsiPlayerPayload = { ...bought, round: { phase: 'live' } };
    runtime.observe(receipt(live, 2, 1000));
    runtime.observe(receipt(live, 3, 5700));
    expect(runtime.snapshot(5_999_000_000n)).toMatchObject({
      visible: true,
      displayPhase: 'post-freezetime',
      money: opening.money,
      options: opening.options,
    });
    expect(runtime.snapshot(6_000_000_000n)).toMatchObject({
      visible: false,
      displayPhase: null,
      options: [],
    });
  });

  it('hides on a player switch or round end during the hold', () => {
    for (const cut of [
      payload({ round: { phase: 'over' } }),
      payload({
        round: { phase: 'live' },
        player: { ...payload().player, steamid: '76561198000000002' },
      }),
    ]) {
      const runtime = new HudRuntime();
      runtime.observe(receipt());
      runtime.observe(receipt(payload({ round: { phase: 'live' } }), 1, 100));
      expect(runtime.snapshot(100_000_000n).visible).toBe(true);
      runtime.observe(receipt(cut, 2, 200));
      expect(runtime.snapshot(200_000_000n).visible).toBe(false);
    }
  });

  it('expires without a new packet and never returns stale options', () => {
    const runtime = new HudRuntime();
    runtime.observe(receipt());
    expect(runtime.snapshot(5_001_000_000n)).toMatchObject({
      visible: false,
      options: [],
      money: null,
      hiddenReason: 'stale',
    });
  });

  it('hides warmup, foreign player, menu and noncompetitive source', () => {
    const examples = [
      payload({ map: { ...payload().map, phase: 'warmup' } }),
      payload({
        player: { ...payload().player, steamid: '76561198000000002' },
      }),
      payload({ player: undefined }),
      payload({ map: { ...payload().map, mode: 'deathmatch' } }),
    ];
    for (const data of examples) {
      const runtime = new HudRuntime();
      runtime.observe(receipt(data));
      expect(runtime.snapshot(0n).visible).toBe(false);
    }
  });

  it("does not reuse last round's inventory from a partial current frame", () => {
    const runtime = new HudRuntime();
    runtime.observe(receipt());
    runtime.observe(
      receipt(
        payload({
          map: { ...payload().map, round: 9 },
          player: { ...payload().player, weapons: undefined },
        }),
        1,
        50,
      ),
    );
    expect(runtime.snapshot(50_000_000n)).toMatchObject({
      visible: true,
      policyStatus: 'INSUFFICIENT_STATE',
      options: [],
    });
    runtime.observe(receipt(payload({ map: { ...payload().map, round: 9 } }), 2, 100));
    expect(runtime.snapshot(100_000_000n).policyStatus).toBe('READY');
  });

  it('reports missing loss state and pistol unsupported without made-up options', () => {
    const missingLoss = new HudRuntime();
    missingLoss.observe(receipt(payload({ map: { ...payload().map, team_ct: { score: 4 } } })));
    const missingSnap = missingLoss.snapshot(0n);
    expect(missingSnap).toMatchObject({
      visible: true,
      policyStatus: 'READY',
      lossIndex: null,
    });
    expect(missingSnap.options.length).toBeGreaterThan(0);
    expect(missingSnap.options.every((o) => o.lossNextMoney === null)).toBe(true);

    const pistol = new HudRuntime();
    pistol.observe(receipt(payload({ map: { ...payload().map, round: 0 } })));
    expect(pistol.snapshot(0n)).toMatchObject({
      visible: true,
      roundContext: 'PISTOL',
      policyStatus: 'UNSUPPORTED_POLICY_EVIDENCE',
      options: [],
    });
  });

  it('preserves post-pistol winner through a terminal frame without player fields', () => {
    const runtime = new HudRuntime();
    lifecycle(runtime);
    expect(runtime.snapshot(300_000_000n).options.some((o) => o.mode === 'FULL')).toBe(true);
  });

  it.each([
    {
      winningSide: 'CT',
      expectedModes: ['FULL', 'FULL'],
      expectedSpends: [5200, 3550],
      loss: false,
    },
    {
      winningSide: 'T',
      expectedModes: ['FORCE', 'PRESERVE'],
      expectedSpends: [5200, 0],
      loss: true,
    },
  ] as const)(
    'refreshes the R2 recommendation when the R1 $winningSide pistol result arrives',
    ({ winningSide, expectedModes, expectedSpends, loss }) => {
      const opening = payload({
        map: {
          ...payload().map,
          round: 1,
          team_ct: { score: 0, consecutive_round_losses: 0 },
          team_t: { score: 0, consecutive_round_losses: 0 },
        },
        player: {
          ...payload().player,
          team: 'CT',
          state: { money: 6000, armor: 0, helmet: false, defusekit: false },
        },
      });
      const runtime = new HudRuntime();
      runtime.observe(receipt(opening, 0, 0));
      const before = runtime.snapshot(0n);

      const resolved = payload({
        map: { ...opening.map, round_wins: { '1': `${winningSide}_win_elimination` } },
      });
      runtime.observe(receipt(resolved, 1, 100));
      const after = runtime.snapshot(100_000_000n);

      expect(before.round).toBe(2);
      expect(after.round).toBe(2);
      expect(after.money).toBe(6000);
      expect(after.options.map((option) => option.mode)).toEqual(expectedModes);
      expect(after.options.map((option) => option.spend)).toEqual(expectedSpends);
      expect(after.options).not.toEqual(before.options);
      expect(after.defaultOptionId !== null).toBe(loss);
      if (loss) {
        expect(after.options.find((option) => option.isDefault)?.mode).toBe('FORCE');
      }
    },
  );

  it.each(['spent money during freeze time', 'omitted inventory in a later frame'] as const)(
    'uses the locked R2 opening loadout when the pistol result arrives after the player %s',
    (scenario) => {
      const opening = payload({
        map: {
          ...payload().map,
          round: 1,
          team_ct: { score: 0, consecutive_round_losses: 0 },
          team_t: { score: 0, consecutive_round_losses: 0 },
        },
        player: {
          ...payload().player,
          team: 'CT',
          state: { money: 6000, armor: 0, helmet: false, defusekit: false },
        },
      });
      const runtime = new HudRuntime();
      runtime.observe(receipt(opening, 0, 0));

      const latePlayer = {
        ...opening.player!,
        state: { money: 200, armor: 0, helmet: false, defusekit: false },
        weapons:
          scenario === 'spent money during freeze time'
            ? { rifle: { name: 'weapon_m4a1', type: 'Rifle' } }
            : undefined,
      };
      const late = payload({
        map: { ...opening.map, round_wins: { '1': 'CT_win_elimination' } },
        player: latePlayer,
      });
      runtime.observe(receipt(late, 1, 100));
      const after = runtime.snapshot(100_000_000n);

      expect(after).toMatchObject({ round: 2, money: 6000, policyStatus: 'READY' });
      expect(after.options.map((option) => option.mode)).toEqual(['FULL', 'FULL']);
      expect(after.options.map((option) => option.spend)).toEqual([5200, 3550]);
    },
  );

  it('refreshes the R14 recommendation when the R13 winner arrives in the same round', () => {
    const opening = payload({
      map: {
        ...payload().map,
        round: 13,
        team_ct: { score: 7, consecutive_round_losses: 0 },
        team_t: { score: 6, consecutive_round_losses: 0 },
      },
      player: {
        ...payload().player,
        team: 'CT',
        state: { money: 6000, armor: 0, helmet: false, defusekit: false },
      },
    });
    const runtime = new HudRuntime();
    runtime.observe(receipt(opening, 0, 0));
    const before = runtime.snapshot(0n);

    const resolved = payload({
      map: { ...opening.map, round_wins: { '13': 'CT_win_elimination' } },
    });
    runtime.observe(receipt(resolved, 1, 100));
    const after = runtime.snapshot(100_000_000n);

    expect(before.round).toBe(14);
    expect(after.round).toBe(14);
    expect(after.money).toBe(6000);
    expect(after.options.map((option) => option.mode)).toEqual(['FULL', 'FULL']);
    expect(after.options.map((option) => option.spend)).toEqual([5200, 3550]);
    expect(after.options).not.toEqual(before.options);
  });

  it('recomputes R2 advice when map.round_wins corrects the scoreboard fallback winner', () => {
    const opening = payload({
      map: {
        ...payload().map,
        round: 1,
        team_ct: { score: 1, consecutive_round_losses: 0 },
        team_t: { score: 0, consecutive_round_losses: 0 },
      },
      player: {
        ...payload().player,
        team: 'CT',
        state: { money: 6000, armor: 0, helmet: false, defusekit: false },
      },
    });
    const runtime = new HudRuntime();
    runtime.observe(receipt(opening, 0, 0));
    const before = runtime.snapshot(0n);

    const corrected = payload({
      map: { ...opening.map, round_wins: { '1': 'T_win_bomb' } },
    });
    runtime.observe(receipt(corrected, 1, 100));
    const after = runtime.snapshot(100_000_000n);

    expect(before.options.map((option) => option.mode)).toEqual(['FULL', 'FULL']);
    expect(after.round).toBe(2);
    expect(after.money).toBe(6000);
    expect(after.options.map((option) => option.mode)).toEqual(['FORCE', 'PRESERVE']);
    expect(after.options.map((option) => option.spend)).toEqual([5200, 0]);
    expect(after.options.find((option) => option.isDefault)?.mode).toBe('FORCE');
  });

  it('labels projected buying power for the post-pistol rifle and SMG choices', () => {
    const runtime = new HudRuntime();
    const opening = payload();
    opening.map!.round = 0;
    opening.player!.team = 'T';
    runtime.observe(receipt(opening));
    runtime.observe(receipt({ ...opening, round: { phase: 'live' } }, 1, 100));
    const map = { ...opening.map, round: 1, team_t: { score: 1, consecutive_round_losses: 0 } };
    runtime.observe(receipt({ ...opening, map, round: { phase: 'over', win_team: 'T' } }, 2, 200));
    const player = { ...opening.player, state: { money: 5200, armor: 100, helmet: false } };
    runtime.observe(receipt({ ...opening, map, player }, 3, 300));

    expect(runtime.snapshot(300_000_000n).options).toMatchObject([
      { spend: 4250, lossNextMoney: 2350, futureCapability: 'INSUFFICIENT' },
      { spend: 2600, lossNextMoney: 4000, futureCapability: 'RIFLE_ARMOR' },
    ]);
  });

  it('retains complete history when changing presentation settings', () => {
    const runtime = new HudRuntime();
    lifecycle(runtime);
    const before = runtime.snapshot(300_000_000n).options;
    runtime.updateSettings({ ...DEFAULT_HUD_SETTINGS, scale: 1.2 });
    expect(runtime.snapshot(300_000_000n).options).toEqual(before);
  });

  it('does not recover an unseen pistol winner across a sequence gap', () => {
    const runtime = new HudRuntime();
    lifecycle(runtime, true);
    expect(runtime.snapshot(300_000_000n).options.map((o) => o.mode)).toEqual([
      'FORCE',
      'PRESERVE',
    ]);
  });

  it.each([6_000, 250])(
    'discards known winner history after a time gap or clock rollback: %sms',
    (timeMs) => {
      const runtime = new HudRuntime();
      lifecycle(runtime);
      expect(runtime.snapshot(300_000_000n).options.some((o) => o.mode === 'FULL')).toBe(true);
      const next = payload();
      next.map!.round = 1;
      runtime.observe(receipt(next, 4, timeMs));
      expect(runtime.snapshot(BigInt(timeMs) * 1_000_000n).options.map((o) => o.mode)).toEqual([
        'FORCE',
        'PRESERVE',
      ]);
    },
  );

  it('supports explicitly declared AWP preference without suppressing other options', () => {
    const runtime = new HudRuntime();
    runtime.updateSettings({ ...DEFAULT_HUD_SETTINGS, awpPriority: 'PREFER' });
    runtime.observe(
      receipt(
        payload({
          player: {
            ...payload().player,
            state: { ...payload().player!.state, money: 7000 },
          },
        }),
      ),
    );
    const snap = runtime.snapshot(0n);
    expect(snap.options[0]).toMatchObject({ mode: 'AWP_PATH', isDefault: true });
    expect(snap.defaultOptionId).toBe(snap.options[0]!.id);
    expect(snap.options.length).toBeGreaterThan(1);
  });

  it('computes awpNextReady from AWP + kevlar threshold only when AWP priority is active', () => {
    // lossIndex=1 => next loss bonus $1900; money=3500 => PRESERVE lossNextMoney = $5400 (exact AWP + kevlar)
    const atThreshold = payload({
      player: {
        ...payload().player,
        team: 'CT',
        state: { money: 3500, armor: 0, helmet: false, defusekit: false },
        weapons: {},
      },
    });
    const belowThreshold = payload({
      player: {
        ...payload().player,
        team: 'CT',
        state: { money: 3450, armor: 0, helmet: false, defusekit: false },
        weapons: {},
      },
    });

    const neutral = new HudRuntime();
    neutral.observe(receipt(atThreshold));
    expect(neutral.snapshot(0n).options.find((o) => o.mode === 'PRESERVE')?.awpNextReady).toBe(
      false,
    );

    const prefer = new HudRuntime();
    prefer.updateSettings({ ...DEFAULT_HUD_SETTINGS, awpPriority: 'PREFER' });
    prefer.observe(receipt(atThreshold));
    expect(prefer.snapshot(0n).options.find((o) => o.mode === 'PRESERVE')?.awpNextReady).toBe(true);

    belowThreshold.map!.round = 9;
    prefer.observe(receipt(belowThreshold, 1, 100));
    expect(
      prefer.snapshot(100_000_000n).options.find((o) => o.mode === 'PRESERVE')?.awpNextReady,
    ).toBe(false);
  });

  it('classifies T-side lossWithPlantCapability across tiers and leaves CT null', () => {
    const tRuntime = new HudRuntime();
    tRuntime.observe(
      receipt(
        payload({
          player: {
            ...payload().player,
            team: 'T',
            state: { money: 1900, armor: 0, helmet: false, defusekit: false },
            weapons: {},
          },
        }),
      ),
    );
    const tEco = tRuntime.snapshot(0n).options.find((o) => o.mode === 'PRESERVE');
    expect(tEco?.lossNextMoney).toBe(3800);
    expect(tEco?.futureCapability).toBe('RIFLE_ARMOR');
    expect(tEco?.lossWithPlantNextMoney).toBe(4400);
    expect(tEco?.lossWithPlantCapability).toBe('RIFLE_ARMOR_BASIC_UTILITY');

    const ctRuntime = new HudRuntime();
    ctRuntime.observe(receipt(payload()));
    for (const opt of ctRuntime.snapshot(0n).options) {
      expect(opt.lossWithPlantNextMoney).toBeNull();
      expect(opt.lossWithPlantCapability).toBeNull();
    }
  });

  it('recalculates locked opening advice when awpPriority changes during freezetime', () => {
    const runtime = new HudRuntime();
    const rich = payload({
      player: {
        ...payload().player,
        state: { money: 7000, armor: 0, helmet: false },
        weapons: {},
      },
    });
    runtime.observe(receipt(rich, 0, 0));
    expect(runtime.snapshot(0n).options[0]?.mode).not.toBe('AWP_PATH');

    // Simulate player buying during freezetime; opening money must stay locked at 7000.
    const bought = payload({
      player: {
        ...payload().player,
        state: { money: 1200, armor: 100, helmet: true },
        weapons: { rifle: { name: 'weapon_m4a1_silencer', type: 'Rifle' } },
      },
    });
    runtime.observe(receipt(bought, 1, 200));
    expect(runtime.snapshot(200_000_000n).money).toBe(7000);

    // Changing awpPriority recomputes from the locked opening state, not the post-buy balance.
    runtime.updateSettings({ ...DEFAULT_HUD_SETTINGS, awpPriority: 'PREFER' });
    const updated = runtime.snapshot(250_000_000n);
    expect(updated.money).toBe(7000);
    expect(updated.options[0]).toMatchObject({ mode: 'AWP_PATH', isDefault: true });
  });

  it('does not lock advice across frames when round number is unknown', () => {
    const runtime = new HudRuntime();
    const first = payload({
      map: { ...payload().map, round: undefined },
      player: { ...payload().player, state: { money: 4500, armor: 0, helmet: false } },
    });
    const second = payload({
      map: { ...payload().map, round: undefined },
      player: { ...payload().player, state: { money: 2200, armor: 0, helmet: false } },
    });
    runtime.observe(receipt(first, 0, 0));
    expect(runtime.snapshot(0n).money).toBe(4500);
    runtime.observe(receipt(second, 1, 100));
    expect(runtime.snapshot(100_000_000n).money).toBe(2200);
  });

  it('threads injected custom EconomyRules consistently across engine, policy-v3, and HudRuntime', () => {
    // Raise AWP price from 4750 -> 5000 in the injected snapshot (AWP + kevlar = 5650)
    const customRules: EconomyRules = {
      ...DEFAULT_RULES,
      snapshot: {
        ...DEFAULT_RULES.snapshot,
        items: {
          ...DEFAULT_RULES.snapshot.items,
          items: {
            ...DEFAULT_RULES.snapshot.items.items,
            weapon_awp: {
              ...DEFAULT_RULES.snapshot.items.items.weapon_awp!,
              price: 5000,
            },
          },
        },
      },
    };

    // lossIndex=1 => +$1900; money=3500 => lossNextMoney = $5400
    // Under DEFAULT_RULES (5400), awpNextReady=true; under customRules (5650), awpNextReady=false
    const frame = payload({
      player: {
        ...payload().player,
        team: 'CT',
        state: { money: 3500, armor: 0, helmet: false, defusekit: false },
        weapons: {},
      },
    });

    const engineTick = tick(frame, {
      tracker: new PolicyStateTracker(),
      seq: 0,
      rules: customRules,
    });
    const directPolicy = recommendPolicyV3(
      new PolicyStateTracker().observe(frame, 0, {
        source: 'USER_DECLARED',
        awpPriority: 'PREFER',
      }),
      customRules,
    );
    expect(engineTick?.policy.status).toBe('READY');
    expect(directPolicy.status).toBe('READY');

    const runtime = new HudRuntime(HUD_STALE_AFTER_MS, customRules);
    runtime.updateSettings({ ...DEFAULT_HUD_SETTINGS, awpPriority: 'PREFER' });
    runtime.observe(receipt(frame, 0, 0));
    const snap = runtime.snapshot(0n);
    const preserve = snap.options.find((o) => o.mode === 'PRESERVE');
    expect(preserve?.lossNextMoney).toBe(5400);
    expect(preserve?.awpNextReady).toBe(false);
    expect(snap.options.map((o) => o.id)).toEqual(directPolicy.options.map((o) => o.id));
  });
});
